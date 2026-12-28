"""Mention and assignee candidates: one batch read decision, the same as task_read per person."""
from database import db, TaskORM, UserORM
import access
from task_queues import task_readers, _task_read
from test_v13_tracker import work  # noqa: F401
from test_tracker_queues import make_queue, request_grant, create_in, legacy_queue
from test_tracker_control_guards import legacy_control
from test_website_support import setup_support, report, ok
from test_tracker_reader_policy import accounting


def test_task_view_policy_is_the_one_mirrored_by_batch_readers():
    # task_readers mirrors these relations source by source; a policy change must revisit it.
    assert access.roles_for("task.view") == access.TACHKI | {access.HR_MASTER, access.HR_DEPUTY, access.HR_TRACKER_READER,
        access.BLOCK_HR, access.SUBEVENT_HR, access.EVENT_TEAM} | access.AREA_TEAM


def test_create_invites_active_assignee_to_one_ticket_only(client, work, make_user):
    author, member, guest = (work[key] for key in ('master', 'member', 'outside'))
    archived, banned = make_user(), make_user()
    with db._session() as session:
        session.get(UserORM, archived.user_id).account_state = 'archived'
        session.get(UserORM, banned.user_id).banned = True
        session.commit()
    qid = work['task']['queue']['queue_id']
    path = '/api/task-queues/' + qid
    candidates = ok(client.get(path, headers=author.headers))['assignable_users']
    assert guest.user_id in {p['user_id'] for p in candidates if not p['can_watch']}
    assert 'assignable_users' not in ok(client.get(path, headers=member.headers))
    payload = dict(work['payload'], queue_id=qid, assignees=[{'user_id': guest.user_id}])
    for invalid in (archived, banned):
        assert invalid.user_id not in {p['user_id'] for p in candidates}
        bad = dict(payload, assignees=[*payload['assignees'], {'user_id': invalid.user_id}])
        assert client.post('/api/tasks', headers=author.headers, json=bad).status_code == 422
    assert client.post('/api/tasks', headers=member.headers, json=payload).status_code == 403
    assert client.post('/api/tasks', headers=author.headers, json=dict(payload, assignees=[], watcher_user_ids=[guest.user_id])).status_code == 422
    task = ok(client.post('/api/tasks', headers=author.headers, json=payload))
    ticket = '/api/tasks/' + task['task_id']
    assert ok(client.get(ticket, headers=guest.headers))['queue']['readable'] is False
    assert client.get(path, headers=guest.headers).status_code == 403
    assert client.get('/api/tasks/'+work['task']['task_id'], headers=guest.headers).status_code == 404
    assert client.get(ticket+'/assessment-inputs', headers=guest.headers).status_code == 403
    grants = ok(client.get(ticket+'/mentions', headers=author.headers))['items']
    assert [(g['target']['user_id'], g['status']) for g in grants] == [(guest.user_id, 'approved')]


def test_private_queue_initial_invitation_does_not_open_neighboring_tasks(client, work):
    queue = make_queue(client, work, key="ONEONLY", private=True)
    guest = work["outside"]
    hidden = create_in(client, work, queue, assignees=[])
    task = create_in(client, work, queue, assignees=[{"user_id": guest.user_id}])
    assert not task["assignments"][0].get("assignee_unavailable_reason")
    assert ok(client.get("/api/tasks/"+task["task_id"], headers=guest.headers))["queue"]["readable"] is False
    assert client.get("/api/tasks/"+hidden["task_id"], headers=guest.headers).status_code == 404
    assert client.get("/api/task-queues/"+queue["queue_id"], headers=guest.headers).status_code == 403


def test_batch_readers_match_task_read_for_every_person_and_queue_kind(client, work, superuser, make_user):
    w = work; block_task = w['task']['task_id']
    comment = client.post('/api/tasks/' + block_task + '/comments', headers=w['member'].headers,
                          json={'content': 'Нужна помощь', 'mentioned_user_ids': [w['outside'].user_id]})
    assert comment.status_code == 200, comment.text
    request = client.get('/api/tasks/' + block_task + '/mentions', headers=w['master'].headers).json()['items'][0]
    approved = client.post('/api/tasks/' + block_task + '/mentions/' + request['request_id'] + '/approve',
                           headers=w['master'].headers, json={'expected_revision': request['revision']})
    assert approved.status_code == 200, approved.text
    private = make_queue(client, w, key='PRIV', private=True); private_task = create_in(client, w, private, title='Закрытая', assignees=[])['task_id']
    member_of = make_user(); request_grant(client, private, member_of, w['master'])
    independent = legacy_queue(client, w['outside'], 'INDEP')
    created = client.post('/api/tasks', headers=w['outside'].headers, json={'queue_id': independent['queue_id'], 'season_id': w['task']['season_id'],
                          'title': 'Без команды', 'description': '', 'deadline_at': w['task']['deadline_at']})
    assert created.status_code == 200, created.text
    control, _ = legacy_control(w)
    support_master, _ = setup_support(client, superuser, make_user); author = make_user()
    ticket = ok(report(client, author)[0])['task_id']
    archived = make_user()
    with db._session() as session:
        session.get(UserORM, archived.user_id).account_state = 'archived'; session.commit()
    readers = {}
    with db._session() as session:
        people = [row.user_id for row in session.query(UserORM)]
        for task_id in (block_task, private_task, created.json()['task_id'], control, ticket):
            task = session.get(TaskORM, task_id)
            readers[task_id] = task_readers(session, task, people)
            assert readers[task_id] == {uid for uid in people if _task_read(session, task, uid)}, task_id
    assert {w['master'].user_id, w['member'].user_id, w['outside'].user_id, superuser.user_id} <= readers[block_task]
    assert member_of.user_id in readers[private_task] and w['member'].user_id not in readers[private_task]
    assert readers[created.json()['task_id']] >= {w['member'].user_id, author.user_id} and archived.user_id not in readers[created.json()['task_id']]
    assert not readers[control]
    assert readers[ticket] == {author.user_id, support_master.user_id, w["master"].user_id}


