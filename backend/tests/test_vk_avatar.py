"""Synthetic provider/storage only, including SSRF, races and short transactions."""
import io
import socket
import struct
from types import SimpleNamespace
from urllib.parse import parse_qs
import zlib

import pytest
from sqlalchemy import text

from database import db, engine, ExternalIdentityORM, FileRecordORM, _active_session
from domain_models import ProfileMetadataORM, ObjectDeletionORM
from directory import avatar_url
import vk_avatar

real_download = vk_avatar.download
real_storage_client = vk_avatar.storage_client
IMAGE = b"\xff\xd8\xffsynthetic\xff\xd9"
URL = "https://sun9.userapi.com/synthetic.jpg?signature=never-log-me"
LARGE_URL = "https://sun9.userapi.com/large.png"
SMALLER_URL = "https://sun9.userapi.com/smaller.png"


def png(width, height):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))
    return (b"\x89PNG\r\n\x1a\n" +
            chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) +
            chunk(b"IDAT", zlib.compress(bytes((1 + width * 3) * height))) + chunk(b"IEND", b""))


def linked(make_user):
    user = make_user()
    db.link_external_identity(user.user_id, "vk:777")
    return user


def saved_thumbnail(user, mock_s3, data):
    fid = "vk-avatar-legacy"
    with db.atomic(), db._session() as session:
        session.add(FileRecordORM(file_id=fid, owner_kind="avatar", owner_id=str(user.user_id), purpose="avatar",
            name="vk-avatar.png", mime_type="image/png", size_bytes=len(data), uploaded_by_user_id=user.user_id,
            state="completed", created_at="2026-11-01T00:00:00+00:00", expires_at="2026-11-02T00:00:00+00:00",
            sealed_at="2026-11-01T00:00:00+00:00"))
        session.add(ProfileMetadataORM(user_id=user.user_id, avatar_file_id=fid))
    mock_s3["objects"]["sealed/" + fid] = (data, "image/png")
    return fid


@pytest.mark.parametrize("url", [
    "http://sun9.userapi.com/x", "https://userapi.com.evil.test/x", "https://localhost/x",
    "https://127.0.0.1/x", "https://169.254.169.254/x", "https://[::1]/x",
    "https://evil.test@vk.com/x", "https://vk.com:8443/x", "https://vk.com/x#secret",
    "https://vk.com\\@evil.test/x", "https://vk.com/\nfoo", None, {},
])
def test_refuses_unsafe_urls_before_io(url, make_user, mock_s3):
    user = linked(make_user)
    vk_avatar.import_avatar(user.user_id, "vk:777", url)
    assert not mock_s3['upload'] and not mock_s3['objects']


@pytest.mark.parametrize("kind", ["preset", "file", "legacy"])
def test_preserves_chosen_avatar(kind, make_user, mock_s3):
    user = linked(make_user)
    with db.atomic(), db._session() as s:
        if kind == "legacy":
            db.update_user(user.user_id, photo_url="https://cdn.test/old.jpg")
        else:
            s.add(ProfileMetadataORM(user_id=user.user_id, preset_id="default" if kind == "preset" else None,
                                     avatar_file_id="chosen" if kind == "file" else None))
    vk_avatar.import_avatar(user.user_id, "vk:777", URL)
    assert not mock_s3['upload'] and not mock_s3['objects']


