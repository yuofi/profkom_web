"""Atomic shared accounting, seasonal weighting and control-ticket invariants."""
import pytest
from conftest import admit_to_block
from database import db,TaskTrackerORM,BlockORM,RoleAssignmentORM,ContributionORM
from domain_models import KkrControlEpicORM,SeasonCoefficientORM
from test_v13_tracker import work  # noqa:F401
from test_hr_tracker_edit import hr_roles  # noqa:F401
from test_block_lifecycle import group  # noqa:F401
from test_block_hr_access import curator  # noqa:F401
from test_event_head_descendant_access import hierarchy  # noqa:F401
from test_event_workspace import setup_event  # noqa:F401
from models import Block
from registration import now


def close_task(task):
    with db._session() as session:
        meta=session.query(TaskTrackerORM).filter_by(task_id=task['task_id']).one()
        meta.status='closed';meta.closed_at=now();session.commit()
        return meta.closed_at


def batch(client,task,actor):
    response=client.get('/api/tasks/'+task['task_id']+'/accounting-batch',headers=actor.headers)
    assert response.status_code==200,response.text
    return response.json()


def payload(value):
    return dict(expected_public_revision=value['public_revision'],expected_revision=value['revision'],criteria=dict(value['criteria']),
        assignments=[dict(assignment_id=row['assignment_id'],expected_revision=row['revision'],hours=2,evaluation=1,excluded=False) for row in value['assignments']])


@pytest.mark.parametrize("role", ["master", "deputy"])
def test_block_completion_correction_is_private_audited_and_sticky(client, work, superuser, role):
    from database import TaskActivityORM, TaskORM, SeasonORM, kkr_day
    actor = work["master"]
    if role == "deputy":
        master = client.get("/api/blocks/" + work["block"]["block_id"], headers=actor.headers).json()["master"]
        deputy = work["outside"]
        admit_to_block(work["block"]["block_id"], deputy.user_id)
        assert client.put(f"/api/role-assignments/{master['role_assignment_id']}/deputies",
                          headers=actor.headers, json={"expected_revision": master["revision"],
                                                       "user_ids": [deputy.user_id]}).status_code == 200
        actor = deputy
    task = work["task"]
    tid = task["task_id"]
    path = f"/api/tasks/{tid}/accounting-batch"
    # Work in November was first entered in December. The recorded start is authoritative.
    deadline = "2026-11-14T23:59:00+03:00"
    recorded = "2026-12-09T21:15:00Z"
    with db._session() as session:
        t = session.get(TaskORM, tid)
        t.created_at = t.assigned_at = "2026-12-03T08:00:00Z"
        t.deadline_at = deadline
        season = session.get(SeasonORM, t.season_id)
        season.starts_at, season.ends_at = "2026-09-01T00:00:00Z", "2026-12-31T00:00:00Z"
        meta = session.query(TaskTrackerORM).filter_by(task_id=tid).one()
        meta.starts_at = "2026-11-09T11:00:00+03:00"
        meta.status, meta.closed_at = "closed", "2026-12-12T10:00:00Z"
        session.add(TaskActivityORM(task_id=tid, event_id="last-done", kind="status_changed",
                                    created_at=recorded, to_status="completed", description="Выполнена"))
        session.commit()
    initial = batch(client, task, actor)
    assert "edit_assessment_completion" in initial["capabilities"]
    assert "edit_assessment_dates" not in initial["capabilities"]
    data = payload(initial)
    data["assignments"][0].update(hours=1, evaluation=1.5)
    def preview(command):
        response = client.post(path + "/preview", headers=actor.headers, json=command)
        assert response.status_code == 200, response.text
        return response.json()["assignments"][0]
    assert preview(data)["late_zero_days"] == 26
    for fields in ({"evaluation": 0}, {"hours": 0}, {"excluded": True}):
        assert preview(dict(data, assignments=[data["assignments"][0] | fields]))["late_zero_days"] is None
    initial = client.put(path, headers=actor.headers, json=data).json()
    row = initial["assignments"][0]
    assert row["score"] == 0 and row["late_zero_days"] == 26
    change = payload(initial)
    correction = change["assignments"][0]
    correction.update(hours=1, evaluation=1.5, effective_completed_at="2026-11-13T21:00:00Z")
    expected = preview(change)
    assert expected["score"] > 0 and expected["late_zero_days"] is None
    assert client.put(path, headers=actor.headers, json=change).status_code == 422
    change["reason"] = "Сдано в срок, отметили позже"
    for bad in ("2026-11-08T20:59:59Z", "2026-12-12T21:00:00Z"):
        invalid = dict(change, assignments=[dict(correction, effective_completed_at=bad)])
        assert client.put(path, headers=actor.headers, json=invalid).status_code == 422
    assert client.put(path, headers=work["member"].headers, json=change).status_code == 403
    assert batch(client, task, actor) == initial
    saved = client.put(path, headers=actor.headers, json=change).json()
    assert saved["assignments"][0]["score"] == pytest.approx(expected["score"])
    assert saved["completion_at"] == recorded and saved["deadline_at"] == deadline
    assert client.put(path, headers=actor.headers, json=change).status_code == 409
    query = {"target_kind": "assignment", "target_id": row["assignment_id"]}
    history = client.get("/api/history", params=query, headers=superuser.headers).json()
    entry = next(item for item in history["items"] if item["reason"] == change["reason"])
    field = next(item for item in entry["changes"] if item["field"] == "effective_completed_at")
    assert kkr_day(field["before"]) == kkr_day(recorded) and kkr_day(field["after"]) == kkr_day(deadline)
    assert client.get("/api/history", params=query, headers=work["member"].headers).status_code == 403
    update = payload(saved)
    rescore = preview(update)
    again = client.put(path, headers=actor.headers, json=update).json()["assignments"][0]
    assert again["score"] == pytest.approx(rescore["score"]) and again["score"] > 0
    assert again["effective_completed_at"] == saved["assignments"][0]["effective_completed_at"]
    with db._session() as session:
        session.get(SeasonORM, task["season_id"]).state = "closed"
        session.commit()
    assert "edit_assessment_completion" not in batch(client, task, actor)["capabilities"]
    assert client.put(path, headers=actor.headers, json=change).status_code == 403


