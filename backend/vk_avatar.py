"""Best-effort VK ID avatar import after login, outside the authentication transaction.

Only a verified provider response supplies the URL. The bounded download pins a
public CDN address while TLS still verifies its hostname; redirects are refused.
Completed bytes use the ordinary private, immutable avatar file contract.
"""

from datetime import datetime, timedelta, timezone
from functools import lru_cache
import hashlib
import http.client
import ipaddress
import json
import logging
import socket
import struct
import threading
import time
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
import uuid

from database import db, ExternalIdentityORM, FileRecordORM, UserORM
from domain_models import ProfileMetadataORM

MAX_BYTES = 3 * 1024 * 1024
DOWNLOAD_SECONDS = 5
PHOTO_FIELDS = "has_photo,photo_max_orig,photo_max_size,photo_400_orig,photo_max,photo_200_orig,photo_200"
VK_PHOTO_API = "https://api.vk.com/method/users.get"
IMPORTED_PREFIX = "vk-avatar-"
LARGE_PREFIX = "vk-avatar-large-"
MIN_LARGE_EDGE = 128
CDN_DOMAINS = ("userapi.com", "vkuserphoto.ru", "vk-cdn.net", "vkuser.net", "vk.com", "vk.ru")
_guard = threading.Lock()
_inflight: set[int] = set()
logger = logging.getLogger(__name__)


def avatar_url(value):
    if not isinstance(value, str) or not value or len(value) > 4096:
        return None
    if any(ord(c) < 33 or ord(c) > 126 for c in value) or "\\" in value:
        return None
    try:
        url = urlsplit(value)
        host = (url.hostname or "").lower()
        if (url.scheme != "https" or url.username or url.password or url.port not in (None, 443)
                or url.fragment or not any(host == domain or host.endswith("." + domain) for domain in CDN_DOMAINS)):
            return None
    except ValueError:
        return None
    return url


def download(value):
    url = avatar_url(value)
    if not url:
        raise ValueError("Invalid avatar address")
    addresses = socket.getaddrinfo(url.hostname, 443, type=socket.SOCK_STREAM)
    if not addresses or any(not ipaddress.ip_address(item[4][0]).is_global for item in addresses):
        raise ValueError("Non-public avatar address")
    # Never resolve the hostname a second time: this also rejects DNS rebinding.
    address = addresses[0][4][0]
    connection = http.client.HTTPSConnection(url.hostname, timeout=2)
    connection._create_connection = lambda _addr, timeout, source_address=None: socket.create_connection(
        (address, 443), timeout, source_address)
    deadline = time.monotonic() + DOWNLOAD_SECONDS
    try:
        path = url.path or "/"
        if url.query:
            path += "?" + url.query  # Keep provider signatures; never log this URL.
        connection.request("GET", path, headers={"Accept": "image/jpeg,image/png,image/webp", "Accept-Encoding": "identity"})
        with connection.getresponse() as response:
            if response.status != 200 or response.getheader("Content-Encoding", "identity") != "identity":
                raise ValueError("Avatar response refused")
            mime = response.getheader("Content-Type", "").split(";")[0].strip().lower()
            if mime not in ("image/jpeg", "image/png", "image/webp"):
                raise ValueError("Invalid avatar type")
            length = response.getheader("Content-Length")
            if length is not None and not 0 < int(length) <= MAX_BYTES:
                raise ValueError("Avatar too large")
            chunks, size = [], 0
            while True:
                if response.isclosed():
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Avatar download expired")
                # The HTTP response may own the socket after Connection: close.
                response.fp.raw._sock.settimeout(min(2, remaining))
                chunk = response.read1(min(65536, MAX_BYTES + 1 - size))
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_BYTES:
                    raise ValueError("Avatar too large")
                chunks.append(chunk)
            data = b"".join(chunks)
            if length is not None and len(data) != int(length):
                raise ValueError("Incomplete avatar")
            validate_image(data, mime)
            return data, mime
    finally:
        connection.close()


def validate_image(data, mime):
    signatures = {
        "image/jpeg": data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9"),
        "image/png": data.startswith(b"\x89PNG\r\n\x1a\n") and data.endswith(b"\x00\x00\x00\x00IEND\xaeB`\x82"),
        "image/webp": len(data) >= 20 and data.startswith(b"RIFF") and data[8:12] == b"WEBP"
                      and int.from_bytes(data[4:8], "little") + 8 == len(data),
    }
    if not 0 < len(data) <= MAX_BYTES or not signatures.get(mime):
        raise ValueError("Invalid avatar bytes")


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _read_vk_profile(request):
    # Access tokens stay in the POST body. Never forward the body to a redirect.
    with build_opener(_NoRedirect()).open(request, timeout=2) as response:
        body = response.read(65537)
    if len(body) > 65536:
        return {}
    return json.loads(body)


