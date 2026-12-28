"""Queue inheritance stays atomic and independent of task/private accounting."""
import json
import pytest
from sqlalchemy import text
from database import (db,engine,TaskQueueORM,AuditLogORM,AssignmentORM,TaskORM,TaskTrackerORM,ContributionORM)
from models import Block
from test_tracker_queues import legacy_queue
from test_v13_tracker import work  # noqa:F401
import queue_ownership
queue_ownership.install_hooks()


def get(client,q,actor):
    r=client.get('/api/task-queues/'+q['queue_id'],headers=actor.headers)
    assert r.status_code==200,r.text
    return r.json()


def make(client,w,owner=None,scope=True,private=False):
    actor=owner or (w['master'] if scope else w['member'])
    return legacy_queue(client,actor,'INHERIT',private,w['payload']['scope'] if scope else None)


def hr_master(make_user):
    actor=make_user();db.create_block(Block(name='Configured HR',master='',master_user_id=actor.user_id,is_hr=True))
    return actor


def leave(client,w,actor=None):
    r=client.request('DELETE','/api/blocks/'+w['block']['block_id']+'/members/'+str(w['member'].user_id),headers=(actor or w['master']).headers,json={})
    assert r.status_code==200,r.text


def audits(qid):
    with db._session() as s:
        return [dict(old=json.loads(r.old_values_json),new=json.loads(r.new_values_json),actor=r.changed_by_user_id)
            for r in s.query(AuditLogORM).filter_by(target_kind='task_queue',target_id=qid).order_by(AuditLogORM.id)]


def snapshot():
    with db._session() as s:
        from domain_models import KkrControlEpicORM
        controls={row.task_id for row in s.query(KkrControlEpicORM)}
        return {
            'tasks':[(t.task_id,t.revision,t.deadline_at,t.criteria_json) for t in s.query(TaskORM).order_by(TaskORM.task_id) if t.task_id not in controls],
            'assignments':[(a.assignment_id,a.status,a.hours,a.evaluation,a.effective_completed_at,a.inputs_revision,a.revision) for a in s.query(AssignmentORM).order_by(AssignmentORM.assignment_id) if a.task_id not in controls],
            'tracker':[(t.task_id,t.status,t.assessment_revision,t.public_updated_at,t.public_revisions_json) for t in s.query(TaskTrackerORM).order_by(TaskTrackerORM.task_id) if t.task_id not in controls],
            'contributions':[(c.contribution_id,c.score) for c in s.query(ContributionORM).order_by(ContributionORM.contribution_id)],
        }


@pytest.mark.parametrize('private',[False,True])
def test_changed_master_receives_every_queue_even_when_former_master_stays(client, work, superuser, private):
    w = work
    q = make(client, w, private=private)
    default = get(client, w["task"]["queue"], w["master"])
    before = snapshot()
    access_before = client.get("/api/session", headers=w["master"].headers).json()["access_revision"]
    db.set_block_leader("IT", w["member"].user_id, actor_user_id=superuser.user_id)
    for previous in (q, default):
        result = get(client, previous, w["member"])
        assert [owner["user_id"] for owner in result["owners"]] == [w["member"].user_id]
        assert result["revision"] == previous["revision"] + 1
        assert not result["owner_unavailable"] and "manage_queue" in result["capabilities"]
        record = audits(previous["queue_id"])[-1]
        assert record["old"] == {"owner_user_id": w["master"].user_id}
        assert record["new"]["recovery_tier"] == "block_master"
    assert db.is_block_member(w["master"].user_id, "IT")
    path = "/api/task-queues/" + q["queue_id"]
    assert client.get(path, headers=w["master"].headers).status_code == (403 if private else 200)
    assert client.patch(path, headers=w["master"].headers,
                        json={"expected_revision": q["revision"], "name": "Old"}).status_code == 403
    assert client.patch(path, headers=w["member"].headers,
                        json={"expected_revision": q["revision"], "name": "Old"}).status_code == 409
    assert client.get("/api/session", headers=w["master"].headers).json()["access_revision"] != access_before
    assert snapshot() == before