def test_candidates_mark_who_can_be_assigned_and_closed_tasks_offer_only_readers(client, work, superuser, make_user):
    w = work; path = '/api/tasks/' + w['task']['task_id']

    def offered(actor, task_path=path):
        response = client.get(task_path + '/mention-candidates', headers=actor.headers)
        assert response.status_code == 200, response.text
        return {row['user_id']: row['can_assign'] for row in response.json()['items']}

    by_author = offered(w['master'])
    assert w['outside'].user_id in by_author and all(by_author.values())
    by_chair = offered(superuser)
    assert by_chair[w['master'].user_id] and by_chair[w['member'].user_id] and by_chair[superuser.user_id]
    assert by_chair[w['outside'].user_id] is False
    task = client.get(path, headers=superuser.headers).json()
    refused = client.post(path + '/assignees/' + str(w['outside'].user_id) + '/add', headers=superuser.headers, json={'expected_revision': task['revision']})
    assert refused.status_code == 403 and refused.json()['detail']['code'] == 'task_access_approval_required'
    added = client.post(path + '/assignees/' + str(w['master'].user_id) + '/add', headers=superuser.headers, json={'expected_revision': task['revision']})
    assert added.status_code == 200, added.text

    control, _ = legacy_control(w)
    assert client.get('/api/tasks/' + control + '/mention-candidates',headers=superuser.headers).status_code==404

    support_master, _ = setup_support(client, superuser, make_user); author = make_user()
    ticket = '/api/tasks/' + ok(report(client, author)[0])['task_id']
    in_ticket = offered(author, ticket)
    assert set(in_ticket) == {author.user_id, support_master.user_id, w["master"].user_id} and all(in_ticket.values())
    mention = client.post(ticket + '/comments', headers=author.headers, json={'content': 'Призыв читателя', 'mentioned_user_ids': [support_master.user_id]})
    assert mention.status_code == 200, mention.text
    hidden = client.post(ticket + '/comments', headers=author.headers, json={'content': 'Посторонний', 'mentioned_user_ids': [w['outside'].user_id]})
    assert hidden.status_code == 403


def test_add_watcher_uses_existing_access_and_leaves_assignees_and_accounting_intact(client, work, superuser):
    task = work['task']
    path = f"/api/tasks/{task['task_id']}"
    editor, assignee, outsider = (work[key] for key in ('master', 'member', 'outside'))
    before = accounting(task['task_id'])
    assert 'add_task_watcher' in task['capabilities']
    member_view = ok(client.get(path, headers=assignee.headers))
    assert 'add_task_watcher' in member_view['capabilities']
    assert 'remove_task_watcher' in member_view['capabilities']
    possible = ok(client.get(path+'/mention-candidates', headers=assignee.headers, params={'readers_only': True}))['items']
    assert {superuser.user_id, assignee.user_id} <= {row['user_id'] for row in possible}
    assert outsider.user_id not in {row['user_id'] for row in possible}

    def add(target, actor=editor, revision=task['revision']):
        return client.post(f'{path}/watchers/{target.user_id}/add', headers=actor.headers,
                           json={'expected_revision': revision})

    assert add(superuser, actor=outsider).status_code == 404
    assert add(outsider, actor=assignee).status_code == 403
    assert client.get(path, headers=outsider.headers).status_code == 404
    assert ok(add(assignee))['revision'] == task['revision']
    result = ok(add(superuser, actor=assignee))
    assert result['revision'] == task['revision'] + 1
    assert {row['user_id'] for row in result['watchers']} == {superuser.user_id}
    assert result['assignees'] == task['assignees']
    assert add(superuser).status_code == 409
    assert ok(add(superuser, revision=result['revision']))['revision'] == result['revision']
    history = ok(client.get(path+'/history', headers=editor.headers))['items']
    assert sum(row['kind'] == 'roster_changed' for row in history) == 1
    assert accounting(task['task_id']) == before