@pytest.mark.parametrize("kind", ["block", "subevent"])
@pytest.mark.parametrize("state", ["open", "summarizing"])
def test_scoped_hr_corrects_task_until_season_closes(client, superuser, request, kind, state):
    from database import SeasonORM, kkr_day

    if kind == "block":
        w = request.getfixturevalue("work")
        actor = request.getfixturevalue("curator")["actor"]
        summary = f"/api/blocks/{w['block']['block_id']}/kkr?season_id={w['season']['season_id']}"
    else:
        w = request.getfixturevalue("setup_event")
        actor = w["curator"]
        child = w["child"]
        resource = f"/api/subevents/{child['subevent_id']}"
        assert client.put(resource + "/hr", headers=superuser.headers, json={
            "expected_revision": child["revision"], "user_id": actor.user_id}).status_code == 200
        summary = resource + "/kkr"
        assert client.get(f"/api/events/{w['event']['event_id']}/kkr", headers=actor.headers).status_code == 403

    task = w["task"]
    closed = close_task(task)
    path = f"/api/tasks/{task['task_id']}/accounting-batch"
    with db._session() as session:
        session.get(SeasonORM, task["season_id"]).state = state
        session.commit()
    view = batch(client, task, actor)
    assert {"edit_assessment_inputs", "edit_assessment_dates", "edit_assessment_completion"} <= set(view["capabilities"])
    command = payload(view)
    command["assignments"][0]["effective_completed_at"] = closed
    command["dates"] = {"starts_at": closed, "deadline_at": closed}
    assert client.put(path, headers=actor.headers, json=command).status_code == 422
    command["reason"] = "Уточнены даты работы"
    preview = client.post(path + "/preview", headers=actor.headers, json=command)
    assert preview.status_code == 200, preview.text
    result = client.put(path, headers=actor.headers, json=command)
    assert result.status_code == 200, result.text
    saved = result.json()
    assert kkr_day(saved["assignments"][0]["effective_completed_at"]) == kkr_day(closed)
    row, = client.get(summary, headers=actor.headers).json()["tasks"]
    assert row["can_edit"] and row["task_id"] == task["task_id"]
    assert row["assignments"][0]["hours"] == 2

    update = payload(saved)
    update["assignments"][0].update(hours=4, effective_completed_at=closed)
    update["reason"] = "Исправление часов и даты"
    if state == "open":
        resource = summary.split("/kkr")[0]
        card = client.get(resource, headers=superuser.headers).json()
        revoked = client.put(resource + "/hr", headers=superuser.headers, json={
            "expected_revision": card["revision"], "user_id": None})
        assert revoked.status_code == 200, revoked.text
        assert client.get(summary, headers=actor.headers).status_code == 403
    else:
        with db._session() as session:
            session.get(SeasonORM, task["season_id"]).state = "closed"
            session.commit()
        assert not batch(client, task, actor)["capabilities"]
    assert client.put(path, headers=actor.headers, json=update).status_code in (403, 404)
    assert batch(client, task, superuser)["assignments"][0]["hours"] == 2


def test_cancelled_task_excludes_accounting_and_no_longer_blocks_season(client, work, superuser):
    task = work["task"]
    path = f"/api/tasks/{task['task_id']}"
    close_task(task)
    value = batch(client, task, superuser)
    assert client.put(path + "/accounting-batch", json=payload(value), headers=superuser.headers).status_code == 200
    result = client.post(path + "/status", headers=work["master"].headers,
                         json={"status": "cancelled", "expected_revision": value["public_revision"]})
    assert result.status_code == 200, result.text
    assert result.json()["status"] == "cancelled"
    assert "view_assessment_inputs" not in result.json()["capabilities"]
    assert client.get(path + "/accounting-batch", headers=superuser.headers).status_code == 409
    assignment_id = task["assignments"][0]["assignment_id"]
    assert client.get(f"/api/assignments/{assignment_id}/assessment-inputs", headers=superuser.headers).status_code == 409
    from database import AssignmentORM, SeasonORM
    from season_readiness import blockers
    with db._session() as session:
        assert session.query(ContributionORM).filter_by(assignment_id=assignment_id).count() == 0
        row = session.get(AssignmentORM, assignment_id)
        assert row.evaluation == 1
        row.status = "assigned"
        assert not blockers(session, session.get(SeasonORM, task["season_id"]))


@pytest.mark.parametrize("calendar_applied", [False, True])
def test_calendar_migration_updates_only_live_accounting_and_is_idempotent(client, work, superuser, calendar_applied):
    from database import AssignmentORM, SeasonORM, TaskActivityORM
    from domain_models import MigrationORM
    from task_completion import migrate_calendar_accounting

    task = work["task"]
    closed = close_task(task)
    completed = task["created_at"]
    with db._session() as session:
        session.add(TaskActivityORM(task_id=task["task_id"], event_id="legacy-done",
                                    kind="status_changed", to_status="submitted",
                                    created_at=completed, description="Сдана"))
        session.commit()
    value = batch(client, task, superuser)
    path = f"/api/tasks/{task['task_id']}/accounting-batch"
    assert client.put(path, headers=superuser.headers, json=payload(value)).status_code == 200
    aid = value["assignments"][0]["assignment_id"]

    def state():
        with db._session() as session:
            row = session.get(AssignmentORM, aid)
            credit = session.query(ContributionORM).filter_by(assignment_id=aid).one()
            return row.effective_completed_at, row.inputs_revision, credit.score

    def imitate_legacy(state):
        with db._session() as session:
            session.get(SeasonORM, task["season_id"]).state = state
            session.get(AssignmentORM, aid).effective_completed_at = task["deadline_at"] if calendar_applied else closed
            session.get(AssignmentORM, aid).completion_overridden = None
            session.query(ContributionORM).filter_by(assignment_id=aid).one().score = 123
            session.query(MigrationORM).filter_by(version="kkr-calendar-days-v1").delete()
            if calendar_applied:
                session.add(MigrationORM(version="kkr-calendar-days-v1", completed_at=now(), report_json="{}"))
            session.query(MigrationORM).filter_by(version="kkr-last-completed-v2").delete()
            session.commit()

    imitate_legacy("closed")
    frozen = state()
    migrate_calendar_accounting()
    assert state() == frozen
    imitate_legacy("open")
    migrate_calendar_accounting()
    migrated = state()
    assert migrated[0] == completed and migrated[2] != 123
    migrate_calendar_accounting()
    assert state() == migrated


def test_atomic_batch_observed_closure_and_zeros(client,work,superuser):
    task=work['task'];close_task(task);value=batch(client,task,superuser);data=payload(value)
    data['assignments'][0].update(hours=0,evaluation=0)
    response=client.put('/api/tasks/'+task['task_id']+'/accounting-batch',headers=superuser.headers,json=data)
    assert response.status_code==200,response.text
    row=response.json()['assignments'][0]
    assert row['hours']==0 and row['evaluation']==0 and row['effective_completed_at']==value['closed_at']==value['completion_at']
    assert response.json()['public_revision']==value['public_revision']
    assert client.put('/api/tasks/'+task['task_id']+'/accounting-batch',headers=superuser.headers,json=data).status_code==409


def test_batch_validates_all_before_write(client,work,superuser):
    task=work['task'];close_task(task);value=batch(client,task,superuser);data=payload(value)
    data['criteria']['creative']=True;data['assignments'][0]['hours']=-1
    response=client.put('/api/tasks/'+task['task_id']+'/accounting-batch',headers=superuser.headers,json=data)
    assert response.status_code in (400,422),response.text
    assert batch(client,task,superuser)==value
    assert client.get('/api/tasks/'+task['task_id']+'/accounting-batch',headers=work['member'].headers).status_code==403


