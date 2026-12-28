"""Permission-filtered API 1.3 workspace projections."""

from errors import InvalidInput
import json
from datetime import datetime, timezone, timedelta
from dataclasses import asdict, dataclass, field
from zoneinfo import ZoneInfo
from participation import dt
import access
from service_account import NOTICE_KINDS, notice_details, notice_text
from database import (
    db,
    TaskORM,
    EventORM,
    SubeventORM,
    MeetingORM,
    NotificationORM,
    UserORM,
)


def live(season_id):
    if season_id is None:
        return True  # year-round support queues carry no artificial season
    state = access.season_state(season_id)
    return state is not None and state != "closed"


def own_event(uid, event_id):
    """The user leads the event or works in one of its subevents."""
    rel = access.scope_relations(uid, "event", event_id)
    return bool(rel & (access.EVENT_LEADS | {access.EVENT_SUB_LEAD})) or any(
        bool({access.ORGANIZER, access.SUBEVENT_HR} & access.scope_relations(uid, "subevent", subevent_id))
        for subevent_id in access.subevent_ids(event_id)
    )


def _personal_blocks(session, uid, scopes):
    from block_lifecycle import archived_identities
    from database import BlockORM
    from membership import block_id_for

    block_roles = (
        (access.BLOCK_MASTER, "master"),
        (access.BLOCK_DEPUTY, "deputy_master"),
        (access.BLOCK_MEMBER, "member"),
        (access.BLOCK_HR, "block_hr"),
    )
    blocks = []
    archived = archived_identities(session)
    for block in session.query(BlockORM).order_by(BlockORM.name):
        if block.name in archived:
            continue
        relations = access.scope_relations(uid, "block", block.name)
        if access.BLOCK_MASTER in relations:
            relations = relations - {access.BLOCK_MEMBER}
        roles = [name for relation, name in block_roles if relation in relations]
        if roles:
            block_id = block_id_for(block.name)
            blocks.append(dict(block_id=block_id, name=block.name, roles=roles))
            scopes["block", block.name] = dict(team_id=block_id)
    return blocks


def _personal_subevent_roles(uid, subevent_id):
    """Only direct child roles count here. Legacy leaders can also be listed as organizers."""
    relations = access.scope_relations(uid, "subevent", subevent_id)
    if access.SUB_LEADER in relations:
        relations = relations - {access.ORGANIZER}
    subevent_roles = (
        (access.SUB_LEADER, "subevent_leader"),
        (access.SUB_DEPUTY, "subevent_deputy"),
        (access.ORGANIZER, "organizer"),
        (access.SUBEVENT_HR, "subevent_hr"),
    )
    return [name for relation, name in subevent_roles if relation in relations]


def _personal_events(session, uid, scopes):
    children = {}
    for subevent in session.query(SubeventORM):
        children.setdefault(subevent.event_id, []).append(subevent)

    events = []
    ordered = sorted(
        session.query(EventORM), key=lambda item: (item.title.casefold(), item.event_id)
    )
    for event in ordered:
        if not live(event.season_id):
            continue
        relations = access.scope_relations(uid, "event", event.event_id)
        roles = []
        if access.EVENT_LEADER in relations:
            roles.append("event_leader")
        if access.EVENT_DEPUTY in relations:
            roles.append("event_deputy")
        if roles:
            scopes["event", event.event_id] = dict(team_id=event.event_id)

        # A role appears once per event, in the order of the first matching child.
        for child in sorted(children.get(event.event_id, []), key=lambda row: row.title.casefold()):
            child_roles = _personal_subevent_roles(uid, child.subevent_id)
            if not child_roles:
                continue
            scopes["subevent", child.subevent_id] = dict(
                team_id=event.event_id, subevent_id=child.subevent_id, title=child.title
            )
            for role in child_roles:
                if role not in roles:
                    roles.append(role)

        if roles:
            events.append(
                dict(
                    event_id=event.event_id,
                    title=event.title,
                    season_id=event.season_id,
                    roles=roles,
                )
            )
    return events


def _team_shortcuts(session, uid, scopes):
    from task_queues import team_queues

    queues = team_queues(session, uid, scopes)
    links = []
    for (kind, key), data in scopes.items():
        visible = queues.get((kind, key), [])
        kkr = access.allowed(uid, f"{kind}.kkr.view", kind, key)
        tasks = kind == "event" and access.allowed(uid, "task.view", kind, key)
        if visible or kkr or tasks:
            links.append(dict(**data, kind=kind, queues=visible, kkr=kkr, tasks=tasks))
    return links


def participation(uid, *, shortcuts=False):
    """Personal team identities and direct roles, independent of global permissions.

    Blocks continue between seasons. Only events in non-closed seasons are included.
    Keep shortcut scopes in the same order as the compact rows, without loading rosters.
    """
    scopes = {}
    with db._session() as session:
        blocks = _personal_blocks(session, uid, scopes)
        events = _personal_events(session, uid, scopes)
        result = dict(blocks=blocks, events=events)
        if shortcuts and scopes:
            result["shortcuts"] = _team_shortcuts(session, uid, scopes)
        return result


