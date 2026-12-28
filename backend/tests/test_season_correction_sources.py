from database import db, ContributionORM, SeasonCorrectionORM, AuditLogORM
from test_merit_create_without_reason import merit_context, payload_for, request


def test_moving_chair_work_rekeys_the_season_source_table_without_changing_accounting(client, merit_context):
    context = merit_context
    chair, source = context["chair"], context["season"]
    merit = request(client, chair, "POST", "/merits", payload_for(context, "chair_merit"))
    request(client, chair, "POST", f"/seasons/{source['season_id']}/begin-summary", {"expected_revision": source["revision"]})
    target = request(client, chair, "POST", "/seasons", {"title": "New source table", "type": source["type"],
        "starts_at": source["starts_at"], "ends_at": source["ends_at"]})
    request(client, chair, "POST", f"/seasons/{target['season_id']}/open", {"expected_revision": target["revision"]})
    with db._session() as session:
        credit = session.query(ContributionORM).filter_by(merit_id=merit["merit_id"]).one()
        preserved = (credit.contribution_id, credit.score, credit.created_at, credit.participant_id, credit.calculation_version)
    request(client, chair, "POST", "/season-corrections", {"object_kind": "merit", "object_id": merit["merit_id"],
        "expected_revision": merit["revision"], "target_season_id": target["season_id"], "reason": "Independent season correction"})
    with db._session() as session:
        credit = session.query(ContributionORM).filter_by(merit_id=merit["merit_id"]).one()
        assert (credit.contribution_id, credit.score, credit.created_at, credit.participant_id, credit.calculation_version) == preserved
        assert credit.source_id == "chair-merits:" + target["season_id"]
    rows = request(client, chair, "GET", "/assessments?season_id=" + target["season_id"] + "&source_kind=chair_merit&source_id=chair-merits:" + target["season_id"])["items"]
    assert len(rows) == 1 and rows[0]["merit_id"] == merit["merit_id"]


def test_event_move_preview_counts_same_complete_hierarchy_without_mutation(client, merit_context):
    context = merit_context
    chair, sid = context["chair"], context["season"]["season_id"]
    request(client, context["head"], "POST", "/merits", payload_for(context, "head_merit"))
    request(client, context["head"], "POST", "/reports", {"owner_kind": "event", "owner_id": context["event"]["event_id"],
        "kind": "regular", "title": "Hierarchy report", "content": "Kept", "file_ids": []})
    with db._session() as session:
        before = (session.query(SeasonCorrectionORM).count(), session.query(AuditLogORM).count())
    url = f"/season-corrections/event/{context['event']['event_id']}/preview"
    preview = request(client, chair, "GET", url)
    assert preview["source_season_id"] == sid and preview["object_id"] == context["event"]["event_id"]
    assert preview["counts"] == {"subevents": 1, "tasks": 0, "reports": 1, "merits": 1}
    assert request(client, chair, "GET", url) == preview
    assert client.get("/api" + url, headers=context["recipient"].headers).status_code == 403
    with db._session() as session:
        assert (session.query(SeasonCorrectionORM).count(), session.query(AuditLogORM).count()) == before