def test_batch_preview_uses_credited_points_without_writing(client, work, superuser):
    from sqlalchemy import event
    from database import engine

    task = work['task']
    account_path = f"/api/tasks/{task['task_id']}"
    adder = work['master']
    added = client.post(account_path + f'/assignees/{adder.user_id}/add', headers=adder.headers,
                        json={'expected_revision': task['revision']})
    assert added.status_code == 200, added.text
    close_task(task)
    before = batch(client, task, superuser)
    command = payload(before)
    command['criteria']['creative'] = True
    row_id = next(row['assignment_id'] for row in before['assignments'] if row['assignee']['user_id'] == work['member'].user_id)
    draft = next(row for row in command['assignments'] if row['assignment_id'] == row_id)
    other, = [row for row in command['assignments'] if row['assignment_id'] != row_id]
    assert all(row['score'] is None for row in before['assignments'])
    path = account_path + '/accounting-batch'
    headers = superuser.headers
    weights = f"/api/seasons/{task['season_id']}/coefficients"
    source = next(item for item in client.get(weights, headers=headers).json()['items']
                  if item['source_kind'] == 'block' and item['title'] == 'IT')
    change = {'source_kind': 'block', 'source_id': source['source_id'], 'value': 2.5,
              'expected_revision': source['revision']}
    assert client.put(weights, headers=headers, json=change).status_code == 200

    assert client.post(path + '/preview', headers=work['member'].headers, json=command).status_code == 403
    assert client.post(path + '/preview', headers=work['outside'].headers, json=command).status_code == 404
    stale = {**command, 'assignments': [{**draft, 'expected_revision': draft['expected_revision'] + 1}, other]}
    assert client.post(path + '/preview', headers=headers, json=stale).status_code == 409

    statements = []

    def trace(_connection, _cursor, statement, _params, _context, _many):
        statements.append(statement.strip().upper())

    def score_for(row):
        response = client.post(path + '/preview', headers=headers, json={**command, 'assignments': [row, other]})
        assert response.status_code == 200, response.text
        scores = {value['assignment_id']: value['score'] for value in response.json()['assignments']}
        assert scores[other['assignment_id']] > 0
        return scores[row_id]

    event.listen(engine, 'before_cursor_execute', trace)
    try:
        previewed = score_for(draft)
        assert previewed > 0
        assert score_for({**draft, 'evaluation': 0}) == 0
        assert score_for({**draft, 'evaluation': -1}) == pytest.approx(-previewed)
        assert score_for({**draft, 'hours': None}) is None
        assert score_for({**draft, 'hours': -1}) is None
        assert score_for({**draft, 'effective_completed_at': 'invalid date'}) is None
        assert score_for({**draft, 'excluded': True}) is None
    finally:
        event.remove(engine, 'before_cursor_execute', trace)
    assert not any(statement.startswith(('BEGIN IMMEDIATE', 'INSERT ', 'UPDATE ', 'DELETE ')) for statement in statements)
    assert batch(client, task, superuser) == before

    published = client.put(path, headers=headers, json=command)
    assert published.status_code == 200, published.text
    published_row = next(row for row in published.json()['assignments'] if row['assignment_id'] == row_id)
    assert published_row['score'] == pytest.approx(previewed)
    with db._session() as session:
        raw = session.query(ContributionORM).filter_by(assignment_id=row_id).one().score
    assert previewed == pytest.approx(raw * 2.5)
    summary = db.get_season_summary(task['season_id'], superuser.user_id)
    credited = next(row.total_score for row in summary.rows if row.user.user_id == work['member'].user_id)
    assert credited == pytest.approx(previewed)


def test_batch_comments_remain_private_and_versioned(client, work, superuser):
    from database import AssignmentORM

    task = work['task']
    close_task(task)
    path = f"/api/tasks/{task['task_id']}/accounting-batch"
    before = batch(client, task, superuser)
    row_id = before['assignments'][0]['assignment_id']
    assert before['assignments'][0]['comment'] is None
    with db._session() as session:
        session.get(AssignmentORM, row_id).review_note = 'Прежнее замечание к задаче'
        session.commit()

    def save(command):
        result = client.put(path, headers=superuser.headers, json=command)
        assert result.status_code == 200, result.text
        return result.json()

    command = payload(before)
    command['assignments'][0]['excluded'] = True
    saved = save(command)
    assert saved['assignments'][0]['score'] is None

    comment = 'Команда проверила исправления.\nВыполнены все пункты.'
    update = payload(saved)
    update['assignments'][0].update(excluded=True, comment=comment)
    commented = save(update)
    assert commented['assignments'][0]['comment'] == comment
    assert commented['assignments'][0]['revision'] == saved['assignments'][0]['revision'] + 1
    assert commented['public_revision'] == saved['public_revision']
    assert client.put(path, headers=superuser.headers, json=update).status_code == 409
    with db._session() as session:
        assert session.get(AssignmentORM, row_id).review_note == 'Прежнее замечание к задаче'

    public = client.get(f"/api/tasks/{task['task_id']}", headers=work['member'].headers)
    assert public.status_code == 200 and 'accounting_comment' not in public.text and comment not in public.text
    query = {'target_kind': 'assignment', 'target_id': row_id}
    assert client.get('/api/history', params=query, headers=work['member'].headers).status_code == 403
    history = client.get('/api/history', params=query, headers=superuser.headers)
    assert history.status_code == 200, history.text
    assert any(change['field'] == 'accounting_comment' and change['after'] == comment
               for entry in history.json()['items'] for change in entry['changes'])

    old_client = payload(commented)
    old_client['assignments'][0]['excluded'] = True
    retained = save(old_client)
    assert retained['assignments'][0]['comment'] == comment
    old_client['assignments'][0].update(expected_revision=retained['assignments'][0]['revision'], comment=' \n ')
    assert save(old_client)['assignments'][0]['comment'] is None


def test_batch_comment_migration_is_additive_and_idempotent(tmp_path, monkeypatch):
    from sqlalchemy import create_engine, text
    import database

    old_engine = create_engine(f"sqlite:///{tmp_path / 'old.sqlite3'}")
    monkeypatch.setattr(database, 'engine', old_engine)
    with old_engine.begin() as conn:
        conn.execute(text('CREATE TABLE assignments (assignment_id TEXT PRIMARY KEY, review_note TEXT, inputs_revision INTEGER NOT NULL DEFAULT 1)'))
        conn.execute(text("INSERT INTO assignments VALUES ('assignment-old', 'Прежнее замечание', 7)"))
    database._ensure_sqlite_assignment_columns()
    database._ensure_sqlite_assignment_columns()
    with old_engine.begin() as conn:
        assert conn.execute(text('SELECT assignment_id, review_note, inputs_revision, accounting_comment, completion_overridden FROM assignments')).one() == ('assignment-old', 'Прежнее замечание', 7, None, None)
    old_engine.dispose()