@pytest.mark.parametrize('skip_hr',[False,True])
def test_fallback_hr_then_chair(client,work,superuser,make_user,skip_hr):
    w=work;hr=hr_master(make_user);q=make(client,w,private=True)
    db.update_user(w['master'].user_id,banned=True)
    if skip_hr:db.update_user(hr.user_id,banned=True)
    before=snapshot();leave(client,w,superuser);expected=superuser if skip_hr else hr
    result=get(client,q,expected);assert result['owner']['user_id']==expected.user_id
    assert audits(q['queue_id'])[-1]['new']['recovery_tier']==('chair' if skip_hr else 'hr_master')
    assert snapshot()==before


@pytest.mark.parametrize('scope_kind',['queue','subevent'])
def test_non_block_queue_skips_block_master(client,work,superuser,make_user,scope_kind):
    w=work;hr=hr_master(make_user)
    if scope_kind=='queue':q=make(client,w,scope=False,private=True)
    else:
        r=client.post('/api/events',headers=superuser.headers,json={'season_id':w['season']['season_id'],'title':'Событие','description':'Текст'});assert r.status_code==200,r.text;event=r.json()
        r=client.post('/api/events/'+event['event_id']+'/subevents',headers=superuser.headers,json={'title':'Команда','description':'Текст'});assert r.status_code==200,r.text;sub=r.json()
        r=client.put('/api/subevents/'+sub['subevent_id']+'/organizers',headers=superuser.headers,json={'expected_revision':sub['revision'],'user_ids':[w['member'].user_id]});assert r.status_code==200,r.text
        r=client.put('/api/subevents/'+sub['subevent_id']+'/leaders', headers=superuser.headers,
                     json=dict(expected_revision=r.json()["revision"], user_ids=[w["member"].user_id]))
        assert r.status_code == 200
        q=legacy_queue(client,w['member'],'EVENTQUEUE',True,{'kind':'subevent','id':sub['subevent_id']})
    db.update_user(w['member'].user_id,banned=True);result=get(client,q,hr)
    assert result['owner']['user_id']==hr.user_id
    assert audits(q['queue_id'])[-1]['new']['recovery_tier']=='hr_master'
    assert w['master'].user_id!=result['owner']['user_id']


def test_archive_final_state_and_restore_does_not_reclaim(client,work,superuser,make_user):
    w=work;hr=hr_master(make_user);q=make(client,w,owner=w['master'],private=True);before=snapshot()
    r=client.post('/api/accounts/'+str(w['master'].user_id)+'/archive',headers=superuser.headers,json={'reason':'Синтетическая проверка передачи'});assert r.status_code==200,r.text
    result=get(client,q,hr);assert result['owner']['user_id']==hr.user_id
    assert result['revision']==q['revision']+1 and len(audits(q['queue_id']))==1
    assert snapshot()==before
    r=client.post('/api/accounts/'+str(w['master'].user_id)+'/restore',headers=superuser.headers,json={});assert r.status_code==200,r.text
    assert get(client,q,superuser)['owner']['user_id']==hr.user_id
    assert len(audits(q['queue_id']))==1


