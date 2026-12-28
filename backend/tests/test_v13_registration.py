import pytest
from database import db
from test_v13_access_contract import REGISTER


def signup(client):
    r = client.post("/api/auth/register", json=REGISTER)
    assert r.status_code == 201
    h = {"Authorization": "Bearer " + r.json()["access_token"]}
    return h, client.get("/api/registrations/me", headers=h).json()


@pytest.mark.parametrize("reject_first", [False, True])
def test_email_taken_after_edit_blocks_resubmission_or_approval(client, superuser, reject_first):
    headers, current = signup(client)
    path = "/api/registrations/" + str(current["user_id"])
    if reject_first:
        current = client.post(path + "/reject", headers=superuser.headers,
                              json={"expected_revision": current["revision"], "reason": "Synthetic"}).json()
    email = "synthetic-changed@example.com"
    edited = client.patch("/api/registrations/me", headers=headers,
                          json={"expected_revision": current["revision"],
                                "fields": {**current["fields"], "email": email}}).json()
    other = client.post("/api/auth/register", json={**REGISTER, "email": email.upper(), "tg": "synthetic_changed"})
    assert other.status_code == 201
    revision = {"expected_revision": edited["revision"]}
    if reject_first:
        decision = client.post("/api/registrations/me/resubmit", headers=headers, json=revision)
    else:
        waiting = client.get("/api/registrations", headers=superuser.headers).json()["items"]
        listed = next(r for r in waiting if r["user_id"] == current["user_id"])
        assert "approve_registration" not in listed["capabilities"]
        assert "reject_registration" in listed["capabilities"]
        decision = client.post(path + "/approve", headers=superuser.headers, json=revision)
    assert decision.status_code == 409 and decision.json()["detail"]["code"] == "email_taken"
    assert client.get("/api/registrations/me", headers=headers).json() == edited
    fixed = client.patch("/api/registrations/me", headers=headers,
                         json={**revision, "fields": current["fields"]}).json()
    if reject_first:
        fixed = client.post("/api/registrations/me/resubmit", headers=headers,
                            json={"expected_revision": fixed["revision"]}).json()
        assert fixed["attempts_used"] == current["attempts_used"] + 1
    assert client.post(path + "/approve", headers=superuser.headers,
                       json={"expected_revision": fixed["revision"]}).status_code == 200


def test_registration_approval_and_contact_preservation(client, superuser):
    h, r = signup(client)
    assert r["attempts_used"] == 1 and r["status"] == "pending"
    assert client.get("/api/registrations", headers=h).status_code == 403
    queue = client.get("/api/registrations", headers=superuser.headers).json()["items"]
    ready = next(item for item in queue if item["user_id"] == r["user_id"])
    assert ready["fields"]["gender"] == r["fields"]["gender"] == REGISTER["gender"]
    assert "approve_registration" in ready["capabilities"]
    tour = "/api/session/site-tour/acknowledge"
    assert client.get("/api/session", headers=h).json()["site_tour_pending"] is False
    assert client.post(tour, headers=h).status_code == 403
    assert client.get("/api/session", headers=superuser.headers).json()["site_tour_pending"] is False
    a = client.post(
        f"/api/registrations/{r['user_id']}/approve",
        headers=superuser.headers,
        json={"expected_revision": r["revision"]},
    )
    assert a.status_code == 200, a.text
    assert a.json()["status"] == "approved"
    session = client.get("/api/session", headers=h).json()
    assert session["account_state"] == "active"
    assert session["site_tour_pending"] is True
    assert client.post(tour, headers=superuser.headers).status_code == 204
    assert client.get("/api/session", headers=h).json()["site_tour_pending"] is True
    for _ in range(2):
        acknowledged = client.post(tour, headers=h)
        assert acknowledged.status_code == 204 and acknowledged.content == b""
    assert client.get("/api/session", headers=h).json()["site_tour_pending"] is False
    duplicate = client.post(f"/api/registrations/{r['user_id']}/approve", headers=superuser.headers,
                            json={"expected_revision": a.json()["revision"]})
    assert duplicate.status_code == 409
    assert client.get("/api/session", headers=h).json()["site_tour_pending"] is False
    p = client.get("/api/profile/me", headers=h).json()
    assert p["phone"] == REGISTER["phone"] and p["in_profcom"] is True
    assert client.get("/api/contacts", headers=h).status_code == 200