def photo_urls(subject, token):
    """Ordered VK CDN URLs for the already verified account. No login decisions."""
    vk_id = subject.removeprefix("vk:")
    if not subject.startswith("vk:") or not vk_id.isascii() or not vk_id.isdecimal() or not token.strip():
        return []
    request = Request(VK_PHOTO_API, data=urlencode({
        "user_ids": vk_id, "v": "5.199", "fields": PHOTO_FIELDS, "access_token": token,
    }).encode())
    try:
        payload = _read_vk_profile(request)
    except (OSError, ValueError, http.client.HTTPException):
        return []
    profiles = payload.get("response") if isinstance(payload, dict) else None
    if not isinstance(profiles, list):
        return []
    profile = next((item for item in profiles if isinstance(item, dict) and str(item.get("id")) == vk_id), None)
    if not profile or profile.get("deactivated") or profile.get("has_photo") in (False, 0):
        return []

    photo = profile.get("photo_max_size")
    sizes = photo.get("sizes") if isinstance(photo, dict) else None
    available = []
    for item in sizes if isinstance(sizes, list) else ():
        if not isinstance(item, dict):
            continue
        width, height = item.get("width"), item.get("height")
        url = item.get("url") or item.get("src")
        if type(width) is int and type(height) is int and min(width, height) >= MIN_LARGE_EDGE and avatar_url(url):
            available.append((width * height, url))
    available.sort(reverse=True)
    urls = [profile.get("photo_max_orig"), *(url for _, url in available),
            *(profile.get(field) for field in ("photo_400_orig", "photo_max", "photo_200_orig", "photo_200"))]
    return list(dict.fromkeys(url for url in urls if avatar_url(url)))


def image_dimensions(data):
    """Read dimensions from JPEG, PNG or WebP headers without decoding the image."""
    if data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 24 and data[12:16] == b"IHDR":
        return struct.unpack(">II", data[16:24])
    if data.startswith(b"\xff\xd8"):
        pos = 2
        while pos + 9 < len(data) and data[pos] == 255:
            while pos < len(data) and data[pos] == 255:
                pos += 1
            if pos + 8 >= len(data):
                break
            marker = data[pos]
            pos += 1
            length = int.from_bytes(data[pos:pos + 2], "big")
            if length < 2 or marker in (0xDA, 0xD9):
                break
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF) and length >= 8:
                height, width = struct.unpack(">HH", data[pos + 3:pos + 7])
                return width, height
            pos += length
    if len(data) >= 30 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        kind = data[12:16]
        if kind == b"VP8X":
            return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
        if kind == b"VP8L" and data[20] == 47:
            bits = int.from_bytes(data[21:25], "little")
            return 1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)
        if kind == b"VP8 " and data[23:26] == b"\x9d\x01\x2a":
            width, height = struct.unpack("<HH", data[26:30])
            return width & 0x3fff, height & 0x3fff
    return 0, 0


@lru_cache(maxsize=1)
def storage_client():
    import boto3
    from botocore.config import Config
    from settings import settings
    return boto3.client("s3", endpoint_url=settings.S3_ENDPOINT,
                        aws_access_key_id=f"{settings.S3_TENANT_ID}:{settings.S3_ACCESS_KEY}",
                        aws_secret_access_key=settings.S3_SECRET_KEY, region_name=settings.S3_REGION_NAME,
                        config=Config(signature_version="s3v4", connect_timeout=2, read_timeout=3,
                                      retries={"total_max_attempts": 1}))


def import_slot(session, uid, subject):
    """Return whether an automatic import may replace the current avatar, and its expected ID."""
    user = session.get(UserORM, uid)
    identity = session.get(ExternalIdentityORM, subject)
    meta = session.get(ProfileMetadataORM, uid)
    if not (user and identity and identity.user_id == uid and not user.is_service and not user.banned
            and user.account_state == "active" and not user.photo_url) or (meta and meta.preset_id):
        return False, None
    current = meta.avatar_file_id if meta else None
    if not current:
        return True, None
    if not current.startswith(IMPORTED_PREFIX) or current.startswith(LARGE_PREFIX):
        return False, None
    file = session.get(FileRecordORM, current)
    if not (file and file.state == "completed" and file.sealed_at and file.owner_kind == file.purpose == "avatar"
            and file.owner_id == str(uid) and not file.storage_key):
        return False, None
    return True, current