def test_no_candidate_revokes_old_ownership_and_skips_deputy(client,work,superuser,make_user):
    from database import LeadershipORM,RoleAssignmentORM
    import uuid
    w=work;deputy=make_user();q=make(client,w)
    with db.atomic():
        with db._session() as s:
            s.get(LeadershipORM,1).deputies_json=json.dumps([deputy.user_id])
            s.add(RoleAssignmentORM(role_assignment_id=str(uuid.uuid4()),user_id=deputy.user_id,role='deputy_chair',scope_kind='global',scope_id=None));s.commit()
    db.update_user(w['master'].user_id,banned=True);db.update_user(superuser.user_id,banned=True)
    leave(client,w,deputy);result=get(client,q,deputy)
    assert result["owner"] is None and result["owner_unavailable"] and not result["owners"]
    assert result["revision"] > q["revision"] and "manage_queue" not in result["capabilities"]
    assert audits(q["queue_id"])[-1]["new"]["recovery_tier"] == "unavailable"
    db.update_user(superuser.user_id,banned=False);result=get(client,q,superuser)
    assert result['owner']['user_id']==superuser.user_id and not result['owner_unavailable']
    assert audits(q["queue_id"])[-1]["new"]["recovery_tier"] == "chair"


def test_recovery_and_membership_change_roll_back_together(client,work,monkeypatch):
    w=work;q=make(client,w);before=snapshot();original=queue_ownership._record_transfer
    def fail(*args,**kwargs):
        original(*args,**kwargs)
        raise RuntimeError('Synthetic recovery rollback')
    monkeypatch.setattr(queue_ownership,'_record_transfer',fail)
    with pytest.raises(RuntimeError,match='Synthetic recovery rollback'):
        db.set_block_leader("IT", w["member"].user_id)
    assert db.is_block_member(w['member'].user_id,'IT')
    result=get(client,q,w['member'])
    assert result['owner']['user_id']==w['master'].user_id and result['revision']==q['revision']
    assert audits(q['queue_id'])==[] and snapshot()==before


def test_startup_idempotent_and_get_read_only(client,work,superuser):
    w=work;q=make(client,w);before=snapshot()
    with engine.begin() as connection:
        connection.execute(text('UPDATE task_queues SET owner_user_id=:uid WHERE queue_id=:qid'),{'uid':w['member'].user_id, 'qid':q['queue_id']})
        connection.execute(text('UPDATE users SET blocks = :blocks WHERE user_id = :uid'),{'blocks':'','uid':w['member'].user_id})
        connection.execute(text('UPDATE block SET arr_of_human = :members WHERE name = :name'),{'members':'[]','name':'IT'})
    unhealed=get(client,q,superuser)
    assert unhealed['owner']['user_id']==w['member'].user_id and unhealed['owner_unavailable']
    assert unhealed['revision']==q['revision'] and audits(q['queue_id'])==[]
    assert queue_ownership.reconcile_existing()==1
    result=get(client,q,superuser)
    assert result['owner']['user_id']==w['master'].user_id and result['revision']==q['revision']+1
    assert queue_ownership.reconcile_existing()==0
    assert get(client,q,superuser)==result and len(audits(q['queue_id']))==1
    assert snapshot()==before


def test_explicit_transfer_records_actual_actor(client,work):
    w=work;q=make(client,w,scope=False)
    r=client.patch('/api/task-queues/'+q['queue_id'],headers=w['member'].headers,json={'expected_revision':q['revision'],'owner_user_id':w['master'].user_id});assert r.status_code==200,r.text
    record=audits(q['queue_id']);assert len(record)==1
    assert record[0]['actor']==w['member'].user_id
    assert record[0]['new']['owner_user_id']==w['master'].user_id and not record[0]['new']['automatic']


def test_lost_global_leadership_transfers_scoped_queue_to_its_master(client,work,superuser,make_user):
    w=work;new_chair=make_user();q=make(client,w,owner=superuser,private=True)
    before=snapshot();lead=db.get_leadership()
    db.transfer_chair(new_chair.user_id,lead.revision)
    result=get(client,q,w['master'])
    assert result['owner']['user_id']==w['master'].user_id
    assert result['revision']==q['revision']
    assert client.get('/api/task-queues/'+q['queue_id'],headers=superuser.headers).status_code==403
    assert snapshot()==before
    assert audits(q['queue_id'])[-1]['new']['recovery_tier']=='block_master'


