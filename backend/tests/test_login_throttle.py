"""Ordinary password sign-in on synthetic SQLite, including both HTTP contracts."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import browser_sessions as browser
import login_throttle as throttle
import main
from database import db
from service_account_models import ServiceLoginThrottleORM as Bucket
from test_proxy_client_ip import from_peer


LOGIN = "/api/auth/login"
BROWSER_LOGIN = "/api/auth/browser/login"
ORIGIN = "https://profkom.test"
WINDOW = throttle.THROTTLE_WINDOW_S
START = WINDOW * 2_000_000


@pytest.fixture(autouse=True)
def isolate_login(monkeypatch, client):
    monkeypatch.setenv("BROWSER_AUTH_ORIGIN", ORIGIN)
    monkeypatch.setattr(throttle, "time", lambda: START + 13.6)
    client.cookies.clear()
    yield
    client.cookies.clear()


def login(client, email, password="synthetic-wrong", *, path=LOGIN, forwarded="203.0.113.1"):
    return client.post(
        path, json={"email": email, "password": password},
        headers={"Origin": ORIGIN, browser.REQUEST_HEADER: "browser", "X-Forwarded-For": forwarded},
    )


def test_both_routes_share_a_limit_before_hashing_and_release_it_next_window(
    app, user, make_user, monkeypatch
):
    site = from_peer(app, "172.19.0.3")
    other = make_user()
    monkeypatch.setattr(throttle, "PAIR_LIMIT", 2)
    assert login(site, user.email).status_code == 401
    assert login(site, user.email.upper(), path=BROWSER_LOGIN).status_code == 401
    with monkeypatch.context() as blocked:
        blocked.setattr(main, "verify_password", lambda *_: pytest.fail("bcrypt ran while limited"))
        for path in (LOGIN, BROWSER_LOGIN):
            limited = login(site, user.email, user.password, path=path, forwarded="198.51.100.4, 203.0.113.1")
            assert limited.status_code == 429
            assert limited.headers["Retry-After"] == str(WINDOW - 13)
            assert "set-cookie" not in limited.headers

    # A different user behind the same proxy, and the same user elsewhere, can sign in.
    assert login(site, other.email, other.password, path=BROWSER_LOGIN).status_code == 204
    assert login(site, user.email, user.password, forwarded="198.51.100.4").status_code == 200
    monkeypatch.setattr(throttle, "time", lambda: START + WINDOW)
    assert login(site, user.email, user.password).status_code == 200


def test_unknown_vk_only_and_wrong_password_use_the_same_verifier_and_response(
    client, user, make_user, monkeypatch
):
    vk_only = make_user(password=None)
    verified = []
    verify = main.verify_password

    def check(password, hashed):
        verified.append(bool(hashed))
        return verify(password, hashed)

    monkeypatch.setattr(main, "verify_password", check)
    for email in (user.email, vk_only.email, "unknown@example.org"):
        response = login(client, email, path=BROWSER_LOGIN)
        assert response.status_code == 401
        assert response.json() == {
            "detail": {"code": "unauthenticated", "message": "Invalid credentials", "fields": {}}
        }
    assert verified == [True, True, True]


def test_success_does_not_consume_a_slot_or_clear_other_failures(client, user, monkeypatch):
    monkeypatch.setattr(throttle, "PAIR_LIMIT", 2)
    assert login(client, user.email).status_code == 401
    for _ in range(2):
        assert login(client, user.email, user.password).status_code == 200
    assert login(client, user.email).status_code == 401
    assert login(client, user.email, user.password).status_code == 429


def test_missing_peer_fails_closed_and_does_not_trust_forwarded_headers(app, user, monkeypatch):
    async def no_peer(scope, receive, send):
        await app({**scope, "client": None}, receive, send)

    site = TestClient(no_peer)
    monkeypatch.setattr(throttle, "PAIR_LIMIT", 1)
    assert login(site, user.email).status_code == 401
    assert login(site, user.email, user.password, forwarded="198.51.100.4").status_code == 429


def test_address_and_network_budgets_are_independent_and_store_only_opaque_keys(monkeypatch):
    monkeypatch.setattr(throttle, "EMAIL_LIMIT", 2)
    monkeypatch.setattr(throttle, "IP_LIMIT", 2)
    first, second, third = "203.0.113.1", "203.0.113.2", "203.0.113.3"
    email = "person@example.org"
    throttle.reserve(first, email)
    throttle.reserve(second, email.upper())
    with pytest.raises(HTTPException) as limited:
        throttle.reserve(third, email)
    assert limited.value.status_code == 429
    throttle.reserve(third, "one@example.org")
    throttle.reserve(third, "two@example.org")
    with pytest.raises(HTTPException) as limited:
        throttle.reserve(third, "three@example.org")
    assert limited.value.status_code == 429
    with db._session() as session:
        keys = [row.key for row in session.query(Bucket)]
        assert len(keys) == 10  # four pairs, three addresses and three client IPs
        assert all(key.startswith("login:") and len(bytes.fromhex(key[6:])) == 32 for key in keys)


def test_concurrent_reservations_cannot_overspend_and_old_success_cannot_refund_new_window(monkeypatch):
    monkeypatch.setattr(throttle, "PAIR_LIMIT", 1)
    barrier = Barrier(4)
    args = ("203.0.113.1", "person@example.org")

    def reserve(_):
        barrier.wait(timeout=5)
        try:
            return throttle.reserve(*args)
        except HTTPException as error:
            assert error.status_code == 429
            return None

    with ThreadPoolExecutor(max_workers=4) as pool:
        attempts = list(pool.map(reserve, range(4)))
    assert attempts.count(None) == 3
    winner = next(attempt for attempt in attempts if attempt)
    throttle.reserve("203.0.113.2", "second@example.org")
    monkeypatch.setattr(throttle, "time", lambda: START + 2 * WINDOW)
    throttle.reserve(*args)
    with db.atomic():
        winner.release()
    with db._session() as session:
        rows = session.query(Bucket).all()
        assert len(rows) == 3 and all(row.count == 1 for row in rows)