def test_coefficients_scale_raw_once_and_zero(client,work,superuser):
    task=work['task'];close_task(task);value=batch(client,task,superuser)
    assert client.put('/api/tasks/'+task['task_id']+'/accounting-batch',headers=superuser.headers,json=payload(value)).status_code==200
    sid=task['season_id'];before=db.get_season_summary(sid,superuser.user_id)
    old=next(row for row in before.rows if row.user.user_id==work['member'].user_id).total_score
    with db._session() as session:raw=sum(c.score or 0 for c in session.query(ContributionORM).filter_by(season_id=sid))
    path='/api/seasons/'+sid+'/coefficients'
    source=next(row for row in client.get(path,headers=superuser.headers).json()['items'] if row['source_kind']=='block' and row['title']=='IT')
    for factor,expected in [(2,old*2),(0,0)]:
        response=client.put(path,headers=superuser.headers,json=dict(source_kind='block',source_id=source['source_id'],value=factor,expected_revision=source['revision']))
        assert response.status_code==200,response.text
        source=response.json();summary=db.get_season_summary(sid,superuser.user_id)
        assert next(row for row in summary.rows if row.user.user_id==work['member'].user_id).total_score==pytest.approx(expected)
    with db._session() as session:assert sum(c.score or 0 for c in session.query(ContributionORM).filter_by(season_id=sid))==raw


def test_control_projection_follows_current_leaders_without_synthetic_tasks(client, work, make_user, make_hr):
    hr, _=make_hr(block_name='Reminder HR')
    task=work['task']
    path=f"/api/seasons/{task['season_id']}/kkr-control"
    def mine(actor):
        return client.get(path+'?personal=true',headers=actor.headers).json()['items']
    assert not mine(work['member'])
    assert mine(work['master'])[0]['open_tasks'][0]['task_id']==task['task_id']
    other=make_user()
    db.set_block_leader(work['block']['name'],other.user_id)
    assert not mine(work['master'])
    close_task(task)
    assert mine(other)[0]['missing_count']==1
    assert mine(other)[0]['missing_tasks'][0]['missing_assignees']==[]
    assert 'task_id' not in client.get(path,headers=hr.headers).json()['items'][0]
    with db._session() as session:
        assert session.query(KkrControlEpicORM).count()==0


def test_shared_summon_cooldown_without_mentions(client,work,hr_roles,monkeypatch):
    from database import NotificationORM
    import kkr_control
    path=f"/api/seasons/{work['task']['season_id']}/kkr-control"
    result=client.post(path+'/remind',headers=hr_roles['master'].headers)
    assert result.status_code==200,result.text
    assert result.json()['recipient_count']==1
    retry=client.post(path+'/remind',headers=hr_roles['deputy'].headers)
    assert retry.status_code==409 and retry.json()['detail']['code']=='kkr_reminder_cooldown'
    timing=client.get(path+'?timing_only=true',headers=hr_roles['deputy'].headers).json()
    assert timing['next_allowed_at']==result.json()['next_allowed_at']
    with db._session() as session:
        assert not session.query(NotificationORM).filter_by(kind='task_mention').count()
        assert session.query(NotificationORM).filter_by(kind='task_kkr_summon').one().user_id==work['master'].user_id
    monkeypatch.setattr(kkr_control,'now',lambda:kkr_control.dt(timing['next_allowed_at']))
    assert client.post(path+'/remind',headers=hr_roles['deputy'].headers).status_code==200


def test_reminder_counts_open_and_closed_work_separately(client, work, make_hr):
    from test_tracker_stage2 import second
    from test_v13_tracker import close_by_author
    from database import NotificationORM
    import json
    hr, _ = make_hr(block_name='Reminder HR')
    path = f"/api/seasons/{work['task']['season_id']}/kkr-control"
    for status in ('in_progress','completed'):
        task=second(client,work)
        result=client.post(f"/api/tasks/{task['task_id']}/status",headers=work['master'].headers,
                           json=dict(status=status,expected_revision=task['revision']))
        assert result.status_code==200,result.text
    close_by_author(client,work['task']['task_id'],work['master'])
    result=client.post(path+'/remind',headers=hr.headers)
    assert result.status_code==200,result.text
    with db._session() as session:
        row=session.query(NotificationORM).filter_by(kind='task_kkr_summon').one()
        team,=json.loads(row.payload_json)['teams']
        assert team['open']==2 and team['missing']==1


def test_control_counts_epic_once_for_its_own_assignments_and_child_separately(client, work, make_hr):
    import json
    from database import NotificationORM
    from test_tracker_stage2 import link, second
    from test_v13_tracker import close_by_author

    hr, _ = make_hr(block_name='Reminder HR')
    author, child = work['master'], work['task']
    epic = second(client, work, task_type='epic', title='Рабочий эпик',
                  assignees=[dict(user_id=u.user_id, hours=2) for u in (author, work['member'])])
    assert link(client, child, author, epic, 'epic').status_code == 200
    path = f"/api/seasons/{child['season_id']}/kkr-control"

    def control():
        items = client.get(path, headers=hr.headers).json()['items']
        return next(row for row in items if row['source_id'] == work['block']['block_id'])

    assert sorted((t['task_type'], t['task_id']) for t in control()['open_tasks']) == [
        ('epic', epic['task_id']), ('task', child['task_id'])]
    close_by_author(client, child['task_id'], author)
    close_by_author(client, epic['task_id'], author)
    assert control()['missing_count'] == 2
    filled = client.put(f"/api/tasks/{child['task_id']}/accounting-batch", headers=author.headers,
                        json=payload(batch(client, child, author)))
    assert filled.status_code == 200, filled.text
    remaining = control()
    assert remaining['open_tasks'] == [] and remaining['missing_count'] == 1
    missing, = remaining['missing_tasks']
    assert missing['task_type'] == 'epic' and missing['task_id'] == epic['task_id']
    assert {u['user_id'] for u in missing['missing_assignees']} == {author.user_id, work['member'].user_id}
    personal, = client.get(path + '?personal=true', headers=author.headers).json()['items']
    assert personal['missing_tasks'] == [dict(missing, missing_assignees=[])]
    assert client.post(path + '/remind', headers=hr.headers).json()['recipient_count'] == 1
    with db._session() as session:
        row = session.query(NotificationORM).filter_by(kind='task_kkr_summon').one()
        team, = json.loads(row.payload_json)['teams']
        assert row.user_id == author.user_id and team['open'] == 0 and team['missing'] == 1
    command = payload(batch(client, epic, author))
    command['assignments'][0].update(hours=None, evaluation=None, excluded=True)
    response = client.put(f"/api/tasks/{epic['task_id']}/accounting-batch", headers=author.headers, json=command)
    assert response.status_code == 200, response.text
    assert control()['missing_tasks'] == []
    assert client.get(path + '?personal=true', headers=author.headers).json()['items'] == []