def test_bulk_role_revocation_is_seen_by_commit_recovery(client,work,make_user):
    import uuid
    from database import RoleAssignmentORM
    w=work;hr=hr_master(make_user);deputy=make_user();rid=str(uuid.uuid4())
    with db._session() as session:
        session.add(RoleAssignmentORM(role_assignment_id=rid,user_id=deputy.user_id,role='deputy_master',scope_kind='block',scope_id='Configured HR',revision=1));session.commit()
    q=make(client,w,owner=deputy,private=True)
    with db.atomic():
        with db._session() as session:
            session.query(RoleAssignmentORM).filter_by(role_assignment_id=rid).delete(synchronize_session=False)
            session.commit()
    result=get(client,q,w['master'])
    assert result['owner']['user_id']==w['master'].user_id
    assert len(audits(q['queue_id']))==1


def test_bulk_account_revocation_ignores_stale_identity_map(client,work,superuser):
    from database import UserORM
    w=work;q=make(client,w,private=True,scope=False)
    with db.atomic():
        with db._session() as session:
            cached=session.get(UserORM,w['member'].user_id);assert not cached.banned
            session.query(UserORM).filter_by(user_id=cached.user_id).update({'banned':True},synchronize_session=False)
            assert not cached.banned  # deliberate stale ORM object, authoritative SQL is banned
            session.commit()
    result=get(client,q,superuser)
    assert result['owner']['user_id']==superuser.user_id
    assert len(audits(q['queue_id']))==1


def test_archived_hr_is_not_a_global_successor_but_keeps_own_historical_scope(client, work, superuser, make_user):
    from domain_models import BlockMetaORM
    from datetime import datetime, timezone
    hr=hr_master(make_user)
    independent=make(client,work,scope=False,private=True)
    with db.atomic(),db._session() as session:
        session.query(BlockMetaORM).filter_by(legacy_name='Configured HR').one().archived_at=datetime.now(timezone.utc).isoformat()
    db.update_user(work['member'].user_id,banned=True)
    result=get(client,independent,superuser)
    assert result['owner']['user_id']==superuser.user_id
    assert audits(independent['queue_id'])[-1]['new']['recovery_tier']=='chair'
    assert client.get('/api/task-queues/'+independent['queue_id'],headers=hr.headers).status_code==403


def test_archived_hr_reconciles_existing_foreign_scoped_owner_at_commit(client, work, superuser, make_user):
    from domain_models import BlockMetaORM
    from datetime import datetime, timezone
    hr=hr_master(make_user)
    queue=make(client,work,owner=hr,private=True)
    assert get(client,queue,hr)['owner']['user_id']==work['master'].user_id
    with db.atomic(),db._session() as session:
        session.query(BlockMetaORM).filter_by(legacy_name='Configured HR').one().archived_at=datetime.now(timezone.utc).isoformat()
    result=get(client,queue,superuser)
    assert result['owner']['user_id']==work['master'].user_id
    assert audits(queue['queue_id'])[-1]['new']['recovery_tier']=='block_master'
    assert client.get('/api/task-queues/'+queue['queue_id'],headers=hr.headers).status_code==403