def test_private_queue_reader_invites_guest_to_only_one_task(client, work, make_user):
    queue = make_queue(client, work, key="INVITE", private=True)
    owner, reader, guest, other = (work["master"], work["member"], work["outside"], make_user())
    request_grant(client, queue, reader, owner)
    task = create_in(client, work, queue, title="Доступная гостю задача", assignees=[])
    sibling = create_in(client, work, queue, title="Другая задача", assignees=[])
    path = f'/api/tasks/{task["task_id"]}'
    reader_view = ok(client.get(path, headers=reader.headers))
    assert "add_task_watcher" in reader_view["capabilities"]
    assert "assign_task_participants" in reader_view["capabilities"]
    candidates = ok(client.get(path + "/mention-candidates?readers_only=true", headers=reader.headers))
    assert guest.user_id in {row["user_id"] for row in candidates["items"] if row["can_assign"]}
    assert client.get(path, headers=guest.headers).status_code == 404
    invite = f"{path}/watchers/{guest.user_id}/add"
    command = {"expected_revision": task["revision"]}
    added = ok(client.post(invite, headers=reader.headers, json=command))
    guest_view = ok(client.get(f'/api/tasks/{task["task_key"]}', headers=guest.headers))
    assert not guest_view["queue"]["readable"]
    assert [row["user_id"] for row in guest_view["watchers"]] == [guest.user_id]
    assert not guest_view["assignees"]
    assert {"add_task_watcher", "remove_task_watcher", "assign_task_participants"} <= set(guest_view["capabilities"])
    assert client.post(f"{path}/watchers/{other.user_id}/add", headers=guest.headers,
                       json={"expected_revision": added["revision"]}).status_code == 403
    assert client.get(f'/api/tasks/{sibling["task_id"]}', headers=guest.headers).status_code == 404
    assert client.get(f'/api/task-queues/{queue["queue_id"]}', headers=guest.headers).status_code == 403
    assert client.get("/api/tasks", params={"queue_id": queue["queue_id"]}, headers=guest.headers).status_code == 403
    repeated = ok(client.post(invite, headers=reader.headers, json={"expected_revision": added["revision"]}))
    assert repeated["revision"] == added["revision"]
    assigned = ok(client.post(f"{path}/assignees/{owner.user_id}/add", headers=guest.headers,
                              json={"expected_revision": added["revision"]}))
    assert [row["user_id"] for row in assigned["assignees"]] == [owner.user_id]
    removed = ok(client.post(f"{path}/assignees/{owner.user_id}/remove", headers=reader.headers,
                             json={"expected_revision": assigned["revision"]}))
    assert removed["assignees"] == []
    trimmed = ok(client.post(f"{path}/watchers/{owner.user_id}/remove", headers=guest.headers,
                             json={"expected_revision": removed["revision"]}))
    assert [row["user_id"] for row in trimmed["watchers"]] == [guest.user_id]
    left = ok(client.post(f"{path}/unwatch", headers=guest.headers, json={
        "expected_revision": trimmed["revision"],
    }))
    # This response contains the updated roster even though the next GET is denied.
    assert left["watchers"] == [] and left["revision"] == trimmed["revision"] + 1
    assert client.get(path, headers=guest.headers).status_code == 404
    assert client.post(f"{path}/assignees/{owner.user_id}/add", headers=guest.headers,
                       json={"expected_revision": left["revision"]}).status_code == 404
    # Targeted removal of one's own invitation must revoke it just like unwatch.
    invited = ok(client.post(invite, headers=reader.headers, json={"expected_revision": left["revision"]}))
    ok(client.post(f"{path}/watchers/{guest.user_id}/remove", headers=guest.headers,
                   json={"expected_revision": invited["revision"]}))
    assert client.get(path, headers=guest.headers).status_code == 404


def test_approved_mention_allows_roster_changes_without_joining_or_watching(client, work):
    task, author, member, guest = (work[key] for key in ("task", "master", "member", "outside"))
    path = f"/api/tasks/{task['task_id']}"
    ok(client.post(path + "/comments", headers=member.headers, json={
        "content": f"Призыв [участника](/contacts/{guest.user_id})",
        "mentioned_user_ids": [guest.user_id],
    }))
    request, = ok(client.get(path + "/mentions", headers=author.headers))["items"]
    ok(client.post(f"{path}/mentions/{request['request_id']}/approve", headers=author.headers,
                   json={"expected_revision": request["revision"]}))
    view = ok(client.get(path, headers=guest.headers))
    assert {"remove_task_assignee", "assign_task_participants"} <= set(view["capabilities"])
    assert "edit_task" in view["capabilities"]
    assert "manage_task_access" not in view["capabilities"]
    assert not view["queue"]["readable"] and not view["watchers"]
    updated = ok(client.post(f"{path}/assignees/{member.user_id}/remove", headers=guest.headers,
                             json={"expected_revision": view["revision"]}))
    assert [person["user_id"] for person in updated["watchers"]] == [member.user_id]
    assert not updated["assignees"]