def test_login_commits_before_io_and_import_is_idempotent(client, mock_vk, mock_s3, monkeypatch, make_user):
    user = linked(make_user)
    mock_vk(user_id="777", avatar=URL)
    with engine.connect() as connection:
        previous_tokens = connection.execute(text("select count(*) from refresh_tokens where user_id=:id"), {"id": user.user_id}).scalar()
    def download(url):
        assert _active_session.get() is None
        with engine.connect() as connection:
            connection.execute(text("BEGIN IMMEDIATE"))
            assert connection.execute(text("select count(*) from refresh_tokens where user_id=:id"), {"id": user.user_id}).scalar() == previous_tokens + 1
            connection.rollback()
        return IMAGE, "image/jpeg"
    monkeypatch.setattr(vk_avatar, "download", download)
    from utils.s3_service import s3_client
    put = s3_client.put_object
    def store(**kwargs):
        assert _active_session.get() is None
        assert kwargs['IfNoneMatch'] == '*'
        return put(**kwargs)
    monkeypatch.setattr(s3_client, 'put_object', store)
    assert client.post('/api/auth/vk', json={'access_token':'synthetic'}).status_code == 200
    url = avatar_url(user.user_id)
    assert url.startswith('/api/files/')
    response = client.get(url, headers=user.headers)
    assert response.status_code == 200 and response.content == IMAGE
    monkeypatch.setattr(vk_avatar, "download", lambda url: pytest.fail("Repeated import"))
    assert client.post('/api/auth/vk', json={'access_token':'synthetic'}).status_code == 200
    assert avatar_url(user.user_id) == url and len(mock_s3['objects']) == 1
    with db.atomic(), db._session() as session:
        # An explicit removal also cannot reopen automatic import.
        session.get(ProfileMetadataORM, user.user_id).avatar_file_id = None
        assert session.get(ExternalIdentityORM, "vk:777").vk_avatar_import_attempted_at
    assert client.post('/api/auth/vk', json={'access_token':'synthetic'}).status_code == 200
    assert avatar_url(user.user_id) == "/avatars/default.svg"


def test_vk_avatar_is_first_attempted_after_approval(client, mock_vk, mock_s3, monkeypatch):
    mock_vk(user_id="777", avatar=URL)
    steps = []
    monkeypatch.setattr(vk_avatar, "download", lambda url: (steps.append(url) or IMAGE, "image/jpeg"))
    body = {"access_token": "synthetic"}
    assert client.post("/api/auth/vk", json=body).status_code == 200
    user = db.get_external_user("vk:777")
    assert user.account_state == "pending" and steps == []
    db.update_user(user.user_id, account_state="active")
    assert client.post("/api/auth/vk", json=body).status_code == 200
    assert client.post("/api/auth/vk", json=body).status_code == 200
    assert steps == [URL]


def test_backfill_shares_attempts_with_login_and_preserves_a_manual_choice(make_user, mock_s3, monkeypatch):
    from scripts.backfill_vk_avatars import candidates

    eligible = linked(make_user)
    chosen, pending = make_user(), make_user()
    db.update_user(pending.user_id, account_state="pending")
    db.link_external_identity(chosen.user_id, "vk:778")
    db.link_external_identity(pending.user_id, "vk:779")
    with db.atomic(), db._session() as session:
        session.add(ProfileMetadataORM(user_id=chosen.user_id, preset_id="default"))
    assert candidates() == [(eligible.user_id, "vk:777")]
    monkeypatch.setattr(vk_avatar, "download", lambda _: (IMAGE, "image/jpeg"))
    assert vk_avatar.import_avatar(eligible.user_id, "vk:777", URL) == "attached"
    assert candidates() == []
    assert vk_avatar.import_avatar(eligible.user_id, "vk:777", URL) == "skipped"


def test_login_replaces_vk_thumbnail_with_largest_available_photo(client, mock_vk, mock_s3, monkeypatch, make_user):
    user = linked(make_user)
    thumb, large = png(72, 72), png(1024, 768)
    downloads = []
    def download(url):
        assert _active_session.get() is None
        downloads.append(url)
        return (large if url == LARGE_URL else thumb), "image/png"

    monkeypatch.setattr(vk_avatar, "download", download)
    original = saved_thumbnail(user, mock_s3, thumb)

    mock_vk(user_id="777", avatar=URL)
    def profile(request):
        assert _active_session.get() is None
        fields = parse_qs(request.data.decode())
        assert request.full_url == vk_avatar.VK_PHOTO_API and fields["user_ids"] == ["777"]
        assert fields["access_token"] == ["verified-login-token"]
        return {"response": [{"id": 777, "photo_max_size": {"sizes": [
            {"width": 200, "height": 200, "url": SMALLER_URL},
            {"width": 1024, "height": 768, "url": LARGE_URL},
        ]}}]}

    monkeypatch.setattr(vk_avatar, "_read_vk_profile", profile)
    body = {"access_token": "verified-login-token"}
    assert client.post("/api/auth/vk", json=body).status_code == 200
    with db._session() as session:
        upgraded = session.get(ProfileMetadataORM, user.user_id).avatar_file_id
        assert upgraded.startswith(vk_avatar.LARGE_PREFIX)
        assert session.get(FileRecordORM, original) is None
        assert session.get(ObjectDeletionORM, "sealed/" + original)
    response = client.get(avatar_url(user.user_id), headers=user.headers)
    assert response.status_code == 200 and response.content == large
    assert client.post("/api/auth/vk", json=body).status_code == 200
    assert downloads == [LARGE_URL]