def meeting_read(uid, m):
    return access.meeting_read(uid, m.owner_kind, m.owner_id)


def meeting_dict(uid, m):
    return dict(
        meeting_id=m.meeting_id,
        owner_kind=m.owner_kind,
        owner_id=m.owner_id,
        title=m.title,
        starts_at=m.starts_at,
        join_url=m.join_url,
        revision=m.revision,
        capabilities=access.meeting_caps(m.owner_kind, m.owner_id, uid),
    )


# What happened, before the object's own title (GL-08).
TITLED = {
    "task_mention": "Вас призвали в задачу: ",
    "task_mention_access_request": "Запрос доступа по призыву: ",
    "task_mention_access_approved": "Открыт доступ к задаче: ",
    "task_assignment": "Вам назначена задача: ",
    "task_reminder": "Напоминание о задаче: ",
    "task_help_required": "Требуется помощь: ",
    "task_status_changed": "Изменён статус задачи: ",
    "task_roster_changed": "Изменён состав задачи: ",
    "task_comment": "Новый комментарий: ",
    "task_accepted": "Работа принята: ",
    "task_revision_requested": "Работа возвращена на доработку: ",
    "report_published": "Опубликован отчёт: ",
    "meeting_changed": "Созвон изменён: ",
    "event_leader_assignment": "Вы назначены руководителем мероприятия: ",
    "subevent_leader_assignment": "Вы назначены руководителем подмероприятия: ",
    "subevent_organizer_assignment": "Вы назначены организатором подмероприятия: ",
    "task_queue_access_request": "Запрос доступа к очереди: ",
    "broadcast": "Рассылка: ",  # HereBot stage 4: the first line of the text (BOT_API.md)
}
PLAIN = {
    "task_assignment": "Вам назначена задача",
    "task_help_required": "Требуется помощь",
    "task_status_changed": "Изменён статус задачи",
    "block_left": "Участник вышел из блока",
    "block_member_removed": "Участник исключён из блока",
    "pgas_document.created": "Добавлен документ для ПГАС",
    "leadership_changed": "Изменился состав руководства",
    "registration_approve": "Ваша регистрация одобрена",
    "registration_reject": "Ваша регистрация отклонена",
    "registration_reset-attempts": "Лимит отправок заявки на регистрацию сброшен",
    "registration_submitted": "Новая заявка на регистрацию",
    "deputy_master_assignment": "Вы назначены заместителем мастера блока",
    "deputy_event_leader_assignment": "Вы назначены заместителем руководителя мероприятия",
    "deputy_subevent_leader_assignment": "Вы назначены заместителем руководителя подмероприятия",
    "broadcast": "Рассылка",
}
# A block request: (for the applicant, for its reviewers).
REQUEST_TEXT = {
    "pending_hr": ("Заявка в блок{block} ждёт решения HR", "Новая заявка в блок{block}"),
    "pending_block": ("Заявка в блок{block} передана блоку", "Заявка в блок{block} ждёт решения блока"),
    "approved": ("Заявка в блок{block} одобрена", "Заявка в блок{block} одобрена"),
    "rejected": ("Заявка в блок{block} отклонена", "Заявка в блок{block} отклонена"),
    "withdrawn": ("Заявка в блок{block} отозвана", "Заявка в блок{block} отозвана"),
}
NOTIFICATION_PAGE = 30


def notification_text(n, p, uid, extra):
    if n.kind == "task_kkr_summon":
        return extra["message"]
    if n.kind == "task_reminder" and p.get("days_before") == 2:
        deadline = dt(p["deadline_at"]).astimezone(ZoneInfo("Europe/Moscow"))
        return f"До дедлайна 2 дня · {p['title']} · {deadline:%d.%m.%Y} МСК"
    if n.kind.startswith("block_deletion_"):
        labels = {"requested":"Запрошено удаление блока", "scheduled":"Удаление блока запланировано",
                  "reminder_1":"До удаления блока осталось 48 часов", "reminder_2":"До удаления блока осталось 24 часа",
                  "executed":"Блок удалён из действующей структуры", "cancelled":"Удаление блока отменено"}
        label = labels.get(n.kind.removeprefix("block_deletion_"),"Изменение удаления блока")
        text = label + ": " + str(p.get("block_name", ""))
        return text + (". Срок: " + p["delete_after"] if p.get("delete_after") and n.kind not in ("block_deletion_executed","block_deletion_cancelled") else "")
    if n.kind in NOTICE_KINDS:
        return notice_text(n.kind, p)
    if n.kind.startswith("block_request_"):
        mine, theirs = REQUEST_TEXT.get(n.kind.removeprefix("block_request_"), ("Изменение заявки в блок{block}",) * 2)
        block = f" «{extra['block']}»" if extra.get("block") else ""
        return (mine if extra.get("applicant", True) else theirs).format(block=block)
    if n.kind == "registration_submitted" and extra.get("name"):
        return "Новая заявка на регистрацию: " + extra["name"]
    if n.kind == "task_queue_access_decision":
        verb = "Доступ к очереди открыт: " if p.get("status") == "approved" else "В доступе к очереди отказано: "
        return verb + (p.get("title") or "очередь")
    if n.kind == "task_roster_changed" and p.get("title"):
        details = p.get("task_details")
        if isinstance(details, dict) and details.get("participant_id") == uid and details.get("role") == "assignee":
            return TITLED["task_assignment"] + p["title"]
    if n.kind in TITLED and p.get("title"):
        return TITLED[n.kind] + p["title"]
    if n.kind in {"task_mention", "task_mention_access_request", "task_mention_access_approved"}:
        return TITLED[n.kind] + "Задача"
    return p.get("title") or PLAIN.get(n.kind, "Изменение рабочего объекта")