def test_approval_does_not_schedule_a_tour_for_an_already_active_account(client, superuser):
    headers, application = signup(client)
    user_id = application["user_id"]
    db.update_user(user_id, account_state="active")

    approved = client.post(f"/api/registrations/{user_id}/approve", headers=superuser.headers,
                           json={"expected_revision": application["revision"]})
    assert approved.status_code == 200, approved.text
    assert client.get("/api/session", headers=headers).json()["site_tour_pending"] is False


def test_registration_resubmissions_limit_and_reset(client, superuser):
    h, r = signup(client)
    uid = r["user_id"]
    for n in range(1, 6):
        assert r["attempts_used"] == n
        r = client.post(
            f"/api/registrations/{uid}/reject",
            headers=superuser.headers,
            json={"expected_revision": r["revision"], "reason": "Уточнить"},
        ).json()
        if n < 5:
            old = r["revision"]
            r = client.post(
                "/api/registrations/me/resubmit",
                headers=h,
                json={"expected_revision": old},
            ).json()
            assert r["total_submissions"] == n + 1
            assert (
                client.post(
                    "/api/registrations/me/resubmit",
                    headers=h,
                    json={"expected_revision": old},
                ).status_code
                == 409
            )
    assert (
        client.post(
            "/api/registrations/me/resubmit",
            headers=h,
            json={"expected_revision": r["revision"]},
        ).status_code
        == 409
    )
    reset = client.post(
        f"/api/registrations/{uid}/reset-attempts",
        headers=superuser.headers,
        json={"expected_revision": r["revision"], "reason": "Исправлена ошибка"},
    ).json()
    assert (
        reset["attempts_used"] == 0
        and reset["total_submissions"] == 5
        and reset["status"] == "rejected"
    )
    assert (
        client.get("/api/session", headers=h).json()["registration_status"]
        == "rejected"
    )


def test_incomplete_application_cannot_be_approved(client, superuser, mock_vk):
    """A VK account starts with an empty group and no study basis chosen (A-ROL-20)."""
    mock_vk(user_id="4242")
    r = client.post("/api/auth/vk", json={"access_token": "vk-token"})
    assert r.status_code == 200, r.text
    h = {"Authorization": "Bearer " + r.json()["access_token"]}
    a = client.get("/api/registrations/me", headers=h).json()
    assert a["fields"]["group_number"] == "" and a["fields"]["funding"] is None
    queue = client.get("/api/registrations", headers=superuser.headers).json()["items"]
    draft = next(item for item in queue if item["user_id"] == a["user_id"])
    assert "approve_registration" not in draft["capabilities"]
    assert "reject_registration" in draft["capabilities"]
    assert (
        client.post(
            f"/api/registrations/{a['user_id']}/approve",
            headers=superuser.headers,
            json={"expected_revision": a["revision"]},
        ).status_code
        == 422
    )
    assert client.get("/api/session", headers=h).json()["account_state"] == "pending"

def submitted_notices(superuser):
    from database import NotificationORM

    with db._session() as s:
        return s.query(NotificationORM).filter_by(user_id=superuser.user_id, kind="registration_submitted").count()


def vk_applicant(client, mock_vk, vk_id="5151"):
    mock_vk(user_id=vk_id)
    r = client.post("/api/auth/vk", json={"access_token": "vk-token"})
    assert r.status_code == 200, r.text
    h = {"Authorization": "Bearer " + r.json()["access_token"]}
    return h, client.get("/api/registrations/me", headers=h).json()


def filled(application, **changes):
    fields = {**application["fields"], **{k: v for k, v in REGISTER.items() if k in application["fields"] and k != "email"}}
    return {**fields, "email": application["fields"]["email"], "group_number": str(REGISTER["group_number"]), **changes}


@pytest.mark.parametrize("group", ["ВМК-3курс", "ABC", "0", "99999", "99", "701", ""])
def test_application_group_is_a_number_from_100_to_700(client, group):
    """A-ROL-17: the same rule as the sign-up and the profile; a bad group is 422."""
    h, a = signup(client)
    r = client.patch("/api/registrations/me", headers=h,
                     json={"expected_revision": a["revision"], "fields": filled(a, group_number=group)})
    assert r.status_code == 422, r.text
    ok = client.patch("/api/registrations/me", headers=h,
                      json={"expected_revision": a["revision"], "fields": filled(a, group_number=" 305 ")})
    assert ok.status_code == 200, ok.text
    assert ok.json()["fields"]["group_number"] == "305"


