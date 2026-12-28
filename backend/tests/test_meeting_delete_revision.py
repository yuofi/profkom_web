"""A revision protects edits only within the confirmed meeting ID."""


def _subevent_with_leader(client, superuser, user):
    season = client.post("/api/seasons", json={
        "title": "Сезон", "type": "winter_spring", "starts_at": "2026-01-01T00:00:00Z", "ends_at": "2026-05-31T23:59:59Z",
    }, headers=superuser.headers).json()
    event_id = client.post("/api/events", json={"season_id": season["season_id"], "title": "Посвят"}, headers=superuser.headers).json()["event_id"]
    sub_id = client.post(f"/api/events/{event_id}/subevents", json={"title": "Квест"}, headers=superuser.headers).json()["subevent_id"]
    assert client.put(f"/api/subevents/{sub_id}/leaders", json={"user_ids": [user.user_id], "expected_revision": 1}, headers=superuser.headers).status_code == 200
    return event_id, sub_id


MEETING = {"title": "Синхрон", "starts_at": "2026-03-02T19:00:00Z", "join_url": "https://telemost.yandex.ru/1"}


def _seen(meeting):
    return {"expected_meeting_id": meeting["meeting_id"], "expected_revision": meeting["revision"]}


def test_meeting_edit_and_removal_require_the_same_announcement_and_version(client, superuser, user):
    event_id, sub_id = _subevent_with_leader(client, superuser, user)
    h = superuser.headers
    for path in (f"/api/subevents/{sub_id}/meeting", f"/api/events/{event_id}/meeting"):
        def remove(seen):
            return client.request("DELETE", path, json=seen, headers=h)

        first = client.put(path, json=MEETING, headers=h).json()
        changed = client.put(path, json={**MEETING, **_seen(first), "title": "Перенесли"}, headers=h).json()
        assert changed["revision"] == first["revision"] + 1
        assert remove(_seen(first)).status_code == 409
        assert client.get(path, headers=h).json()["title"] == "Перенесли"
        assert remove(_seen(changed)).status_code == 200
        assert client.get(path, headers=h).json() is None
        assert remove(_seen(changed)).status_code == 200
        assert client.put(path, json={**MEETING, **_seen(first)}, headers=h).status_code == 409

        new = client.put(path, json={**MEETING, "title": "Следующая встреча"}, headers=h).json()
        assert first["revision"] == new["revision"] and first["meeting_id"] != new["meeting_id"]
        for response in (
            client.put(path, json={**MEETING, **_seen(first)}, headers=h),
            remove(_seen(first)),
            client.put(path, json={**MEETING, "expected_revision": 1}, headers=h),
        ):
            assert response.status_code == 409 and response.json()["detail"]["code"] == "revision_conflict"
        assert client.get(path, headers=h).json() == new


def test_meeting_delete_needs_id_revision_and_access(client, superuser, user, make_user):
    outsider = make_user()
    _, sub_id = _subevent_with_leader(client, superuser, user)
    path = f"/api/subevents/{sub_id}/meeting"
    seen = _seen(client.put(path, json=MEETING, headers=user.headers).json())
    assert client.request("DELETE", path, json=seen, headers=outsider.headers).status_code == 403
    for invalid in ({"expected_revision": 1}, {**seen, "extra": 1}, None):
        assert client.request("DELETE", path, json=invalid, headers=user.headers).status_code == 422
    assert client.get(path, headers=user.headers).json()["meeting_id"] == seen["expected_meeting_id"]