def task_delivery_details(details, participant):
    from database import _user_ref_with_avatar
    from tracker_status import LABELS, public_status

    lines = []
    roles = {"left": "Не участвует", "watcher": "Наблюдатель", "assignee": "Исполнитель"}
    old_role, role = roles.get(details.get("previous_role")), roles.get(details.get("role"))
    if old_role and role:
        ref = _user_ref_with_avatar(participant, None)
        if ref:
            lines.append("Участник: " + " ".join(ref.display_name.split()))
        lines.append(f"Роль: {old_role} → {role}")

    def status_code(value):
        return public_status(value) if isinstance(value, str) and value else None

    previous = LABELS.get(status_code(details.get("previous_status")))
    current = status_code(details.get("status"))
    status = LABELS.get(current)
    if status:
        transition = f"{previous} → {status}" if previous and previous != status else status
        lines.append(f"Статус: {transition}")
    deadline = details.get("deadline_at")
    if current in {"open", "in_progress"} and isinstance(deadline, str) and deadline:
        try:
            date = dt(deadline).astimezone(ZoneInfo("Europe/Moscow"))
        except (ValueError, InvalidInput):
            pass
        else:
            lines.append(f"Дедлайн: {date:%d.%m.%Y в %H:%M} МСК")
    return lines


_TASK_DETAIL_KINDS = {"task_roster_changed", "task_status_changed", "task_help_required"}


def _readable_notification_tasks(session, uid, records):
    from sqlalchemy.orm import load_only

    task_ids = list(
        dict.fromkeys(
            payload["task_id"]
            for note, payload in records
            if not (note.kind == "pgas_document.created" and payload.get("entry_id"))
            and not payload.get("report_id")
            and not payload.get("meeting_id")
            and isinstance(payload.get("task_id"), str)
            and payload["task_id"]
        )
    )
    if not task_ids:
        return set()

    from task_queues import readable_tasks

    tasks = []
    for offset in range(0, len(task_ids), 500):
        tasks.extend(
            session.query(TaskORM)
            .options(load_only(TaskORM.task_id, TaskORM.scope_kind, TaskORM.scope_id))
            .filter(TaskORM.task_id.in_(task_ids[offset : offset + 500]))
        )
    return {task.task_id for task in readable_tasks(session, tasks, uid)}


def _notification_requests(session, records):
    from domain_models import BlockApplicationORM, BlockMetaORM

    ids = {
        payload["request_id"]
        for note, payload in records
        if note.kind.startswith("block_request_") and isinstance(payload.get("request_id"), str)
    }
    if not ids:
        return {}, {}

    requests = {
        row.request_id: row
        for row in session.query(BlockApplicationORM).filter(
            BlockApplicationORM.request_id.in_(ids)
        )
    }
    block_ids = {row.block_id for row in requests.values()}
    if not block_ids:
        return requests, {}
    names = {
        row.block_id: row.legacy_name
        for row in session.query(BlockMetaORM).filter(BlockMetaORM.block_id.in_(block_ids))
    }
    return requests, names


def _notification_users(session, ids):
    if not ids:
        return {}

    from sqlalchemy.orm import joinedload

    users = (
        session.query(UserORM).options(joinedload(UserORM.contact)).filter(UserORM.user_id.in_(ids))
    )
    return {user.user_id: user for user in users}


def _delivery_participants(session, records, readable_task_ids):
    ids = set()
    for note, payload in records:
        if (
            note.kind not in _TASK_DETAIL_KINDS
            or payload.get("report_id")
            or payload.get("meeting_id")
        ):
            continue
        task_id = payload.get("task_id")
        if not isinstance(task_id, str) or task_id not in readable_task_ids:
            continue
        details = payload.get("task_details")
        if isinstance(details, dict) and type(details.get("participant_id")) is int:
            ids.add(details["participant_id"])
    return _notification_users(session, ids)


@dataclass(slots=True)
class _NotificationTarget:
    """An allowed notice may have no link. A denied notice must lose all details."""

    kind: str | None = None
    id: str | int | None = None
    allowed: bool = True
    extra: dict = field(default_factory=dict)