def test_vk_application_reaches_reviewers_once_complete(client, superuser, mock_vk):
    """A-ROL-20: a VK account starts incomplete and silent; the first complete save notifies."""
    before = submitted_notices(superuser)
    h, a = vk_applicant(client, mock_vk)
    assert a["status"] == "pending" and a["fields"]["funding"] is None
    assert submitted_notices(superuser) == before
    saved = client.patch("/api/registrations/me", headers=h,
                         json={"expected_revision": a["revision"], "fields": filled(a, funding="contract")})
    assert saved.status_code == 200, saved.text
    assert submitted_notices(superuser) == before + 1
    again = client.patch("/api/registrations/me", headers=h,
                         json={"expected_revision": saved.json()["revision"], "fields": filled(saved.json(), residence="Москва, ДАС", funding="contract")})
    assert again.status_code == 200 and submitted_notices(superuser) == before + 1
    approved = client.post(f"/api/registrations/{a['user_id']}/approve", headers=superuser.headers,
                           json={"expected_revision": again.json()["revision"]})
    assert approved.status_code == 200, approved.text
    assert db.get_contact(a["user_id"]).budget is False
    assert client.get("/api/session", headers=h).json()["site_tour_pending"] is True


def test_application_email_is_unique_regardless_of_case(client):
    """A-ROL-16: another account's address in other letters is still taken."""
    signup(client)
    other = client.post("/api/auth/register", json={**REGISTER, "email": "second@example.com", "tg": "second_tg"})
    assert other.status_code == 201, other.text
    h = {"Authorization": "Bearer " + other.json()["access_token"]}
    a = client.get("/api/registrations/me", headers=h).json()
    taken = client.patch("/api/registrations/me", headers=h,
                         json={"expected_revision": a["revision"], "fields": {**a["fields"], "email": REGISTER["email"].upper()}})
    assert taken.status_code == 409, taken.text
    assert client.post("/api/auth/register", json={**REGISTER, "email": REGISTER["email"].title()}).status_code == 409


def test_queue_puts_waiting_first_and_filters_by_status(client, superuser):
    """A-ROL-21: pending, then rejected, then approved; a status shows only its own."""
    from domain_models import RegistrationORM

    ids = []
    for n in range(5):
        r = client.post("/api/auth/register", json={**REGISTER, "email": f"queue{n}@example.com", "tg": f"queue_tg{n}"})
        assert r.status_code == 201, r.text
        h = {"Authorization": "Bearer " + r.json()["access_token"]}
        ids.append(client.get("/api/registrations/me", headers=h).json())
    older, rejected, pending, latest, undated = ids
    for application in (older, latest, undated):
        client.post(f"/api/registrations/{application['user_id']}/approve", headers=superuser.headers,
                    json={"expected_revision": application["revision"]}).raise_for_status()
    with db._session() as session:
        session.get(RegistrationORM, undated["user_id"]).history_json = "[]"
        session.commit()
    client.post(f"/api/registrations/{rejected['user_id']}/reject", headers=superuser.headers,
                json={"expected_revision": rejected["revision"], "reason": "Уточните группу"})
    queue = client.get("/api/registrations", headers=superuser.headers).json()["items"]
    states = [r["status"] for r in queue]
    assert states == sorted(states, key=["pending", "rejected", "approved"].index)
    mine = [r["user_id"] for r in queue if r["user_id"] in {x["user_id"] for x in ids}]
    assert mine == [r["user_id"] for r in (pending, rejected, latest, older, undated)]
    approved = client.get("/api/registrations", params={"status": "approved"}, headers=superuser.headers).json()["items"]
    selected = {latest["user_id"], older["user_id"], undated["user_id"]}
    assert [r["user_id"] for r in approved if r["user_id"] in selected] == [latest["user_id"], older["user_id"], undated["user_id"]]
    only = client.get("/api/registrations", params={"status": "rejected"}, headers=superuser.headers).json()["items"]
    assert {r["status"] for r in only} == {"rejected"} and rejected["user_id"] in {r["user_id"] for r in only}
    assert client.get("/api/registrations", params={"status": "lost"}, headers=superuser.headers).status_code == 422


def test_dashboard_counts_waiting_registrations_for_reviewers(client, superuser, user):
    signup(client)
    waiting = client.get("/api/registrations", params={"status": "pending"}, headers=superuser.headers).json()["items"]
    assert client.get("/api/dashboard", headers=superuser.headers).json()["pending_registration_count"] == len(waiting) > 0
    assert client.get("/api/dashboard", headers=user.headers).json()["pending_registration_count"] == 0