def test_event_move_changes_projection_without_creating_epics(client,merit_context):
    from datetime import datetime,timedelta,timezone
    from database import TaskORM,TaskTrackerORM
    from domain_models import KkrControlEpicORM
    context=merit_context;chair=context['chair'];source=context['season'];event=context['event'];eid=event['event_id']
    task=request(client,chair,'POST','/tasks',dict(season_id=source['season_id'],scope=dict(kind='event',id=eid),
        title='Direct event work',deadline_at=(datetime.now(timezone.utc)+timedelta(days=1)).isoformat(),assignees=[dict(user_id=context['head'].user_id)]))
    task=request(client,chair,'POST','/tasks/'+task['task_id']+'/status',dict(expected_revision=task['revision'],status='closed'))
    with db._session() as session:
        originals={r.source_kind:r.task_id for r in session.query(KkrControlEpicORM).filter_by(season_id=source['season_id']) if r.source_id in {eid,context['subevent']['subevent_id']}}
        before_credits=session.query(ContributionORM).count()
    assert request(client,chair,'GET',f'/season-corrections/event/{eid}/preview')['counts']['tasks']==1
    request(client,chair,'POST',f"/seasons/{source['season_id']}/begin-summary",dict(expected_revision=source['revision']))
    target=request(client,chair,'POST','/seasons',dict(title='Target event season',type=source['type'],starts_at=source['starts_at'],ends_at=source['ends_at']))
    request(client,chair,'POST',f"/seasons/{target['season_id']}/open",dict(expected_revision=target['revision']))
    event=request(client,chair,'GET','/events/'+eid)
    request(client,chair,'POST','/season-corrections',dict(object_kind='event',object_id=eid,expected_revision=event['revision'],target_season_id=target['season_id'],reason='Move business hierarchy'))
    with db._session() as session:
        assert session.get(TaskORM,task['task_id']).season_id==target['season_id']
        assert all(session.get(TaskORM,task_id).season_id==source['season_id'] for task_id in originals.values())
        targets={r.source_kind:r.task_id for r in session.query(KkrControlEpicORM).filter_by(season_id=target['season_id']) if r.source_id in {eid,context['subevent']['subevent_id']}}
        assert not targets and not originals
        assert session.query(ContributionORM).count()==before_credits
    previous=request(client,chair,'GET',f"/seasons/{source['season_id']}/kkr-control")['items']
    current=request(client,chair,'GET',f"/seasons/{target['season_id']}/kkr-control")['items']
    assert all(work['task_id']!=task['task_id'] for item in previous for work in item['missing_tasks'])
    assert any(work['task_id']==task['task_id'] for item in current for work in item['missing_tasks'])


def season_without_urgency(client, context):
    chair, src = context["chair"], context["season"]
    request(client, chair, "POST", f"/seasons/{src['season_id']}/begin-summary",
            dict(expected_revision=src["revision"]))
    target = request(client, chair, "POST", "/seasons", dict(
        title="New season", type=src["type"], starts_at=src["starts_at"], ends_at=src["ends_at"]))
    sid = target["season_id"]
    request(client, chair, "POST", f"/seasons/{sid}/open", dict(expected_revision=target["revision"]))
    path = f"/seasons/{sid}/kkr-formula"
    rules = request(client, chair, "GET", path)["rules"]
    rules["urgency_bonus"] = 0
    draft = dict(rules=rules, expected_revision=1)
    impact = request(client, chair, "POST", path + "/preview", draft)
    request(client, chair, "PUT", path, dict(
        **draft, expected_summary_version=impact["summary_version"], reason="No urgency"))
    return sid


def move(client, chair, kind, object_id, revision, sid):
    return request(client, chair, "POST", "/season-corrections", dict(
        object_kind=kind, object_id=object_id, expected_revision=revision, target_season_id=sid,
        reason="Move credited work"))


def credit_for(**where):
    with db._session() as session:
        row = session.query(ContributionORM).filter_by(**where).one()
        return row.contribution_id, row.score, row.calculation_version


def test_reprice_only_moved_merit_before_next_edit(client, merit_context):
    chair = merit_context["chair"]
    body = payload_for(merit_context, "chair_merit")
    merit = request(client, chair, "POST", "/merits", body)
    mid = merit["merit_id"]
    keep = request(client, chair, "POST", "/merits", body)
    cid, old, version = credit_for(merit_id=mid)
    assert old == 3 and version == "kkr_v1"
    sid = season_without_urgency(client, merit_context)
    move(client, chair, "merit", mid, merit["revision"], sid)
    expected = (cid, 2, "kkr_v1_season_2")
    assert credit_for(merit_id=mid, season_id=sid) == expected
    assert credit_for(merit_id=keep["merit_id"], season_id=body["season_id"])[1:] == (old, version)
    request(client, chair, "PATCH", "/merits/" + mid,
            dict(expected_revision=merit["revision"] + 1, title="Rename", reason="Title only"))
    assert credit_for(merit_id=mid) == expected