class _NotificationBatch:
    """Preloaded data and access decisions for one recipient and one batch only."""

    def __init__(self, session, uid, records):
        self.session = session
        self.uid = uid
        self.readable_task_ids = _readable_notification_tasks(session, uid, records)
        self.requests, self.block_names = _notification_requests(session, records)
        self.request_access = {}
        self.report_access = {}
        self._last_rows = {}

        applicant_ids = {
            payload["registration_user_id"]
            for note, payload in records
            if note.kind == "registration_submitted"
            and isinstance(payload.get("registration_user_id"), int)
        }
        self.reviewer = bool(applicant_ids) and access.allowed(uid, "registration.review")
        self.applicants = _notification_users(session, applicant_ids) if self.reviewer else {}

    def _lookup(self, model, key):
        # A plain SQLAlchemy session holds weak references. Keep the last row of
        # each kind alive across notices, as the original loop variables did.
        # Always ask the session so it can resolve expired or removed rows.
        row = self.session.get(model, key)
        self._last_rows[model] = row
        return row

    def resolve(self, kind, payload) -> _NotificationTarget:
        """First match wins, including denials. A private report cannot fall back to a task."""
        if kind == "task_kkr_summon":
            from kkr_control import notification

            message = notification(self.session, self.uid, payload)
            return _NotificationTarget(
                "kkr_pending",
                payload["season_id"],
                allowed=bool(message),
                extra={"message": message},
            )

        if kind == "broadcast" and isinstance(payload.get("broadcast_id"), str):
            # Every active account can read a broadcast.
            return _NotificationTarget("broadcast", payload["broadcast_id"])

        if kind in ("pgas_pilot.review", "pgas_pilot.approved"):
            return self._pilot(payload["pilot_id"], review=kind == "pgas_pilot.review")

        if kind == "pgas_document.created" and payload.get("entry_id"):
            from database import PgasEntryORM

            entry = self.session.get(PgasEntryORM, payload["entry_id"])
            return _NotificationTarget("pgas", str(payload["entry_id"]), entry is not None)

        if payload.get("report_id"):
            return self._report(payload["report_id"])

        if payload.get("meeting_id"):
            return self._meeting(payload["meeting_id"])

        if payload.get("task_id"):
            return self._task(payload["task_id"])

        if payload.get("queue_id"):
            from task_queues import TaskQueueORM

            # Queue names and keys are intentionally discoverable.
            queue = self._lookup(TaskQueueORM, payload["queue_id"])
            return _NotificationTarget("task_queue", payload["queue_id"], bool(queue))

        if payload.get("subevent_id"):
            allowed = db.can_view_scope(self.uid, "subevent", payload["subevent_id"])
            return _NotificationTarget("subevent", payload["subevent_id"], allowed)

        if payload.get("event_id"):
            event = self._lookup(EventORM, payload["event_id"])
            return _NotificationTarget("event", payload["event_id"], bool(event))

        return self._membership_or_scope(kind, payload)

    def _pilot(self, pilot_id, *, review):
        from pgas_pilot_models import PilotDocument

        doc = self._lookup(PilotDocument, pilot_id)
        user = self._lookup(UserORM, self.uid)
        if not doc or not user:
            return _NotificationTarget(allowed=False)
        from pgas_pilot import can_review, manager

        allowed = can_review(self.session, json.loads(doc.data), self.uid) if review else manager(user)
        return _NotificationTarget("pgas_review" if review else "pgas_pilot", doc.id, allowed)

    def _report(self, report_id):
        from database import ReportORM

        if report_id not in self.report_access:
            report = self._lookup(ReportORM, report_id)
            self.report_access[report_id] = bool(
                report and db.can_read_report(self.uid, report, self.session)
            )
        return _NotificationTarget("report", report_id, self.report_access[report_id])

    def _meeting(self, meeting_id):
        meeting = self._lookup(MeetingORM, meeting_id)
        if not meeting or not meeting_read(self.uid, meeting):
            return _NotificationTarget(allowed=False)
        kind = meeting.owner_kind
        if kind in ("event", "subevent"):
            kind = "meeting_" + kind
        return _NotificationTarget(kind, meeting.owner_id)

    def _task(self, task_id):
        if isinstance(task_id, str):
            allowed = task_id in self.readable_task_ids
        else:
            # Legacy payloads use the original primary-key lookup.
            task = self._lookup(TaskORM, task_id)
            allowed = bool(task and db.can_read_task(self.uid, task, self.session))
        return _NotificationTarget("task", task_id, allowed)

    def _membership_or_scope(self, kind, payload):
        from domain_models import BlockMetaORM

        block_id = payload.get("block_id")
        if kind.startswith("block_deletion_") and block_id:
            from block_lifecycle import human_leader

            allowed = (
                human_leader(self.session, self.uid)
                and self.session.get(BlockMetaORM, block_id) is not None
            )
            return _NotificationTarget("block", block_id, allowed)

        if kind == "block_member_removed" and block_id:
            meta = self._lookup(BlockMetaORM, block_id)
            allowed = bool(
                meta and access.allowed(self.uid, "block.remove_member", "block", meta.legacy_name)
            )
            return _NotificationTarget("block", block_id, allowed)

        # A request opens the list of requests even when its block is in the payload.
        if kind.startswith("block_request_"):
            return self._request(payload)

        if kind == "registration_submitted" and payload.get("registration_user_id"):
            user_id = payload["registration_user_id"]
            applicant = self.applicants.get(user_id)
            extra = {}
            if applicant:
                from database import _user_ref_with_avatar

                extra["name"] = _user_ref_with_avatar(applicant, None).display_name
            return _NotificationTarget("registrations", str(user_id), self.reviewer, extra=extra)

        scope = payload.get("scope_kind")
        if scope in ("block", "subevent", "event"):
            scope_id = payload.get("scope_id")
            allowed = db.can_view_scope(self.uid, scope, scope_id)
            if scope == "block":
                from membership import block_id_for

                scope_id = block_id_for(payload["scope_id"])
            return _NotificationTarget(scope, scope_id, allowed)

        return _NotificationTarget()

    def _request(self, payload):
        request_id = payload.get("request_id")
        request = self.requests.get(request_id)
        allowed = True
        if request_id:
            if request is None:
                return _NotificationTarget(allowed=False)
            if request_id not in self.request_access:
                from membership import can_view_request

                self.request_access[request_id] = can_view_request(self.session, request, self.uid)
            allowed = self.request_access[request_id]

        extra = {
            "applicant": request is None or request.user_id == self.uid,
            "block": self.block_names.get(request.block_id) if request else payload.get("scope_id"),
        }
        return _NotificationTarget("block_requests", request_id or "mine", allowed, extra=extra)


