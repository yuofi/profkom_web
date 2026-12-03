"""One pass over active, VK-verified profiles without a manually selected avatar."""

import argparse
from collections import Counter
import json
import sys
import time


def candidates():
    from database import db, ExternalIdentityORM, UserORM
    from vk_avatar import import_slot

    with db.atomic(write=False), db._session() as session:
        rows = session.query(UserORM.user_id, ExternalIdentityORM.subject).join(
            ExternalIdentityORM, ExternalIdentityORM.user_id == UserORM.user_id,
        ).filter(
            UserORM.account_state == "active", UserORM.banned.is_(False), UserORM.is_service.is_(False),
            ExternalIdentityORM.vk_avatar_import_attempted_at.is_(None), ExternalIdentityORM.subject.like("vk:%"),
        ).order_by(UserORM.user_id)
        return [(uid, subject) for uid, subject in rows if import_slot(session, uid, subject)[0]]


def main():
    from settings import settings
    from vk_avatar import import_avatar

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Claim and process each eligible profile once")
    parser.add_argument("--token-stdin", action="store_true", help="Use a VK API key from standard input for this invocation")
    args = parser.parse_args()
    if args.apply:
        token = sys.stdin.readline(8192).strip() if args.token_stdin else settings.VK_AVATAR_API_TOKEN.strip()
        if not token:
            parser.error("A VK API key is required for --apply")
        # A temporary key is visible only to this batch process.
        settings.VK_AVATAR_API_TOKEN = token
    profiles = candidates()
    result = Counter()
    if args.apply:
        next_request = time.monotonic()
        for uid, subject in profiles:
            time.sleep(max(0, next_request - time.monotonic()))
            next_request = time.monotonic() + 0.4
            result[import_avatar(uid, subject)] += 1
    print(json.dumps({"eligible": len(profiles), "applied": args.apply, "results": result,
                      "remaining_eligible": len(candidates()) if args.apply else len(profiles)}))


if __name__ == "__main__":
    main()