def test_private_working_epic_only_reaches_leaders_with_access(client, work, make_hr):
    import json
    from database import NotificationORM
    from test_task_guest_assignment import set_deputies
    from test_tracker_queues import make_queue
    from test_tracker_stage2 import second
    from test_v13_season_integrity import accept

    hr, _ = make_hr(block_name='Reminder HR')
    author, deputy = work['master'], work['member']
    accept(client, work)
    set_deputies(author, [deputy])
    private = make_queue(client, work, private=True)
    epic = second(client, work, task_type='epic', queue_id=private['queue_id'],
                  assignees=[dict(user_id=author.user_id, hours=2)])
    path = f"/api/seasons/{epic['season_id']}/kkr-control"
    assert client.get(path + '?personal=true', headers=deputy.headers).json()['items'] == []
    assert client.post(path + '/remind', headers=deputy.headers).status_code == 403
    assert client.post(path + '/remind', headers=hr.headers).json()['recipient_count'] == 1
    with db._session() as session:
        row = session.query(NotificationORM).filter_by(kind='task_kkr_summon').one()
        team, = json.loads(row.payload_json)['teams']
        assert row.user_id == author.user_id and team['open'] == 1 and team['missing'] == 0


def test_reminder_skips_non_work_cancelled_seasonless_and_filled_tasks(client, work, make_hr):
    from database import AssignmentORM
    from test_tracker_control_guards import legacy_control
    from test_tracker_stage2 import second
    from test_v13_tracker import close_by_author

    hr, _ = make_hr(block_name='Reminder HR')
    author, task = work['master'], work['task']
    second(client, work, task_type='backlog', assignees=[], deadline_at=None)
    second(client, work, task_type='epic', assignees=[])
    legacy_id, _ = legacy_control(work)
    excluded = second(client, work, task_type='epic')
    with db._session() as session:
        session.add(AssignmentORM(assignment_id='old-assignment', task_id=legacy_id,
                                  assignee_user_id=author.user_id, created_at=now()))
        session.query(AssignmentORM).filter_by(task_id=excluded['task_id']).one().status = 'cancelled'
        session.commit()
    second(client, work, season_id=None)
    for kind in ('task', 'epic'):
        cancelled = second(client, work, task_type=kind)
        response = client.post(f"/api/tasks/{cancelled['task_id']}/status", headers=author.headers,
                               json=dict(status='cancelled', expected_revision=cancelled['revision']))
        assert response.status_code == 200, response.text
    close_by_author(client, task['task_id'], author)
    response = client.put(f"/api/tasks/{task['task_id']}/accounting-batch", headers=author.headers,
                          json=payload(batch(client, task, author)))
    assert response.status_code == 200, response.text
    path = f"/api/seasons/{task['season_id']}/kkr-control"
    groups = client.get(path, headers=hr.headers).json()['items']
    assert all(not row['open_tasks'] and not row['missing_tasks'] for row in groups)
    response = client.post(path + '/remind', headers=hr.headers)
    assert response.status_code == 200, response.text
    assert response.json()['recipient_count'] == 0


def test_reminder_keeps_sibling_subevents_and_recipients_separate(client, hierarchy, make_hr):
    from test_event_head_descendant_access import payload as subevent_task, require
    from test_v13_tracker import close_by_author

    hr, _ = make_hr(block_name='Reminder HR')
    head = hierarchy['head']
    first, second = hierarchy['subs']
    require(client.post('/api/tasks', headers=head.headers,
                        json=subevent_task(hierarchy, first, hierarchy['organizer_a'])))
    to_close = require(client.post('/api/tasks', headers=head.headers,
                                   json=subevent_task(hierarchy, second, hierarchy['organizer_b'])))
    close_by_author(client, to_close['task_id'], head)

    path = f"/api/seasons/{hierarchy['season']['season_id']}/kkr-control"
    assert require(client.post(path + '/remind', headers=hr.headers))['recipient_count'] == 2
    items = require(client.get(path, headers=hr.headers))['items']
    for sub, leader, unclosed, missing in [(first, 'responsible_a', 1, 0), (second, 'responsible_b', 0, 1)]:
        control = next(row for row in items if row['source_id'] == sub['subevent_id'])
        person=hierarchy[leader]
        personal=require(client.get(path+'?personal=true',headers=person.headers))['items']
        only,=personal
        assert only['source_id']==control['source_id']
        assert len(only['open_tasks'])==unclosed and only['missing_count']==missing


def test_immediate_mark_does_not_reconcile_controls(client,work,superuser,monkeypatch):
    from sqlalchemy import event
    from database import engine
    sid=work['task']['season_id'];summary=db.get_season_summary(sid,superuser.user_id)
    statements=[]
    def trace(_c,_cur,statement,_params,_context,_many):statements.append(statement.lower())
    event.listen(engine,'before_cursor_execute',trace)
    try:
        response=client.put('/api/seasons/'+sid+'/summary/decisions/'+str(work['member'].user_id),headers=superuser.headers,
            json=dict(expected_version=summary.version,decisions=['nice']))
        assert response.status_code==200,response.text
        assert not any('kkr_control_epics' in sql and sql.lstrip().split()[0] in {'insert','update','delete'} for sql in statements)
    finally:event.remove(engine,'before_cursor_execute',trace)


def test_coefficients_and_raw_master_bonus_freeze_without_double_weight(client,work,superuser):
    from database import SeasonORM
    sid=work['task']['season_id'];close_task(work['task']);value=batch(client,work['task'],superuser)
    assert client.put('/api/tasks/'+work['task']['task_id']+'/accounting-batch',headers=superuser.headers,json=payload(value)).status_code==200
    source=next(row for row in client.get('/api/seasons/'+sid+'/coefficients',headers=superuser.headers).json()['items'] if row['source_kind']=='block')
    response=client.put('/api/seasons/'+sid+'/coefficients',headers=superuser.headers,json=dict(source_kind='block',source_id=source['source_id'],value=2,expected_revision=source['revision']))
    assert response.status_code==200,response.text
    before=db.get_season_summary(sid,superuser.user_id)
    scores={row.user.user_id:row.total_score for row in before.rows}
    assert scores[work['master'].user_id]==pytest.approx(scores[work['member'].user_id])
    with db._session() as session:rev=session.get(SeasonORM,sid).revision
    begin=client.post('/api/seasons/'+sid+'/begin-summary',headers=superuser.headers,json=dict(expected_revision=rev))
    assert begin.status_code==200,begin.text
    closed=client.post('/api/seasons/'+sid+'/close',headers=superuser.headers,json=dict(expected_revision=begin.json()['revision']))
    assert closed.status_code==200,closed.text
    after=db.get_season_summary(sid,superuser.user_id)
    assert {row.user.user_id:row.total_score for row in after.rows}==scores
    with db._session() as session:
        raw_bonus=session.query(ContributionORM).filter_by(season_id=sid,source_kind='master_bonus').one().score
        assert scores[work['master'].user_id]==pytest.approx(raw_bonus*2)
        # A current live edit cannot rewrite already approved numbers on reads.
        session.query(SeasonCoefficientORM).filter_by(season_id=sid,source_kind='block').one().value=7;session.commit()
    assert {row.user.user_id:row.total_score for row in db.get_season_summary(sid,superuser.user_id).rows}==scores
    stats=client.get('/api/seasons/'+sid+'/statistics',headers=superuser.headers)
    assert stats.status_code==200,stats.text
    assert next(row for row in stats.json()['items'] if row['source_kind']=='block')['value']==2