def _notification_view(note, payload, uid, target, participants):
    view = dict(
        id=note.notification_id,
        kind="access_revoked",
        text="Доступ к объекту завершён",
        created_at=note.created_at,
        read_at=note.read_at if note.is_read else None,
        target=None,
        details=None,
    )
    if not target.allowed:
        return view

    view["kind"] = note.kind
    view["text"] = notification_text(note, payload, uid, target.extra)
    if target.kind is not None:
        view["target"] = {"kind": target.kind, "id": target.id}
    if note.kind in NOTICE_KINDS:
        view["details"] = notice_details(note.kind, payload)

    if participants is None or target.kind != "task":
        return view

    details = payload.get("task_details")
    if note.kind not in _TASK_DETAIL_KINDS or not isinstance(details, dict):
        return view

    participant_id = details.get("participant_id")
    participant = participants.get(participant_id) if type(participant_id) is int else None
    lines = task_delivery_details(details, participant)
    if lines:
        view["telegram_details"] = lines
        if lines[-1].startswith("Дедлайн: "):
            view["vk_details"] = [lines[-1]]
    return view


def notification_views(s, uid, notifications, *, for_delivery=False):
    """Render the bell and bot deliveries against the same current permissions."""
    records = [(note, json.loads(note.payload_json or "{}")) for note in notifications]
    batch = _NotificationBatch(s, uid, records)
    participants = (
        _delivery_participants(s, records, batch.readable_task_ids) if for_delivery else None
    )
    return [
        _notification_view(note, payload, uid, batch.resolve(note.kind, payload), participants)
        for note, payload in records
    ]


def _feed(s, uid, unread=False):
    query = s.query(NotificationORM).filter(NotificationORM.user_id == uid)
    return query.filter(NotificationORM.is_read == False) if unread else query  # noqa: E712


def notifications(uid):
    """Every notification of the user, newest first."""
    with db._session() as s:
        rows = _feed(s, uid).order_by(NotificationORM.created_at.desc(), NotificationORM.notification_id.desc()).all()
        return notification_views(s, uid, rows)


def notification_page(uid, cursor=None, limit=NOTIFICATION_PAGE, unread=False):
    """One page, newest first: a keyset on (created_at, notification_id) with LIMIT in SQL, so
    a page costs the same however long the history is (GL-16)."""
    import base64
    from sqlalchemy import and_, or_
    from api_contract import Page

    with db._session() as s:
        query = _feed(s, uid, unread)
        if cursor is not None:
            try:
                created, nid = json.loads(base64.urlsafe_b64decode(cursor.encode("ascii")))
            except (ValueError, TypeError, UnicodeError):
                created = nid = None
            if not isinstance(created, str) or not isinstance(nid, str):
                raise InvalidInput("Invalid cursor")
            query = query.filter(or_(NotificationORM.created_at < created,
                                     and_(NotificationORM.created_at == created, NotificationORM.notification_id < nid)))
        rows = query.order_by(NotificationORM.created_at.desc(), NotificationORM.notification_id.desc()).limit(limit + 1).all()
        page = rows[:limit]
        following = (base64.urlsafe_b64encode(json.dumps([page[-1].created_at, page[-1].notification_id]).encode()).decode()
                     if len(rows) > limit else None)
        return Page(items=notification_views(s, uid, page), next_cursor=following)


