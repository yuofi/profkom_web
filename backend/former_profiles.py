"""Public history within the directory, independent of login and private contact data."""
import json
from uuid import uuid4

from pydantic import BaseModel

from database import UserORM, ContactInfoORM, UserRefDC, _user_to_ref_dc
from domain_models import AccountArchiveORM, FormerContactORM
from profile_features_models import AchievementGrantORM
from read_context import cached_current

FORMER_STATES = ("archived", "purged")
PUBLIC_FIELDS = ("surname", "name", "patronymic", "tg", "vk")


class FormerAward(BaseModel):
    title: str
    description: str
    icon: str
    issued_at: str


class FormerProfile(BaseModel):
    user_id: int
    surname: str
    name: str
    patronymic: str | None = None
    tg: str
    vk: str
    avatar_url: str | None
    achievements: list[FormerAward]


def public_fields(data):
    # Old snapshots include phone, email and participation periods. Project first,
    # including for search and for an editor reading their own changes.
    return {key: data.get(key) or "" for key in PUBLIC_FIELDS}


def card_for(session, uid):
    return session.query(FormerContactORM).filter_by(source_user_id=uid).one_or_none()


def preserve_card(session, uid, stamp, *, rearchive=False):
    """Keep the original numeric link. Never merge by name or by a social handle."""
    card = card_for(session, uid)
    contact = session.get(ContactInfoORM, uid)
    if card is None:
        if not contact:
            return None
        card = FormerContactORM(contact_id=str(uuid4()), source_user_id=uid, revision=1,
                                created_at=stamp, updated_at=stamp)
        session.add(card)
    if not card.fields_json or (rearchive and card.revision == 1 and contact):
        fields = {key: getattr(contact, key) for key in PUBLIC_FIELDS}
    else:
        fields = public_fields(json.loads(card.fields_json))
    card.fields_json = json.dumps(fields, ensure_ascii=False)
    return card


def profile(session, uid):
    from directory import avatar_url

    user = session.get(UserORM, uid)
    if not user or user.is_service or user.account_state not in FORMER_STATES:
        return None
    card = card_for(session, uid)
    if not card:
        return None
    grants = session.query(AchievementGrantORM).filter_by(revoked_at=None)
    if user.account_state == "purged":
        # The retention callback removes account IDs from grants. Keep the
        # internal accounting identifier out of the public profile.
        archive = session.get(AccountArchiveORM, uid)
        if not archive or not archive.anonymous_participant_id:
            return None
        grants = grants.filter_by(user_id=None, participant_id=archive.anonymous_participant_id)
    else:
        grants = grants.filter_by(user_id=uid)
    awards = []
    for grant in grants.order_by(AchievementGrantORM.issued_at.desc(), AchievementGrantORM.grant_id):
        snapshot = json.loads(grant.snapshot_json)
        awards.append(FormerAward(title=snapshot["title"], description=snapshot["description"],
                                   icon=snapshot["icon"], issued_at=grant.issued_at))
    return FormerProfile(user_id=uid, **public_fields(json.loads(card.fields_json)),
                         avatar_url=avatar_url(uid), achievements=awards)


def work_author(session, uid):
    """Keep historical links for authored work without undoing KKR anonymization."""
    if uid is None:
        return None
    user = session.get(UserORM, uid)
    if not user or user.account_state not in FORMER_STATES:
        return _user_to_ref_dc(user)

    def load():
        from directory import avatar_url

        card = card_for(session, uid)
        if not card:
            return _user_to_ref_dc(user)
        fields = public_fields(json.loads(card.fields_json))
        name = " ".join(fields[k] for k in ("surname", "name", "patronymic") if fields[k])
        return UserRefDC(user_id=uid, display_name=name or "Бывший участник", avatar_url=avatar_url(uid))

    return cached_current("former.work_author", uid, load)
