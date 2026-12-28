"""Browser auth at the real HTTP boundary, with synthetic accounts."""
import asyncio
from datetime import datetime, timezone

import pytest
from sqlalchemy import event

import browser_sessions as browser
from database import BrowserSessionORM, RefreshTokenORM, db, engine


ORIGIN = "https://profkom.test"
SECURE = "https://testserver"
LOGIN = "/api/auth/browser/login"
LOGOUT = "/api/auth/browser/logout"


@pytest.fixture(autouse=True)
def local_origin(monkeypatch, client):
    monkeypatch.setenv("BROWSER_AUTH_ORIGIN", ORIGIN)
    client.cookies.clear()
    yield
    client.cookies.clear()


def write_headers(context=None, **fields):
    headers = {"Origin": ORIGIN, browser.REQUEST_HEADER: "browser"}
    if context:
        headers[browser.CONTEXT_HEADER] = context
    headers.update(fields)
    return headers


def sign_in(client, user, context=None):
    response = client.post(SECURE + LOGIN, json={"email": user.email, "password": user.password},
                           headers=write_headers(context))
    assert response.status_code == 204, response.text
    assert response.content == b""
    session = client.get(SECURE + "/api/session")
    assert session.status_code == 200 and session.json()["user_id"] == user.user_id
    return response, session.json()["session_context"]


def test_guard_verifies_browser_session_in_worker_thread(client, user, monkeypatch):
    _, context = sign_in(client, user)
    verify = browser.verify
    checks = []

    def recorded(token, context=None, *, check_context=False):
        with pytest.raises(RuntimeError, match="no running event loop"):
            asyncio.get_running_loop()
        checks.append(check_context)
        return verify(token, context, check_context=check_context)

    monkeypatch.setattr(browser, "verify", recorded)
    assert client.get(SECURE + "/api/session").status_code == 200
    headers = {browser.CONTEXT_HEADER: context}
    assert client.get(SECURE + "/api/tasks", headers=headers).status_code == 200
    assert checks == [False, True]


def test_cookie_is_opaque_and_private_reads_do_not_write(client, user):
    response, context = sign_in(client, user)
    token = client.cookies[browser.COOKIE]
    issued = next(header for header in response.headers.get_list("set-cookie") if header.startswith(browser.COOKIE + "="))
    for flag in ("; HttpOnly", "; Secure", "; SameSite=lax", "; Path=/", "; Max-Age=2592000"):
        assert flag.lower() in issued.lower()
    assert "domain=" not in issued.lower()
    assert response.headers["cache-control"] == "no-store"
    assert token != context
    with db._session() as session:
        assert session.get(BrowserSessionORM, token) is None
        row = session.get(BrowserSessionORM, browser.digest(token))
        assert row.user_id == user.user_id and row.context_id == context
        assert row.expires_at - row.created_at == pytest.approx(30 * 86400, abs=1e-6)
        assert browser._live(row, row.created_at + 30 * 86400 - 1)
        assert not browser._live(row, row.created_at + 30 * 86400)

    statements = []
    def record(*args):
        statements.append(args[2])
    event.listen(engine, "before_cursor_execute", record)
    try:
        result = client.get(SECURE + "/api/profile/me", headers={browser.CONTEXT_HEADER: context})
    finally:
        event.remove(engine, "before_cursor_execute", record)
    assert result.status_code == 200
    assert not result.headers.get_list("set-cookie")
    assert len([sql for sql in statements if "FROM browser_sessions" in sql]) == 1
    assert not any(sql.lstrip().split()[0].upper() in {"INSERT", "UPDATE", "DELETE"} for sql in statements)


@pytest.mark.parametrize("headers", [
    {}, {"Origin": ORIGIN}, {browser.REQUEST_HEADER: "browser"},
    {"Origin": "https://foreign.test", browser.REQUEST_HEADER: "browser"},
    {"Origin": "https://sub.profkom.test", browser.REQUEST_HEADER: "browser"},
    {"Origin": "null", browser.REQUEST_HEADER: "browser"},
    {**write_headers(), "Sec-Fetch-Site": "cross-site"},
])
def test_sign_in_checks_origin_before_creating_a_session(client, user, headers):
    response = client.post(SECURE + LOGIN, json={"email": user.email, "password": user.password}, headers=headers)
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "csrf_rejected"
    assert "set-cookie" not in response.headers
    with db._session() as session:
        assert session.query(BrowserSessionORM).count() == 0