def unread_notifications(uid):
    """The bell's exact count in one SQL: a revoked notification is still listed, so counted."""
    with db._session() as s:
        return _feed(s, uid, unread=True).count()


def dashboard(uid):
    import main

    with db._session() as s:
        tasks = [
            t
            for t in db.list_tasks(current_user_id=uid, mine_user_id=uid)
            if live(t.season_id)
            and any(
                a.assignee.user_id == uid
                and a.status
                in (
                    "assigned",
                    "in_progress",
                    "help_required",
                    "submitted",
                    "needs_revision",
                )
                for a in t.assignments
            )
        ]
        meetings = []
        now = datetime.now(timezone.utc).isoformat()
        for m in s.query(MeetingORM).all():
            ev = (
                s.get(EventORM, m.owner_id)
                if m.owner_kind == "event"
                else s.get(EventORM, s.get(SubeventORM, m.owner_id).event_id)
            )
            if (
                live(ev.season_id)
                and dt(m.starts_at) >= dt(now)
                and meeting_read(uid, m)
            ):
                meetings.append(meeting_dict(uid, m))
        # The chair, deputies and HR master see every block and event (АВ-26, АВ-35).
        everything = access.allowed(uid, "dashboard.all")
        events = []
        for e in db.list_events():
            if live(e.season_id) and (everything or own_event(uid, e.event_id)):
                events.append(main._to_event_out(e))
        from membership import blocks_for, requests_for

        blocks = [
            b
            for b in blocks_for(uid)
            if everything
            or any(m["user"]["user_id"] == uid for m in b["members"])
            or (
                b["master"]
                and (
                    b["master"]["user"]["user_id"] == uid
                    or uid in b["master"]["deputy_user_ids"]
                )
            )
        ]
        requests = [
            r
            for r in requests_for(uid)
            if any(
                c in r["capabilities"]
                for c in ("hr_review_request", "block_review_request")
            )
        ]
        unresolved = [
            dict(
                assignment=asdict(u.assignment),
                task_id=u.task_id,
                task_title=u.task_title,
                season_id=u.season_id,
                scope=__import__("membership").scope_out(u.scope),
                deadline_at=u.deadline_at,
            )
            for u in db.list_unresolved_assignments(current_user_id=uid)
            if live(u.season_id)
        ]
        # Registrations are not block requests: a separate count for their reviewers (A-ROL-21).
        waiting = 0
        if access.allowed(uid, "registration.review"):
            from domain_models import RegistrationORM

            waiting = s.query(RegistrationORM).filter_by(status="pending").count()
        return dict(
            my_tasks=[main._to_task_public_out(t) for t in tasks],
            upcoming_meetings=sorted(meetings, key=lambda m: m["starts_at"]),
            my_blocks=blocks,
            my_events=events,
            actionable_requests=requests,
            unresolved_assignments=unresolved,
            unread_notification_count=unread_notifications(uid),
            pending_registration_count=waiting,
        )


@dataclass(frozen=True, slots=True)
class _CalendarFilters:
    uid: int
    lower: datetime
    upper: datetime
    mine: bool
    watching: bool
    kind: str | None
    season_id: str | None
    block_name: str | None
    event_id: str | None
    queue_id: str | None
    status: str | None
    needle: str

    def in_window(self, starts, ends=None, all_day=False):
        """Half-open overlap for intervals and lower-inclusive membership for points."""
        if not starts:
            return False
        first = dt(starts)
        last = dt(ends) if ends else first
        if all_day:
            last += timedelta(days=1)
        return first < self.upper and (last > self.lower if last > first else first >= self.lower)

    def relevant(self, season_id):
        return season_id == self.season_id if self.season_id else live(season_id)

    def matches_text(self, title, task_key=""):
        return self.needle in (title + " " + task_key).casefold()

    def accepts(self, item):
        if self.kind and item["kind"] != self.kind:
            return False
        if self.needle and not self.matches_text(item["title"], item.get("task_key", "")):
            return False
        return self.in_window(item["starts_at"], item.get("ends_at"), item.get("all_day", False))

    def matches_task(self, task, index):
        from tracker import PUBLIC_ACTIVE, public_status

        if not task.deadline_at:
            return False
        # An explicit season can be closed. Otherwise reuse the index's season snapshot.
        if index is not None and not self.season_id:
            if not index.live(task):
                return False
        elif not self.relevant(task.season_id):
            return False

        if self.mine and self.uid not in task.assignee_ids:
            if not self.watching or self.uid not in task.watcher_ids:
                return False
        if self.status:
            if task.status != public_status(self.status):
                return False
        elif task.status not in PUBLIC_ACTIVE:
            return False

        if self.block_name and (task.scope.kind != "block" or task.scope.id != self.block_name):
            return False
        if self.queue_id and (not task.queue or task.queue["queue_id"] != self.queue_id):
            return False
        if self.needle and not self.matches_text(task.title, task.task_key):
            return False
        return self.in_window(_calendar_deadline(task), all_day=task.deadline_all_day)