def test_reprice_event_hierarchy_and_block_work_preserving_inputs(client, merit_context):
    from test_kkr_iteration import batch, payload
    from test_v13_tracker import close_by_author

    w = merit_context
    chair = w["chair"]
    tasks = {}
    for kind in ("block", "event", "subevent"):
        task = request(client, chair, "POST", "/tasks", dict(
            season_id=w["season"]["season_id"], scope=dict(kind=kind, id=w[kind][kind + "_id"]),
            title="Work", starts_at=w["assigned_at"], deadline_at=w["season"]["ends_at"],
            assignees=[dict(user_id=w["recipient"].user_id)]))
        tid = task["task_id"]
        close_by_author(client, tid, chair)
        data = payload(batch(client, task, chair))
        data["assignments"][0]["effective_completed_at"] = w["deadline_at"]
        data["reason"] = "Known completion"
        path = f"/tasks/{tid}/accounting-batch"
        request(client, chair, "PUT", path, data)
        values = batch(client, task, chair)
        aid = data["assignments"][0]["assignment_id"]
        cid, old, _ = credit_for(assignment_id=aid)
        assert old > 2
        tasks[kind] = (task, cid, aid, values)

    head_merit = request(client, chair, "POST", "/merits", payload_for(w, "head_merit"))
    sid = season_without_urgency(client, w)
    tid = tasks["block"][0]["task_id"]
    obj = request(client, chair, "GET", f"/tasks/{tid}")
    move(client, chair, "block_task", tid, obj["revision"], sid)
    eid = w["event"]["event_id"]
    event = request(client, chair, "GET", f"/events/{eid}")
    move(client, chair, "event", eid, event["revision"], sid)
    assert credit_for(merit_id=head_merit["merit_id"], season_id=sid)[1:] == (2, "kkr_v1_season_2")
    for task, cid, aid, before in tasks.values():
        assert credit_for(season_id=sid, assignment_id=aid) == (cid, 2, "kkr_v1_season_2")
        current = batch(client, task, chair)
        assert current["criteria"] == before["criteria"]
        for field in ("effective_completed_at", "hours", "evaluation", "revision"):
            assert current["assignments"][0][field] == before["assignments"][0][field]
        path = f"/tasks/{task['task_id']}/accounting-batch/preview"
        preview = request(client, chair, "POST", path, payload(current))
        assert current["assignments"][0]["score"] == preview["assignments"][0]["score"] == 2


def test_repricing_overflow_rolls_back_both_seasons(client, merit_context):
    from database import MeritORM, SeasonSummaryORM

    chair = merit_context["chair"]
    merit = request(client, chair, "POST", "/merits", payload_for(merit_context, "chair_merit"))
    mid = merit["merit_id"]
    target = season_without_urgency(client, merit_context)
    request(client, chair, "PUT", f"/seasons/{target}/coefficients", dict(
        source_kind="chair_merit", source_id=target, value=1e308, expected_revision=1))

    def snapshot():
        with db._session() as session:
            item = session.get(MeritORM, mid)
            credit = session.query(ContributionORM).filter_by(merit_id=mid).one()
            return (
                item.season_id, item.revision, credit.season_id, credit.score, credit.source_id,
                credit.calculation_version, session.query(SeasonCorrectionORM).count(),
                {s.season_id: s.version for s in session.query(SeasonSummaryORM)},
            )

    before = snapshot()
    result = client.post("/api/season-corrections", headers=chair.headers, json=dict(
        object_kind="merit", object_id=mid, expected_revision=merit["revision"],
        target_season_id=target, reason="Invalid target weight"))
    assert result.status_code == 422 and result.json()["detail"]["code"] == "coefficient_overflow"
    assert snapshot() == before