def test_account_switch_rejects_previous_context_for_read_and_write(client, user, make_user):
    _, first = sign_in(client, user)
    old = client.cookies[browser.COOKIE]
    other = make_user()
    _, second = sign_in(client, other, first)
    assert second != first
    profile = client.get(SECURE + "/api/profile/me", headers={browser.CONTEXT_HEADER: first})
    assert profile.status_code == 409
    refused = client.post(SECURE + LOGOUT, headers=write_headers(first))
    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "session_changed"
    assert client.get(SECURE + "/api/session").json()["user_id"] == other.user_id
    withdrawn = client.get(SECURE + "/api/session", headers={"Cookie": f"{browser.COOKIE}={old}"})
    assert withdrawn.status_code == 401
    assert client.post(SECURE + LOGOUT, headers=write_headers(second, Origin="https://elsewhere.test")).status_code == 403
    signed_out = client.post(SECURE + LOGOUT, headers=write_headers(second))
    assert signed_out.status_code == 204
    assert "set-cookie" not in signed_out.headers
    assert client.get(SECURE + "/api/session").status_code == 401


def test_site_tour_acknowledgment_requires_current_browser_context_and_origin(client, user):
    from registration import ensure_application

    with db._session() as session:
        ensure_application(session, user.user_id).site_tour_pending = True
        session.commit()

    _, context = sign_in(client, user)
    session_url = SECURE + "/api/session"
    acknowledge = session_url + "/site-tour/acknowledge"
    db.update_user(user.user_id, must_change_password=True)
    assert client.get(session_url).json()["site_tour_pending"] is False
    assert client.post(acknowledge, headers=write_headers(context)).status_code == 403
    db.update_user(user.user_id, must_change_password=False)

    assert client.post(acknowledge, headers=write_headers(context, Origin="https://elsewhere.test")).status_code == 403
    assert client.post(acknowledge, headers=write_headers("previous-session")).status_code == 409
    assert client.get(session_url).json()["site_tour_pending"] is True

    result = client.post(acknowledge, headers=write_headers(context))
    assert result.status_code == 204 and result.content == b""
    assert client.get(session_url).json()["site_tour_pending"] is False
    sign_in(client, user, context)
    assert client.get(session_url).json()["site_tour_pending"] is False


def test_rejects_mixed_credentials_and_retired_contract(client, user, monkeypatch):
    _, context = sign_in(client, user)
    assert client.get(SECURE + "/api/session", headers=user.headers).status_code == 401
    monkeypatch.setenv("PROFKOM_LEGACY_AUTH", "0")
    client.cookies.clear()
    assert client.get(SECURE + "/api/session", headers=user.headers).status_code == 401
    assert client.post(SECURE + "/api/auth/refresh", headers={"Cookie": f"refresh_token={user.refresh_token}"}).status_code == 401
    assert client.post(SECURE + "/api/auth/login", json={"email": user.email, "password": user.password}).status_code == 401
    assert client.get(SECURE + "/api/files/unknown/content", headers={"Cookie": f"access_token={user.access_token}"}).status_code == 401
    assert context


def test_expired_or_banned_session_never_revives(client, user):
    sign_in(client, user)
    db.update_user(user.user_id, banned=True)
    assert client.get(SECURE + "/api/session").status_code == 401
    db.update_user(user.user_id, banned=False)
    assert client.get(SECURE + "/api/session").status_code == 401
    sign_in(client, user)
    with db._session() as session:
        row = session.get(BrowserSessionORM, browser.digest(client.cookies[browser.COOKIE]))
        row.expires_at = datetime.now(timezone.utc).timestamp() - 1
        session.commit()
    assert client.get(SECURE + "/api/session").status_code == 401
    assert browser.purge_expired() == 1