def _calendar_deadline(task):
    from validation import task_time

    return task_time(task.deadline_at, all_day=True) if task.deadline_all_day else task.deadline_at


def _calendar_task_item(task, event_id):
    from membership import scope_out

    return dict(
        id="task-" + task.task_id,
        season_id=task.season_id,
        kind="task_deadline",
        title=task.title,
        task_key=task.task_key,
        starts_at=_calendar_deadline(task),
        ends_at=None,
        all_day=task.deadline_all_day,
        target=dict(kind="task", id=task.task_id),
        scope=scope_out(task.scope),
        queue=task.queue,
        status=task.status,
        event_id=event_id,
    )


def _calendar_items(session, filters, task_entries):
    """Project deadlines, then meetings and announcements in the same database session."""
    if filters.kind is None or filters.kind == "task_deadline":
        from task_reads import TaskIndex

        # Home supplies its already authorized selection, including an empty selection.
        index = TaskIndex(session, filters.uid) if task_entries is None else None
        candidates = index.entries if index is not None else task_entries
        selected = [task for task in candidates if filters.matches_task(task, index)]
        if index is not None:
            selected = index.readable(selected)

        for task in selected:
            scope = task.scope
            child = session.get(SubeventORM, scope.id) if scope.kind == "subevent" else None
            event_id = scope.id if scope.kind == "event" else None
            if child:
                event_id = child.event_id
            if filters.event_id and event_id != filters.event_id:
                continue
            yield _calendar_task_item(task, event_id)

    if filters.block_name is not None or filters.queue_id:
        return

    for meeting in session.query(MeetingORM):
        child = (
            session.get(SubeventORM, meeting.owner_id) if meeting.owner_kind == "subevent" else None
        )
        if meeting.owner_kind == "event":
            event = session.get(EventORM, meeting.owner_id)
        else:
            event = session.get(EventORM, child.event_id) if child else None
        if (
            not event
            or not filters.relevant(event.season_id)
            or not meeting_read(filters.uid, meeting)
        ):
            continue
        if filters.event_id and event.event_id != filters.event_id:
            continue
        yield dict(
            id="meeting-" + meeting.meeting_id,
            season_id=event.season_id,
            kind="meeting",
            title=meeting.title,
            starts_at=meeting.starts_at,
            ends_at=None,
            all_day=False,
            target=dict(kind=meeting.owner_kind, id=meeting.owner_id),
            event_id=event.event_id,
        )
    yield from _calendar_events(session, filters)


def _calendar_events(session, filters):
    from event_workspace import schedule
    from read_context import reusable

    events = session.query(EventORM).all()
    children = _calendar_children(session, events)
    for event in events:
        if not filters.relevant(event.season_id):
            continue
        if filters.event_id and event.event_id != filters.event_id:
            continue
        if filters.mine and not own_event(filters.uid, event.event_id):
            continue
        yield dict(
            id="event-" + event.event_id,
            season_id=event.season_id,
            kind="event",
            title=event.title,
            **schedule(session, "event", event),
            target=dict(kind="event", id=event.event_id),
            event_id=event.event_id,
        )

        if children is not None and reusable(session):
            rows = children.get(event.event_id, [])
        else:
            rows = session.query(SubeventORM).filter_by(event_id=event.event_id)
        for sub in rows:
            if filters.mine:
                relations = access.scope_relations(filters.uid, "subevent", sub.subevent_id)
                if not relations & (
                    access.EVENT_LEADS | access.SUB_LEADS | {access.ORGANIZER, access.SUBEVENT_HR}
                ):
                    continue
            yield dict(
                id="subevent-" + sub.subevent_id,
                season_id=event.season_id,
                kind="event",
                title=sub.title,
                **schedule(session, "subevent", sub),
                target=dict(kind="subevent", id=sub.subevent_id),
                event_id=event.event_id,
            )


def calendar(
    uid,
    start,
    end,
    *,
    mine=True,
    watching=False,
    kind=None,
    season_id=None,
    block_id=None,
    event_id=None,
    queue_id=None,
    status=None,
    q="",
    _task_entries=None,
):
    """Public announcements never confer access to meetings or tracker data."""
    from membership import legacy_name

    lower, upper = dt(start), dt(end)
    needle = q.strip().casefold()
    filters = _CalendarFilters(
        uid=uid,
        lower=lower,
        upper=upper,
        mine=mine,
        watching=watching,
        kind=kind,
        season_id=season_id,
        block_name=legacy_name(block_id) if block_id else None,
        event_id=event_id,
        queue_id=queue_id,
        status=status,
        needle=needle,
    )
    with db._session() as session:
        items = _calendar_items(session, filters, _task_entries)
        result = [item for item in items if filters.accepts(item)]
    return sorted(result, key=lambda item: (dt(item["starts_at"]), item["id"]))