@pytest.mark.parametrize("lookup", ["wrong_id", "smaller", "unavailable"])
def test_existing_vk_avatar_survives_without_a_verified_upgrade(lookup, make_user, mock_s3, monkeypatch):
    user = linked(make_user)
    monkeypatch.setattr(vk_avatar, "download", lambda url: (png(320, 320) if url == URL else png(180, 180), "image/png"))
    saved_thumbnail(user, mock_s3, png(320, 320))
    before = avatar_url(user.user_id)
    payload = {"response": [{"id": 999 if lookup == "wrong_id" else 777, "photo_max_orig": LARGE_URL}]}
    monkeypatch.setattr(vk_avatar, "_read_vk_profile", lambda _: {} if lookup == "unavailable" else payload)
    vk_avatar.import_avatar(user.user_id, "vk:777", URL, "verified-login-token")
    assert avatar_url(user.user_id) == before
    with db._session() as session:
        assert session.query(FileRecordORM).count() == 1
        assert session.query(ObjectDeletionORM).count() == 0


@pytest.mark.parametrize("phase", ["download", "validation", "storage"])
@pytest.mark.parametrize("failure", [TimeoutError, ValueError])
def test_provider_storage_failure_does_not_fail_login_or_leak_secrets(phase, failure, client, mock_vk, monkeypatch, caplog, make_user):
    user = linked(make_user)
    mock_vk(user_id="777", avatar=URL)
    def fail(*args, **kwargs):
        raise failure("never-log-me storage-secret")
    if phase == "download":
        monkeypatch.setattr(vk_avatar, "download", fail)
    elif phase == "validation":
        monkeypatch.setattr(vk_avatar, "validate_image", fail)
    else:
        monkeypatch.setattr(vk_avatar, "storage_client", lambda: SimpleNamespace(put_object=fail))
    response = client.post('/api/auth/vk', json={'access_token':'synthetic'})
    assert response.status_code == 200 and response.json()['access_token']
    assert "never-log-me" not in response.text and "storage-secret" not in response.text
    assert "never-log-me" not in caplog.text and "storage-secret" not in caplog.text
    with db._session() as s:
        assert s.query(FileRecordORM).count() == 0
        assert s.get(ExternalIdentityORM, "vk:777").vk_avatar_import_attempted_at
        if phase == "storage":
            assert s.query(ObjectDeletionORM).count() == 2


def test_manual_selection_during_storage_wins_and_import_is_retired(make_user, mock_s3, monkeypatch):
    user = linked(make_user)
    from utils.s3_service import s3_client
    put = s3_client.put_object
    def choose_avatar(**kwargs):
        result = put(**kwargs)
        with db.atomic(), db._session() as s:
            s.add(ProfileMetadataORM(user_id=user.user_id, preset_id="moon"))
        return result
    monkeypatch.setattr(s3_client, "put_object", choose_avatar)
    vk_avatar.import_avatar(user.user_id, "vk:777", URL)
    assert avatar_url(user.user_id) == '/avatars/moon.svg'
    with db._session() as s:
        assert s.query(FileRecordORM).count() == 0
        assert s.query(ObjectDeletionORM).count() == 2


def test_identity_revoked_during_download_does_not_attach_photo(make_user, mock_s3, monkeypatch):
    user = linked(make_user)
    def revoke(url):
        from database import ExternalIdentityORM
        with db.atomic(), db._session() as s:
            s.delete(s.get(ExternalIdentityORM, 'vk:777'))
        return IMAGE, 'image/jpeg'
    monkeypatch.setattr(vk_avatar, 'download', revoke)
    vk_avatar.import_avatar(user.user_id, 'vk:777', URL)
    assert not mock_s3['objects']


def test_concurrent_imports_are_bounded_and_same_user_is_deduplicated(make_user, mock_s3):
    user = linked(make_user)
    for inflight in ({user.user_id}, {100001,100002}):
        vk_avatar._inflight.update(inflight)
        try:
            vk_avatar.import_avatar(user.user_id, 'vk:777', URL)
        finally:
            vk_avatar._inflight.clear()
    assert not mock_s3['upload']


