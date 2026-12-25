"""Archived KKR epics stay in storage but are invisible even with old grants."""
from database import db, TaskORM, TaskLinkORM, TaskTrackerORM, TaskQueueORM
from domain_models import KkrControlEpicORM
from tracker_collaboration_models import TaskAccessGrantORM
from test_v13_tracker import work  # noqa:F401
from tracker import now


def legacy_control(work):
    tid,qid,sid='old-control','legacy-queue',work['task']['season_id']
    uid=work['master'].user_id
    with db._session() as session:
        session.add(TaskQueueORM(queue_id=qid,key='KKR',scope_kind='chair',scope_id='chair',
            owner_user_id=uid,is_private=True,name='Контроль заполнения ККР',created_at=now()))
        session.add(TaskORM(task_id=tid,season_id=sid,scope_kind='chair',scope_id='chair',
            title='Контроль ККР',assigned_at=now(),created_by_user_id=uid,created_at=now()))
        session.flush()
        tracker=session.query(TaskTrackerORM).filter_by(task_id=tid).one()
        tracker.task_type,tracker.queue_id,tracker.queue_number='epic',qid,1
        session.add(KkrControlEpicORM(control_id='old',season_id=sid,source_kind='block',
            source_id=work['block']['block_id'],task_id=tid,queue_id=qid,managed_json='{}',created_at=now()))
        session.add(TaskLinkORM(link_id='legacy-link',source_task_id=tid,target_task_id=work['task']['task_id'],
            kind='related',created_by_user_id=uid,created_at=now()))
        session.commit()
    return tid,qid


def test_archived_epic_is_invisible_even_with_grant_and_business_link(client,work,superuser):
    from test_tracker_stage2 import second
    ordinary=second(client,work,task_type='epic')
    tid,qid=legacy_control(work)
    with db._session() as session:
        session.add(TaskAccessGrantORM(task_id=tid,user_id=work['outside'].user_id,active=True,
            source='mention',granted_at=now(),granted_by_user_id=superuser.user_id))
        session.commit()
    for actor in (work['outside'],work['master'],superuser):
        assert client.get('/api/tasks/'+tid,headers=actor.headers).status_code==404
        assert client.get('/api/task-queues/'+qid,headers=actor.headers).status_code==404
        assert client.get('/api/tasks/KKR-1',headers=actor.headers).status_code==404
        assert tid not in {r['task_id'] for r in client.get('/api/tasks',headers=actor.headers).json()['items']}
        assert client.post('/api/tasks/'+tid+'/comments',headers=actor.headers,json={'content':'test'}).status_code in (403,404,409)
    task=client.get('/api/tasks/'+work['task']['task_id'],headers=work['master'].headers).json()
    assert not any(link.get('task',{}).get('task_id')==tid for link in task['links'])
    assert client.get('/api/tasks/'+ordinary['task_id'],headers=work['master'].headers).status_code==200
    with db._session() as session:
        assert session.get(TaskORM,tid) and session.get(TaskLinkORM,'legacy-link')


def test_status_menu_receives_only_allowed_transitions(client,work,superuser):
    business=work['task'];path='/api/tasks/'+business['task_id']
    reader=client.get(path,headers=work['member'].headers).json()
    assert reader['allowed_statuses']==['open','in_progress','completed'] and 'change_task_status' in reader['capabilities']
    author=client.get(path,headers=work['master'].headers).json()
    assert author['allowed_statuses']==['open','in_progress','completed','closed','cancelled']
    listed=client.get('/api/tasks',headers=work['member'].headers).json()['items']
    assert next(row for row in listed if row['task_id']==business['task_id'])['allowed_statuses']==reader['allowed_statuses']
    assert client.post(path+'/status',headers=work['member'].headers,json={'expected_revision':reader['revision'],'status':'closed'}).status_code==403
    assert client.post(path+'/status',headers=work['member'].headers,json={'expected_revision':reader['revision'],'status':'cancelled'}).status_code==403
