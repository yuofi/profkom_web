"""Safe rich comment identity projection is distinct from access/notification commands."""
from types import SimpleNamespace
from sqlalchemy import event
from database import db, engine, UserORM, NotificationORM
from tracker_collaboration import _comment_profile_ids, comment_mention_refs
from test_v13_tracker import work  # noqa: F401


def test_only_canonical_prose_profile_links_supply_safe_mentions():
    body=r'''[Current](/contacts/12) [Escaped \] name](/contacts/13)
[Foreign](https://example.test/contacts/14)
[Absolute](http://127.0.0.1/contacts/15) [Query](/contacts/16?a=1)
![Image](/contacts/17) \[Escaped](/contacts/18)
`[Inline](/contacts/19)`
```markdown
[Fenced](/contacts/20)
```
~~~text
[Fenced too](/contacts/21)
~~~
    [Indented](/contacts/22)
[Fragment](/contacts/23#x) [Zero](/contacts/0) [Repeated](/contacts/12)
'''
    assert _comment_profile_ids(body)==[12,13]


def test_http_comment_chip_names_are_authoritative_and_links_do_not_grant_access(client,work):
    w=work;path='/api/tasks/'+w['task']['task_id']
    target=w['outside'].user_id
    before=None
    with db._session() as session:
        before=session.query(NotificationORM).filter_by(kind='task_mention',user_id=target).count()
    response=client.post(path+'/comments',headers=w['member'].headers,json={'content':f'Позвать [подменённое имя](/contacts/{target})'})
    assert response.status_code==200,response.text
    comment=response.json();assert len(comment['mentioned_users'])==1
    ref=comment['mentioned_users'][0]
    assert set(ref)=={'user_id','display_name','avatar_url'} and ref['user_id']==target
    assert ref['display_name']!='подменённое имя'
    assert client.get(path,headers=w['outside'].headers).status_code==404
    assert client.get(path+'/comments',headers=w['outside'].headers).status_code==404
    with db._session() as session:
        assert session.query(NotificationORM).filter_by(kind='task_mention',user_id=target).count()==before
    page=client.get(path+'/comments',headers=w['member'].headers).json()
    assert page['items'][0]['mentioned_users']==[ref]
    edited=client.patch('/api/comments/'+comment['comment_id'],headers=w['member'].headers,json={'expected_revision':comment['revision'],'content':f'`[Код](/contacts/{target})`'})
    assert edited.status_code==200 and edited.json()['mentioned_users']==[]


def test_unavailable_mentions_are_omitted_and_batched_without_per_comment_queries(client,work):
    w=work;member=w['member'].user_id;outside=w['outside'].user_id
    comments=[SimpleNamespace(comment_id=str(index),content=SimpleNamespace(body=f'[Первый](/contacts/{member}) [Второй](/contacts/{outside})')) for index in range(30)]
    statements=[]
    def record(_connection,_cursor,statement,*_args):
        if statement.lstrip().upper().startswith('SELECT'):statements.append(statement)
    event.listen(engine,'before_cursor_execute',record)
    try:refs=comment_mention_refs(comments)
    finally:event.remove(engine,'before_cursor_execute',record)
    assert all(len(values)==2 for values in refs.values())
    assert len(statements)<=4,statements
    with db._session() as session:
        session.get(UserORM,outside).account_state='archived';session.get(UserORM,member).banned=True;session.commit()
    assert all(values==[] for values in comment_mention_refs(comments).values())


def test_edits_move_pending_request_only_between_explicit_calls_and_cancel_the_last(client, work):
    from test_comment_commands import comment

    tid, author, owner = work['task']['task_id'], work['member'], work['master']
    target = work['outside'].user_id
    link = f'[Гость](/contacts/{target})'
    path = '/api/tasks/' + tid + '/mentions'

    def pending():
        return [r for r in client.get(path, headers=owner.headers).json()['items'] if r['status'] == 'pending']

    def edit(item, body, ids=(), status=200):
        response = client.patch('/api/comments/' + item['comment_id'], headers=owner.headers,
                                json=dict(content=body, expected_revision=item['revision'], mentioned_user_ids=ids))
        assert response.status_code == status
        return response.json()

    first = comment(client, author, tid, link, mentioned_user_ids=[target])
    [original] = pending()
    comment(client, author, tid, link)  # same profile link, never explicitly called
    second = comment(client, author, tid, 'Другое сообщение')
    second = edit(second, 'Второй призыв ' + link, [target])
    first = edit(first, 'Сохраняем призыв ' + link)
    assert pending() == [original]
    edit(first, 'Отмена призыва', [99999999], status=422)
    assert pending() == [original]  # roll back changes if a later target is invalid
    edit(first, 'Отмена призыва')
    [moved] = pending()
    assert moved['request_id'] == original['request_id'] and moved['comment_id'] == second['comment_id']
    assert moved['revision'] == original['revision'] + 1
    edit(second, 'Обычная ссылка [только профиль](/contacts/%s)' % target)
    assert pending() == []
    assert client.post(path + '/' + moved['request_id'] + '/approve', headers=owner.headers,
                       json={'expected_revision': moved['revision']}).status_code == 409
    assert client.get('/api/tasks/' + tid, headers=work['outside'].headers).status_code == 404


def test_an_unrelated_link_or_removed_secondary_call_cannot_inherit_a_pending_request(client, work):
    from test_comment_commands import comment

    tid, author, owner = work['task']['task_id'], work['member'], work['master']
    target = work['outside'].user_id
    link = f'[Гость](/contacts/{target})'
    first = comment(client, author, tid, link, mentioned_user_ids=[target])
    comment(client, author, tid, link)
    repeated = comment(client, author, tid, link, mentioned_user_ids=[target])
    response = client.patch('/api/comments/' + repeated['comment_id'], headers=author.headers,
                            json=dict(content='Без призыва', expected_revision=repeated['revision']))
    assert response.status_code == 200
    assert client.delete('/api/comments/' + first['comment_id'], headers=owner.headers).status_code == 204
    [request] = client.get('/api/tasks/' + tid + '/mentions', headers=owner.headers).json()['items']
    assert request['status'] == 'cancelled' and request['revision'] == 2