@pytest.mark.parametrize('address', ['127.0.0.1', '169.254.169.254', '10.0.0.1', '::1', 'fc00::1'])
def test_cdn_dns_must_be_public(address, monkeypatch):
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (address,443))])
    with pytest.raises(ValueError, match='Non-public'):
        real_download(URL)


def fake_download(monkeypatch, data=IMAGE, status=200, mime='image/jpeg', length=None):
    requests = []
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('8.8.8.8',443))])
    monkeypatch.setattr(socket, 'create_connection', lambda target, timeout, source: requests.append(('connect', target, timeout)))
    class Response:
        def __init__(self):
            self.status = status
            self.body = io.BytesIO(data)
            self.fp = SimpleNamespace(raw=SimpleNamespace(_sock=SimpleNamespace(settimeout=lambda value: None)))
        def getheader(self, name, default=None):
            return {'Content-Type': mime, 'Content-Length': str(len(data) if length is None else length)}.get(name, default)
        def isclosed(self): return False
        def read1(self, amount): return self.body.read(amount)
        def __enter__(self): return self
        def __exit__(self, *args): pass
    class Connection:
        def __init__(self, host, timeout): requests.append(('tls', host, timeout))
        def request(self, method, path, headers):
            self._create_connection(('host-should-not-be-resolved-again',443), 2)
            requests.append(('request', method, path))
        def getresponse(self): return Response()
        def close(self): requests.append(('closed',))
    monkeypatch.setattr(vk_avatar.http.client, 'HTTPSConnection', Connection)
    return requests


def test_download_pins_public_ip_retains_tls_hostname_and_signed_query(monkeypatch):
    calls = fake_download(monkeypatch)
    assert real_download(URL) == (IMAGE, 'image/jpeg')
    assert ('tls', 'sun9.userapi.com', 2) in calls
    assert ('connect', ('8.8.8.8',443), 2) in calls
    assert ('request', 'GET', '/synthetic.jpg?signature=never-log-me') in calls
    assert calls[-1] == ('closed',)


@pytest.mark.parametrize('options', [
    {'status':302}, {'mime':'text/html'}, {'data':b'<html>no</html>'},
    {'length':vk_avatar.MAX_BYTES+1}, {'length':500}, {'data':b'\xff\xd8\xfftruncated'},
])
def test_download_rejects_redirects_invalid_bytes_and_size(monkeypatch, options):
    calls = fake_download(monkeypatch, **options)
    with pytest.raises(ValueError): real_download(URL)
    assert calls[-1] == ('closed',)


def test_download_total_deadline(monkeypatch):
    fake_download(monkeypatch)
    ticks = iter([0, 6])
    monkeypatch.setattr(vk_avatar.time, 'monotonic', lambda: next(ticks))
    with pytest.raises(TimeoutError): real_download(URL)


def test_storage_has_short_timeouts_without_retries(monkeypatch):
    import boto3
    calls = []
    monkeypatch.setattr(boto3, 'client', lambda *args, **kwargs: calls.append(kwargs) or object())
    real_storage_client.cache_clear()
    try:
        real_storage_client()
        config = calls[0]['config']
        assert (config.connect_timeout, config.read_timeout) == (2, 3)
        assert config.retries == {'total_max_attempts': 1}
    finally:
        real_storage_client.cache_clear()


def test_interrupted_expired_import_is_retired_on_next_login(make_user, mock_s3):
    user = linked(make_user)
    with db.atomic(), db._session() as s:
        s.add(FileRecordORM(file_id='vk-avatar-expired', owner_kind='avatar', owner_id=str(user.user_id), purpose='avatar',
            name='vk-avatar.jpg', mime_type='image/jpeg', size_bytes=12, uploaded_by_user_id=user.user_id,
            state='pending', created_at='2020-01-01T00:00:00+00:00', expires_at='2020-01-01T01:00:00+00:00'))
    vk_avatar.import_avatar(user.user_id, 'vk:777', URL)
    with db._session() as s:
        assert s.get(FileRecordORM, 'vk-avatar-expired') is None
        assert s.get(ObjectDeletionORM, 'sealed/vk-avatar-expired') is not None
        assert s.query(FileRecordORM).filter_by(state='completed').count() == 1