def test_no_current_hr_or_chair_does_not_invent_control_owner(client,work,superuser):
    from database import LeadershipORM
    with db._session() as session:
        session.get(LeadershipORM,1).chair_user_id=None;session.commit()
    db.create_block(Block(name='No available owner',master=''))
    from domain_seed import meta_for
    with db._session() as session:
        meta=meta_for(session,'No available owner');session.commit()
    with db._session() as session:
        meta=session.query(__import__('domain_models').BlockMetaORM).filter_by(legacy_name='No available owner').one()
        assert session.query(KkrControlEpicORM).filter_by(season_id=work['task']['season_id'],source_kind='block',source_id=meta.block_id).first() is None


def test_explicit_exclusion_allows_unknown_hours_and_grade(client,work,superuser):
    task=work['task'];close_task(task);value=batch(client,task,superuser);data=payload(value)
    data['assignments'][0].update(hours=None,evaluation=None,excluded=True)
    result=client.put('/api/tasks/'+task['task_id']+'/accounting-batch',headers=superuser.headers,json=data)
    assert result.status_code==200,result.text
    row=result.json()['assignments'][0]
    assert row['excluded'] and row['hours'] is None and row['evaluation'] is None
    with db._session() as session:
        assert not session.query(ContributionORM).filter_by(assignment_id=row['assignment_id']).first()


def test_block_coefficient_identity_map_is_one_query_per_transaction(work):
    from sqlalchemy import event
    from database import engine
    from season_coefficients import coefficient_key
    sid=work['task']['season_id'];counts=[]
    for _ in range(3):
        sql=[]
        def trace(_c,_cur,statement,_params,_context,_many):
            if 'block_metadata' in statement.lower():sql.append(statement)
        event.listen(engine,'before_cursor_execute',trace)
        try:
          with db.atomic(write=False):
            with db._session() as session:
                for _index in range(100):
                    assert coefficient_key(session,sid,'block_task','IT')==('block',work['block']['block_id'])
                    assert coefficient_key(session,sid,'master_bonus',work['block']['block_id'])==('block',work['block']['block_id'])
        finally:event.remove(engine,'before_cursor_execute',trace)
        counts.append(len(sql))
    assert counts==[1,1,1]


def test_summary_coefficient_sql_regression_has_constant_mapping_queries(work,superuser,monkeypatch):
    """Matched synthetic 120-credit summary; measure 3 fresh UOWs per implementation."""
    from sqlalchemy import event
    from database import engine
    from domain_models import BlockMetaORM
    import season_coefficients as coefficients
    sid=work['task']['season_id'];person=work['member'].user_id
    with db._session() as session:
        for index in range(120):
            session.add(ContributionORM(contribution_id='profile-credit-'+str(index),season_id=sid,
                participant_id='participant-'+str(person),user_id=person,source_kind='block_task',source_id='IT',
                source_title='IT',score=1,created_at=now()))
        session.commit()
    current=coefficients.coefficient_key
    def prior(session,season_id,source_kind,source_id):
        if source_kind in coefficients.BLOCK_SOURCES or source_kind=='block':
            meta=session.get(BlockMetaORM,source_id) or session.query(BlockMetaORM).filter_by(legacy_name=source_id).first()
            return 'block',meta.block_id if meta else source_id
        return current(session,season_id,source_kind,source_id)
    measured={};outputs=[]
    for label,function in [('prior_lookup',prior),('batched_lookup',current)]:
        monkeypatch.setattr(coefficients,'coefficient_key',function);counts=[]
        for _ in range(3):
            statements=[]
            def trace(_c,_cur,statement,_params,_context,_many):
                if statement.lstrip().lower().startswith('select'):statements.append(statement)
            event.listen(engine,'before_cursor_execute',trace)
            try:
              with db.atomic(write=False):result=db.get_season_summary(sid,superuser.user_id)
            finally:event.remove(engine,'before_cursor_execute',trace)
            counts.append(len(statements));outputs.append([(row.participant_id,row.total_score,row.rank) for row in result.rows])
        measured[label]=counts
    assert all(output==outputs[0] for output in outputs)
    assert min(measured['prior_lookup'])>max(measured['batched_lookup'])+100
    print('Matched 120-credit summary SELECT counts, N=3 fresh UOWs each:',measured)


def test_legacy_reserved_queue_collision_refuses_without_hijacking(client,superuser,make_user):
    from datetime import datetime,timedelta,timezone
    from database import SeasonORM,TaskQueueORM,TaskORM
    other=make_user();stamp=datetime.now(timezone.utc)
    with db._session() as session:
        # A synthetic pre-migration snapshot, before managed controls existed.
        session.info['kkr_control_reconciling']=True
        session.add(SeasonORM(season_id='legacy-collision-season',title='Legacy collision',type='autumn_winter',
            sequence_number=1,state='open',starts_at=(stamp-timedelta(days=1)).isoformat(),ends_at=(stamp+timedelta(days=10)).isoformat(),revision=1))
        session.add(__import__('database').TaskQueueORM(queue_id='legacy-collision-queue',name='Existing user queue',key='KKR',
            scope_kind='queue',scope_id='legacy-collision-queue',owner_user_id=other.user_id,is_private=False,is_default=False,next_task_number=1,revision=3,created_at=now()))
        session.commit()
    controls=client.get('/api/seasons/legacy-collision-season/kkr-control',headers=superuser.headers)
    assert controls.status_code==200
    with db._session() as session:
        queue=session.get(TaskQueueORM,'legacy-collision-queue')
        assert queue.name=='Existing user queue' and queue.owner_user_id==other.user_id and not queue.is_private and queue.revision==3
        assert not session.query(KkrControlEpicORM).count() and not session.query(TaskORM).count()


def test_existing_read_repair_never_bootstraps_control_on_get(client,work,superuser,make_user):
    from domain_models import BlockMetaORM
    db.create_block(Block(name='Read repair legacy block',master=''))
    with db._session() as session:
        # Since GL-05 create_block, a write, makes the block identity without a control ticket.
        meta=session.query(BlockMetaORM).filter_by(legacy_name='Read repair legacy block').one()
        assert session.query(KkrControlEpicORM).filter_by(source_kind='block',source_id=meta.block_id).count()==0
        before=session.query(KkrControlEpicORM).count()
    response=client.get('/api/blocks',headers=superuser.headers)
    assert response.status_code==200,response.text
    with db._session() as session:
        # The GET adds nothing and keeps the identity.
        assert session.query(KkrControlEpicORM).count()==before
        assert session.query(BlockMetaORM).filter_by(legacy_name='Read repair legacy block').one().block_id==meta.block_id
    person=make_user();db.set_block_leader('Read repair legacy block',person.user_id)
    with db._session() as session:
        assert session.query(KkrControlEpicORM).filter_by(source_kind='block',source_id=meta.block_id).count()==0