def _calendar_children(session, events):
    """Subevents by event (rowid order, as the per-event index scan) and every
    schedule metadata row, read once for a clean read UOW; else None."""
    from read_context import prime_get, reusable
    from event_workspace_models import EventWorkspaceMetaORM
    if not reusable(session):
        return None
    from sqlalchemy import literal_column
    children = {}
    for sub in session.query(SubeventORM).order_by(literal_column("subevents.rowid")):
        children.setdefault(sub.event_id, []).append(sub)
    stored = {(row.owner_kind, row.owner_id): row for row in session.query(EventWorkspaceMetaORM)}
    keys = [("event", event.event_id) for event in events]
    keys += [("subevent", sub.subevent_id) for rows in children.values() for sub in rows]
    for key in keys:
        prime_get(session, EventWorkspaceMetaORM, key, stored.get(key))
    return children


def home(uid, *, watching=False):
    """Select personal deadlines once; hydrate only the ten visible task cards."""
    import main
    from zoneinfo import ZoneInfo
    from datetime import time, timedelta
    from tracker import PENDING_WORK_STATUSES, PUBLIC_ACTIVE
    from task_reads import TaskIndex
    from membership import reviewable_request_count
    from database import TaskQueueRequestORM, TaskQueueORM
    from task_queues import can_read as queue_read, owner_ids
    from domain_models import RegistrationORM

    current = datetime.now(timezone.utc)
    day = current.astimezone(ZoneInfo("Europe/Moscow")).date()
    start = datetime.combine(day, time.min, ZoneInfo("Europe/Moscow"))
    end = start + timedelta(days=1)
    with db._session() as session:
        index = TaskIndex(session, uid)
        personal = index.readable([task for task in index.entries if index.live(task)
            and task.status in PUBLIC_ACTIVE and (uid in task.assignee_ids or watching and uid in task.watcher_ids)])
        undated = [task for task in personal if not task.deadline_at]
        # Completed work still belongs in the personal calendar until closure.
        dated = sorted((task for task in personal if task.deadline_at and task.status in PENDING_WORK_STATUSES),
                       key=lambda task: (dt(task.deadline_at), task.task_id))
        overdue = [task for task in dated if dt(task.deadline_at) < current]
        upcoming = [task for task in dated if dt(task.deadline_at) >= current]
        # The same visible pending requests with a review capability, counted without DTOs.
        reviewable = reviewable_request_count(uid)
        approvals = []
        if reviewable:
            approvals.append(dict(kind="block_requests", title="Заявки в блоки", count=reviewable, to="/blocks/requests"))
        if access.allowed(uid, "registration.review"):
            amount = session.query(RegistrationORM).filter_by(status="pending").count()
            if amount:
                approvals.append(dict(kind="registrations", title="Регистрации", count=amount, to="/admin/registrations"))
        pending = session.query(TaskQueueRequestORM).filter_by(status="pending").all()
        for request in pending:
            queue = session.get(TaskQueueORM, request.queue_id)
            if queue and uid in owner_ids(session, queue) and queue_read(session, queue, uid):
                existing = next((item for item in approvals if item.get("queue_id") == queue.queue_id), None)
                if existing:
                    existing["count"] += 1
                else:
                    approvals.append(dict(kind="queue_access", title=queue.name, count=1,
                                          queue_id=queue.queue_id, to="/tasks/queues/" + queue.queue_id))
        # The personal home no longer contains completed-work entry shortcuts.
        # Keep the compatible field, without hydrating every team merely to hide it.
        merits = []
        index.prepare(upcoming[:5] + overdue[:5])
        return dict(today=day.isoformat(),
                    agenda=calendar(uid, start.isoformat(), end.isoformat(), watching=watching, _task_entries=personal),
                    tasks=[main._to_task_public_out(index.project(task)) for task in upcoming[:5]],
                    overdue_tasks=[main._to_task_public_out(index.project(task)) for task in overdue[:5]],
                    overdue_count=len(overdue), undated_count=len(undated), approvals=approvals, merit_entries=merits)


def date_range(start, end, timezone_name="Europe/Moscow"):
    from datetime import date, time
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    try:
        zone = ZoneInfo(timezone_name)
    except ZoneInfoNotFoundError:
        raise InvalidInput("Unknown timezone")

    def bound(value, last):
        if len(value) == 10:
            return (
                datetime.combine(
                    date.fromisoformat(value) + (timedelta(days=1) if last else timedelta()),
                    time.min,
                    tzinfo=zone,
                )
                .astimezone(timezone.utc)
                .isoformat()
            )
        return dt(value).isoformat()

    a, b = bound(start, False), bound(end, True)
    if dt(a) >= dt(b):
        raise InvalidInput("Calendar range is reversed")
    return a, b