@pytest.mark.parametrize("kind", ["event", "subevent"])
def test_all_principals_manage_private_queue_and_competing_requests(client, work, superuser, make_user, kind):
    first, second, applicant = work["member"], work["outside"], make_user()
    team = client.post("/api/events", headers=superuser.headers,
                       json={"season_id": work["season"]["season_id"], "title": "Проект", "description": ""}).json()
    if kind == "subevent":
        team = client.post(f"/api/events/{team['event_id']}/subevents", headers=superuser.headers,
                           json={"title": "Команда", "description": ""}).json()
    identity = team[kind + "_id"]
    leaders = f"/api/{kind}s/{identity}/leaders"

    def appoint(revision, *people):
        response = client.put(leaders, headers=superuser.headers,
                              json={"expected_revision": revision, "user_ids": [p.user_id for p in people]})
        assert response.status_code == 200
        return response.json()["revision"]

    revision = appoint(team["revision"], first, second)
    values = dict(name="Закрытая", key="BOTH", scope={"kind": kind, "id": identity}, is_private=True)
    denied = client.post("/api/task-queues", headers=superuser.headers,
                         json={**values, "owner_user_id": applicant.user_id})
    assert denied.status_code == 422 and denied.json()["detail"]["code"] == "queue_owner_managed"
    created = client.post("/api/task-queues", headers=superuser.headers, json=values)
    assert created.status_code == 200
    queue = created.json()
    path = "/api/task-queues/" + queue["queue_id"]
    assert client.get(path, headers=applicant.headers).status_code == 403
    requests = path + "/access-requests"
    requested = client.post(requests, headers=applicant.headers, json={})
    assert requested.status_code == 200 and "owners" not in requested.json()
    for person in (first, second):
        result = get(client, queue, person)
        assert not result["owner_unavailable"]
        assert {o["user_id"] for o in result["owners"]} == {first.user_id, second.user_id}
        assert {"manage_queue", "view_queue_requests", "delete_queue"} <= set(result["capabilities"])
        approvals = client.get("/api/workspace/home", headers=person.headers).json()["approvals"]
        assert any(row.get("queue_id") == queue["queue_id"] and row["count"] == 1 for row in approvals)
        request, = client.get(requests, headers=person.headers).json()["items"]
    decision = requests + "/" + request["request_id"]
    payload = {"expected_revision": request["revision"]}
    assert client.post(decision + "/approve", headers=second.headers, json=payload).status_code == 200
    assert client.post(decision + "/reject", headers=first.headers, json=payload).status_code == 409
    before = client.get("/api/session", headers=second.headers).json()["access_revision"]
    # The first owner and queue's compatibility field stay unchanged.
    assert first.user_id < second.user_id
    revision = appoint(revision, first)
    assert client.get(path, headers=second.headers).status_code == 403
    assert client.get("/api/session", headers=second.headers).json()["access_revision"] != before
    assert [o["user_id"] for o in get(client, queue, first)["owners"]] == [first.user_id]
    assert "manage_queue" not in get(client, queue, applicant)["capabilities"]

    # A co-owner can join and leave while the stored representative stays first.
    assert client.post(requests, headers=second.headers, json={}).status_code == 200
    revision = appoint(revision, first, second)
    rows = client.get(requests, headers=second.headers).json()["items"]
    closed = next(row for row in rows if row["user"]["user_id"] == second.user_id)
    assert closed["status"] == "cancelled" and not closed["access_granted"]
    assert not closed["capabilities"]
    assert client.post(requests + "/" + closed["request_id"] + "/approve", headers=second.headers,
                       json={"expected_revision": closed["revision"]}).status_code == 409
    appoint(revision, first)
    assert client.get(path, headers=second.headers).status_code == 403
    assert client.get(path, headers=applicant.headers).status_code == 200


def test_new_master_pending_request_never_becomes_a_personal_grant(client, work, superuser):
    from database import TaskQueueMemberORM

    queue = make(client, work, private=True)
    path = "/api/task-queues/" + queue["queue_id"]
    requests = path + "/access-requests"
    member = work["member"]
    assert client.post(requests, headers=member.headers, json={}).status_code == 200
    db.set_block_leader("IT", member.user_id, actor_user_id=superuser.user_id)
    row, = client.get(requests, headers=member.headers).json()["items"]
    assert row["status"] == "cancelled" and row["revision"] == 2 and not row["access_granted"]
    with db._session() as session:
        assert not session.get(TaskQueueMemberORM, (queue["queue_id"], member.user_id))
    db.set_block_leader("IT", work["master"].user_id, actor_user_id=superuser.user_id)
    assert client.get(path, headers=member.headers).status_code == 403
    assert client.post(requests, headers=member.headers, json={}).status_code == 200