@pytest.mark.parametrize('second_kind',['block_volunteer','block_task'],ids=['source-sum','participant-total'])
def test_finite_coefficient_rejects_aggregate_overflow_with_complete_rollback(client,work,superuser,second_kind):
    from dataclasses import asdict
    from database import SeasonSummaryORM,AuditLogORM
    from domain_models import SummaryVersionORM
    sid=work['task']['season_id'];person=work['member'].user_id
    with db._session() as session:
        for index,kind in enumerate(['block_volunteer',second_kind]):
            session.add(ContributionORM(contribution_id='overflow-raw-'+str(index),season_id=sid,
                participant_id='participant-'+str(person),user_id=person,source_kind=kind,source_id='IT',
                source_title='IT',score=1.0,created_at=now()))
        session.commit()
    before_summary=asdict(db.get_season_summary(sid,superuser.user_id))
    def snapshot():
        with db._session() as session:
            return {model.__tablename__:[tuple(getattr(row,column.name) for column in model.__table__.columns)
                for row in session.query(model).order_by(*model.__table__.primary_key.columns)]
                for model in (SeasonCoefficientORM,SeasonSummaryORM,SummaryVersionORM,AuditLogORM,ContributionORM)}
    before=snapshot()
    result=client.put('/api/seasons/'+sid+'/coefficients',headers=superuser.headers,
        json=dict(source_kind='block',source_id=work['block']['block_id'],value=1e308,expected_revision=1))
    assert result.status_code==422,result.text
    assert result.json()['detail']['code']=='coefficient_overflow'
    assert snapshot()==before
    assert asdict(db.get_season_summary(sid,superuser.user_id))==before_summary
    # Large finite values remain valid when their complete output is finite.
    safe=client.put('/api/seasons/'+sid+'/coefficients',headers=superuser.headers,
        json=dict(source_kind='block',source_id=work['block']['block_id'],value=1e307,expected_revision=1))
    assert safe.status_code==200,safe.text
    import math
    assert all(math.isfinite(row.total_score) and all(math.isfinite(source.score) for source in row.source_scores)
        for row in db.get_season_summary(sid,superuser.user_id).rows)


def test_statistics_mean_does_not_overflow_two_finite_people(client,work,superuser):
    sid=work['task']['season_id']
    with db._session() as session:
        for index,person in enumerate([work['member'],work['outside']]):
            session.add(ContributionORM(contribution_id='huge-mean-'+str(index),season_id=sid,
                participant_id='participant-'+str(person.user_id),user_id=person.user_id,source_kind='block_volunteer',
                source_id='IT',source_title='IT',score=1,created_at=now()))
        session.commit()
    response=client.put('/api/seasons/'+sid+'/coefficients',headers=superuser.headers,
        json=dict(source_kind='block',source_id=work['block']['block_id'],value=1e308,expected_revision=1))
    assert response.status_code==200,response.text
    statistics=client.get('/api/seasons/'+sid+'/statistics',headers=superuser.headers)
    assert statistics.status_code==200,statistics.text
    value=next(row for row in statistics.json()['items'] if row['source_kind']=='block' and row['source_id']==work['block']['block_id'])
    assert value['mean_kkr']==1e308


def test_statistics_person_hours_divides_before_aggregating(client,work,superuser):
    from database import AssignmentORM
    sid=work['task']['season_id']
    for index,person in enumerate([work['member'],work['master']]):
        created=client.post('/api/tasks',headers=superuser.headers,json=dict(season_id=sid,scope=dict(kind='block',id=work['block']['block_id']),title='Known large person hours '+str(index),assignees=[dict(user_id=person.user_id)]))
        assert created.status_code==200,created.text
        task=created.json();close_task(task)
        with db._session() as session:
            row=session.get(AssignmentORM,task['assignments'][0]['assignment_id'])
            row.status='accepted';row.evaluation=1;row.hours=1e308;row.effective_completed_at=now();session.commit()
    statistics=client.get('/api/seasons/'+sid+'/statistics',headers=superuser.headers)
    assert statistics.status_code==200,statistics.text
    value=next(row for row in statistics.json()['items'] if row['source_kind']=='block' and row['source_id']==work['block']['block_id'])
    assert value['task_count']==2 and value['mean_person_hours']==1e308


def test_actual_mark_command_does_not_query_block_identity_per_credit(client,work,superuser):
    """A write UOW cannot use read-only memoization; source IDs must still batch."""
    from sqlalchemy import event
    from database import engine
    sid=work['task']['season_id'];uid=work['member'].user_id
    counts=[];summaries=[]
    existing=0
    for credits in (1,120):
        with db._session() as session:
            for index in range(existing,credits):
                session.add(ContributionORM(contribution_id='mark-identity-'+str(index),season_id=sid,
                    participant_id='participant-'+str(uid),user_id=uid,source_kind='block_task',source_id='IT',
                    source_title='IT',score=1,created_at=now()))
            session.commit()
        existing=credits
        before=db.get_season_summary(sid,superuser.user_id)
        statements=[]
        def trace(_c,_cur,statement,_params,_context,_many):
            if statement.lstrip().lower().startswith('select') and 'block_metadata' in statement.lower():statements.append(statement)
        event.listen(engine,'before_cursor_execute',trace)
        try:
            response=client.put('/api/seasons/'+sid+'/summary/decisions/'+str(uid),headers=superuser.headers,
                json=dict(expected_version=before.version,decisions=['nice']))
            assert response.status_code==200,response.text
        finally:event.remove(engine,'before_cursor_execute',trace)
        counts.append(len(statements));summaries.append(response.json())
    assert counts[1]==counts[0],counts
    row=next(row for row in summaries[1]['rows'] if row['user']['user_id']==uid)
    source=next(source for source in row['source_scores'] if source['source_kind']=='block_task')
    assert source['source_id']==work['block']['block_id'] and source['score']==120
    assert row['total_score']==120 and row['decisions']==['nice']


def test_reminder_right_follows_policy_and_season_state(client,work,superuser,make_hr):
    import access
    hr,_=make_hr(block_name='Reminder state HR')
    sid=work['task']['season_id']
    assert 'remind_kkr' in client.get('/api/seasons/'+sid,headers=hr.headers).json()['capabilities']
    assert 'remind_kkr' not in client.get('/api/seasons/'+sid,headers=superuser.headers).json()['capabilities']
    assert client.get('/api/seasons/'+sid+'/kkr-control',headers=hr.headers).json()['capabilities']==['remind_kkr']
    assert access.roles_for('kkr.remind','closed')==frozenset() and access.roles_for('kkr.remind','planned')==frozenset()
    from datetime import datetime,timedelta,timezone
    moment=datetime.now(timezone.utc)
    planned=client.post('/api/seasons',headers=superuser.headers,json={'title':'Следующий','type':'winter_spring',
        'starts_at':(moment+timedelta(days=60)).isoformat(),'ends_at':(moment+timedelta(days=120)).isoformat()})
    assert planned.status_code==200,planned.text
    planned=planned.json()
    assert 'remind_kkr' not in client.get('/api/seasons/'+planned['season_id'],headers=hr.headers).json()['capabilities']
    assert client.get('/api/seasons/'+planned['season_id']+'/kkr-control',headers=hr.headers).json()['capabilities']==[]
    assert client.post('/api/seasons/'+planned['season_id']+'/kkr-control/remind',headers=hr.headers).status_code==403