def test_logout_all_cancels_both_sessions(client, user):
    sign_in(client, user)
    first = client.cookies[browser.COOKIE]
    client.cookies.clear()
    _, context = sign_in(client, user)
    assert client.post(SECURE + "/api/auth/logout-all", headers=write_headers(context)).status_code == 200
    assert client.get(SECURE + "/api/session").status_code == 401
    assert client.get(SECURE + "/api/session", headers={"Cookie": f"{browser.COOKIE}={first}"}).status_code == 401


def test_cookie_auth_openapi_and_logout_reject_anonymous(client):
    paths = client.get("/openapi.json").json()["paths"]
    assert paths[LOGOUT]["post"]["security"] == [{"BrowserSession": []}]
    assert "security" not in paths[LOGIN]["post"]
    assert "BrowserSession" in next(entry for entry in paths["/api/session"]["get"]["security"] if "BrowserSession" in entry)
    assert client.post(SECURE + LOGOUT, headers=write_headers()).status_code == 401


def test_auth_validation_does_not_echo_password(client):
    marker = "synthetic-value-to-redact"
    response = client.post(SECURE + LOGIN, headers=write_headers(),
                           json={"email": "bad-email", "password": {"unexpected": marker}})
    assert response.status_code == 422 and marker not in response.text


def test_vk_exchange_creates_one_browser_session_without_a_token_pair(client, mock_vk):
    mock_vk(user_id="777")
    response = client.post(SECURE + "/api/auth/browser/vk", headers=write_headers(),
                           json={"access_token": "synthetic-vk-token"})
    assert response.status_code == 204 and response.content == b""
    snapshot = client.get(SECURE + "/api/session")
    assert snapshot.status_code == 200 and snapshot.json()["account_state"] == "pending"
    with db._session() as session:
        user_id = snapshot.json()["user_id"]
        assert session.query(BrowserSessionORM).filter_by(user_id=user_id).count() == 1
        assert session.query(RefreshTokenORM).filter_by(user_id=user_id).count() == 0


def test_service_browser_session_expires_earlier_and_is_revoked_on_rotation(client, monkeypatch):
    import service_account
    from auth import hash_password
    from settings import settings

    password = "Synthetic-Service-Browser-Only"
    monkeypatch.setattr(settings, "ROOT_LOGIN", "root")
    monkeypatch.setattr(settings, "ROOT_PASSWORD_HASH", hash_password(password))
    service_account.sync()
    response = client.post(SECURE + LOGIN, headers=write_headers(),
                           json={"email": "root", "password": password})
    assert response.status_code == 204
    cookie = next(value for value in response.headers.get_list("set-cookie") if value.startswith(browser.COOKIE + "="))
    assert "Max-Age=28800" in cookie
    assert client.get(SECURE + "/api/session").status_code == 200

    monkeypatch.setattr(settings, "ROOT_PASSWORD_HASH", hash_password(password + "-rotated"))
    service_account.sync()
    assert client.get(SECURE + "/api/session").status_code == 401


@pytest.mark.parametrize("already_deputy", [False, True])
def test_chair_transfer_expires_every_device_of_successor(client, superuser, make_user, already_deputy):
    successor = make_user()
    if already_deputy:
        db.set_chair_deputies([successor.user_id], db.get_leadership().revision)
    sessions = []
    for _ in range(2):
        client.cookies.clear()
        sign_in(client, successor)
        sessions.append(dict(client.cookies))
    client.cookies.clear()
    response = client.post("/api/leadership/transfer", headers=superuser.headers,
                           json={"expected_revision": db.get_leadership().revision,
                                 "new_chair_user_id": successor.user_id})
    assert response.status_code == 200
    for cookies in sessions:
        client.cookies.clear()
        client.cookies.update(cookies)
        assert client.get(SECURE + "/api/session").status_code == 401
    client.cookies.clear()
    sign_in(client, successor)
    assert "transfer_chair" in client.get(SECURE + "/api/session").json()["capabilities"]