def _stored_avatar_edge(file_id):
    from file_access import sealed_key
    from settings import settings
    response = storage_client().get_object(Bucket=settings.S3_BUCKET_NAME, Key=sealed_key(file_id), Range="bytes=0-65535")
    stream = response["Body"]
    try:
        return min(image_dimensions(stream.read(65536)))
    finally:
        stream.close()


def _large_image(subject, token, thumbnail, previous_id):
    urls = [url for url in photo_urls(subject, token) if url != thumbnail] if token else []
    if not urls:
        return None
    previous_edge = _stored_avatar_edge(previous_id) if previous_id else 0
    if previous_id and previous_edge <= 0:
        return None
    # Two attempts cover a too-large original and the next available rendition.
    for candidate in urls[:2]:
        try:
            data, mime = download(candidate)
            validate_image(data, mime)
        except (OSError, ValueError, http.client.HTTPException):
            continue
        edge = min(image_dimensions(data))
        if edge >= MIN_LARGE_EDGE and edge > previous_edge:
            return data, mime
    return None


def import_avatar(uid, subject, url=None, access_token=""):
    """Claim the single automatic attempt before I/O, from an active login or a one-time backfill.

    At most two imports per worker and one per user. A pending file records the
    object before PUT; failures queue deletion and a later login retires expired
    imports left by an interrupted process.
    """
    from profile_features import retire_avatar
    from settings import settings
    provider_thumbnail = url if avatar_url(url) else None
    token = settings.VK_AVATAR_API_TOKEN.strip() or (access_token if provider_thumbnail else "")
    if not provider_thumbnail and not token:
        return "skipped"
    with _guard:
        if uid in _inflight or len(_inflight) >= 2:
            return "busy"
        _inflight.add(uid)
    fid = None
    try:
        with db.atomic(), db._session() as session:
            expired = session.query(FileRecordORM).filter(
                FileRecordORM.owner_kind == "avatar", FileRecordORM.owner_id == str(uid),
                FileRecordORM.file_id.startswith(IMPORTED_PREFIX), FileRecordORM.state == "pending",
                FileRecordORM.expires_at < datetime.now(timezone.utc).isoformat()).all()
            for file in expired:
                retire_avatar(session, file)
            allowed, previous_id = import_slot(session, uid, subject)
            identity = session.get(ExternalIdentityORM, subject)
            if not allowed or identity.vk_avatar_import_attempted_at:
                return "skipped"
            identity.vk_avatar_import_attempted_at = datetime.now(timezone.utc).isoformat()

        large = _large_image(subject, token, provider_thumbnail, previous_id)
        if large is not None:
            data, mime = large
            prefix = LARGE_PREFIX
        elif not previous_id and provider_thumbnail:
            data, mime = download(provider_thumbnail)
            validate_image(data, mime)
            prefix = IMPORTED_PREFIX
        else:
            return "no_photo"
        fid = prefix + str(uuid.uuid4())
        timestamp = datetime.now(timezone.utc)
        with db.atomic(), db._session() as session:
            if import_slot(session, uid, subject) != (True, previous_id):
                return "skipped"
            session.add(FileRecordORM(file_id=fid, owner_kind="avatar", owner_id=str(uid), purpose="avatar",
                name="vk-avatar." + {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}[mime],
                mime_type=mime, size_bytes=len(data), uploaded_by_user_id=uid, state="pending",
                created_at=timestamp.isoformat(), expires_at=(timestamp + timedelta(hours=1)).isoformat()))
        from file_access import sealed_key
        storage_client().put_object(Bucket=settings.S3_BUCKET_NAME, Key=sealed_key(fid), Body=data,
            ContentType=mime, IfNoneMatch="*", Metadata={"sha256": hashlib.sha256(data).hexdigest()})
        with db.atomic(), db._session() as session:
            file = session.get(FileRecordORM, fid)
            if not file:
                return "skipped"
            if import_slot(session, uid, subject) != (True, previous_id):
                retire_avatar(session, file)
                return "skipped"
            meta = session.get(ProfileMetadataORM, uid)
            if meta is None:
                meta = ProfileMetadataORM(user_id=uid)
                session.add(meta)
            file.state, file.sealed_at = "completed", datetime.now(timezone.utc).isoformat()
            meta.avatar_file_id = fid
            if previous_id:
                retire_avatar(session, session.get(FileRecordORM, previous_id))
        return "attached"
    except Exception:
        # Provider URL query strings and storage exception messages can contain secrets.
        logger.warning("VK avatar import did not complete")
        if fid:
            try:
                with db.atomic(), db._session() as session:
                    file = session.get(FileRecordORM, fid)
                    if file and file.state == "pending":
                        retire_avatar(session, file)
            except Exception:
                logger.warning("VK avatar pending file requires cleanup")
        return "failed"
    finally:
        with _guard:
            _inflight.discard(uid)