@pytest.fixture
def remind_roles(client,work,superuser,make_user,hr_roles):
    """Every role the KKR summon rule names or refuses, around the `work` IT block."""
    hr=hr_roles
    deputy=make_user()
    leadership=client.get('/api/leadership',headers=superuser.headers).json()
    response=client.put('/api/leadership/deputies',headers=superuser.headers,
        json={'user_ids':[deputy.user_id],'expected_revision':leadership['revision']})
    assert response.status_code==200,response.text
    return {'chair':superuser,'chair_deputy':deputy,'hr_master':hr['master'],'hr_deputy':hr['deputy'],
            'block_master':work['master'],'member':work['member'],'outsider':make_user()}


@pytest.mark.parametrize('role,permitted',[('chair',False),('chair_deputy',False),('hr_master',True),('hr_deputy',True),
                                           ('block_master',False),('member',False),('outsider',False)])
def test_reminder_circle_is_the_hr_master_and_the_hr_deputy(client,work,remind_roles,role,permitted):
    """SE-14, owner 2026-10-31: only the HR master and the HR deputy summon leaders to fill KKR;
    the chair and the chair's deputies do not. The capability follows the command."""
    actor=remind_roles[role];task=work['task'];sid=task['season_id'];close_task(task)
    season=client.get('/api/seasons/'+sid,headers=actor.headers)
    assert season.status_code==200,season.text
    assert ('remind_kkr' in season.json()['capabilities'])==permitted
    controls=client.get('/api/seasons/'+sid+'/kkr-control',headers=actor.headers)
    if controls.status_code==200:
        assert ('remind_kkr' in controls.json()['capabilities'])==permitted
    else:
        assert not permitted and controls.status_code==403,controls.text
    response=client.post('/api/seasons/'+sid+'/kkr-control/remind',headers=actor.headers)
    assert response.status_code==(200 if permitted else 403),response.text
    if permitted:
        assert response.json()['recipient_count']==1


@pytest.mark.parametrize('state',['planned','closed'])
def test_hr_deputy_summons_only_while_work_is_accounted(client,work,remind_roles,state):
    from database import SeasonORM
    sid=work['task']['season_id']
    with db._session() as session:
        session.get(SeasonORM,sid).state=state;session.commit()
    for role in ('hr_master','hr_deputy'):
        actor=remind_roles[role]
        assert 'remind_kkr' not in client.get('/api/seasons/'+sid,headers=actor.headers).json()['capabilities']
        assert client.post('/api/seasons/'+sid+'/kkr-control/remind',headers=actor.headers).status_code==403


def test_archived_block_stays_visible_until_accounted(client, work, group, hr_roles):
    import block_lifecycle
    from test_block_lifecycle import scheduled, date
    from test_v13_tracker import close_by_author

    task, master = work["task"], work["master"]
    hr = hr_roles["master"]
    path = f"/api/seasons/{task['season_id']}/kkr-control"

    def controls(actor, personal=True):
        response = client.get(path, headers=actor.headers, params={"personal": personal})
        assert response.status_code == 200
        return [r for r in response.json()["items"] if r["source_id"] == work["block"]["block_id"]]

    assert controls(master) and not controls(hr)
    command = scheduled(client, group, work["block"])
    assert block_lifecycle.process_due(date(command["deletion_request"]["delete_after"]))["executed"] == 1
    assert not controls(master)
    assert controls(hr)[0]["open_tasks"][0]["task_id"] == task["task_id"]
    assert client.post(path + "/remind", headers=master.headers).status_code == 403
    close_by_author(client, task["task_id"], master)
    row, = controls(hr, personal=False)
    assert row["missing_count"] == 1 and row["missing_tasks"][0]["task_id"] == task["task_id"]
    assert [u["user_id"] for u in row["responsibles"]] == [hr.user_id]
    result = client.post(path + "/remind", headers=hr_roles["deputy"].headers)
    assert result.status_code == 200 and result.json()["recipient_count"] == 1
    notices = client.get("/api/notifications", headers=hr.headers).json()["items"]
    notice, = [item for item in notices if item["kind"] == "task_kkr_summon"]
    assert notice["target"] is not None
    response = client.put(f"/api/tasks/{task['task_id']}/accounting-batch", headers=hr.headers,
                          json=payload(batch(client, task, hr)))
    assert response.status_code == 200
    assert not controls(hr) and not controls(hr, personal=False)


def test_archived_block_summons_chair_and_deputies_without_active_hr_master(
    client, work, group, hr_roles
):
    import block_lifecycle
    from database import NotificationORM, UserORM
    from test_block_lifecycle import scheduled, date

    command = scheduled(client, group, work["block"])
    block_lifecycle.process_due(date(command["deletion_request"]["delete_after"]))
    path = f"/api/seasons/{work['season']['season_id']}/kkr-control"
    with db._session() as session:
        session.get(UserORM, hr_roles["master"].user_id).banned = True
        session.commit()
    deputy = hr_roles["deputy"]
    result = client.post(path + "/remind", headers=deputy.headers)
    assert result.status_code == 200 and result.json()["recipient_count"] == 3
    with db._session() as session:
        notices = session.query(NotificationORM).filter_by(kind="task_kkr_summon")
        assert {n.user_id for n in notices} == {group[k].user_id for k in ("chair", "deputy", "observer")}
    with db._session() as session:
        session.get(UserORM, hr_roles["master"].user_id).banned = False
        session.commit()
    notices = client.get("/api/notifications", headers=group["chair"].headers).json()["items"]
    assert all(n["target"] is None for n in notices if n["kind"] == "task_kkr_summon")


def test_accounting_batch_query_count_is_independent_of_team_size(client, work, make_user):
    from sqlalchemy import event
    from database import engine

    def read(task):
        close_task(task)
        statements = []

        def capture(conn, cursor, statement, params, context, many):
            if statement.lstrip().upper().startswith("SELECT"):
                statements.append(statement)

        event.listen(engine, "before_cursor_execute", capture)
        try:
            result = batch(client, task, work["master"])
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        assert {r["assignee"]["user_id"] for r in result["assignments"]} == {
            r["assignee"]["user_id"] for r in task["assignments"]
        }
        return len(statements)

    single = read(work["task"])
    users = [make_user().user_id for _ in range(6)]
    admit_to_block(work["block"]["block_id"], *users)
    command = dict(work["payload"], assignees=[dict(user_id=uid, hours=2) for uid in users])
    response = client.post("/api/tasks", headers=work["master"].headers, json=command)
    assert response.status_code == 200, response.text
    team = read(response.json())
    assert team <= single + 1, (single, team)
