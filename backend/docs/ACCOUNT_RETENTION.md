# Account archive and retention

[Account lifecycle](../../docs/product/accounts.md#архив-и-восстановление) ·
[Commands](../accounts.py) · [Cleanup](../account_cleanup.py)

## Archive and restore

The chair and deputies have `account.archive` and `account.restore`. The server
also checks the target. An active chair must transfer office first. Only the chair
may archive a deputy chair. Both may restore a former deputy as an activist.
Use the archive row's `restore_account` capability to show the action.

- `POST /api/accounts/{id}/archive` requires a reason. The legacy profile
  deletion command also archives the account. The transaction saves a private
  snapshot, closes membership and participation intervals, removes current
  appointments, withdraws pending block applications and cancels open queue
  requests. The account loses its sessions and cannot sign in.
- `POST /api/accounts/{id}/restore` takes `{}`. Legacy empty arrays in
  `master_conflicts` and `block_scope_mappings` are accepted. Nonempty lists
  fail validation. A restored user receives the activist category, their
  original Profkom membership and ban flags and a new participation interval.
  Clients must sign in again.
- Snapshots never reassign leadership, deputies, block or event membership,
  material editing, [bot maintenance or broadcast grants](BOT_API.md).
  HR assignments, PGAS administration, support staff access, queue membership,
  task grants and pending mentions are removed on archive and checked again
  upon restoration, along with block, event and site roles. Frozen report
  editors and readers from before restoration retain historical attribution
  only. Watchers and assignees leave the public
  roster. The assignment ledger, scores and past approval decisions remain.
  If a legacy independent queue still lists an archived owner, the server
  reconciles ownership before making that account eligible again.
  Other bases of access (such as the user's own support ticket) still apply.
- Repeating archive on an archived account preserves the original archive date.
  Cleanup is irreversible. Attempting to restore a cleared account returns 409.

## Temporary password

`POST /api/accounts/{id}/temporary-password` requires `account.reset_password`
(chair or deputy). Neither the chair nor a deputy may receive a temporary
password, including from the chair (403). Archived and service accounts are
unavailable (404). The server checks permissions before computing the hash
and rechecks the actor and target before saving it.

The response contains `user_id`, `email` and a one-time display of
`temporary_password`. Keep the response out of logs and reports. The audit
records only the reset. The previous password and sessions stop working.
For an active account `GET /api/session` returns `password_change_required`
and an empty capabilities list. Working routes return 403 until the password
is changed. The user can sign out or use `POST /api/auth/change-password`
with the current and new passwords. Success clears the flag and ends all
sessions. A VK-only user with `has_password: false` can set their first
password without an old password.

## What directory readers see

Archive creates a **permanent former profile** on the existing `/contacts/{user_id}` URL. The person leaves the active directory, export and registration review list immediately. A signed-in directory reader sees only the name, current photo, Telegram, VK and non-revoked award snapshots. The same restriction applies to editors and to searches of old linked cards. The VK profile link is independent of the authentication identity and bot link. Neither the old URL nor a former card grants access to an account.

The chair, deputies and HR master may edit names and social links with `expected_revision`. The unique `former_contacts.source_user_id` survives cleanup. Restore hides the linked card and reopens the active profile. A later archive refreshes an unedited card and preserves manual corrections. Separate hand-entered cards retain their own participation periods and editor-only phone and email. They have no account ID. Never infer a missing link from names or handles, including for accounts already cleared by older versions.

When the automatic collection is enabled, directory readers can also see a linked
former member's visible badges in their chosen order. The collection endpoint
returns only visible keys and award dates. Whenever the collection table exists, cleanup preserves awards and the
hidden selection, discards guide and discovery history, and never recalculates
progress or grants new badges. Unlinked and system accounts have no public collection.

## Three-year cleanup

Eligibility begins three calendar years after the archive timestamp, inclusive.
February 29 becomes February 28. Restoring an account interrupts the countdown.
A later archive starts a new period. The application installs no schedule.

The [retention policy](../account_cleanup.py) checks tables **registered in SQLAlchemy
metadata**, callbacks and registered JSON fields. Missing policies or malformed
registered JSON stop the batch. Typed identities are replaced by exact ID. Free
text, matching substrings and Markdown report versions are preserved.

| Data | Result of cleanup |
| --- | --- |
| Account | Credentials, registration, private contacts, notification preferences, notifications, delivery events and restore data are removed. A disabled record remains for historical references |
| Work | Numeric results, versions and report text remain. Accounting uses a random participant ID. Authors of tasks, comments, submissions and reports still link to former profiles |
| Support | The account link, reply contact, diagnostics, screenshots, staff assignment and internal note author ID are cleared. Titles, descriptions and note text remain |
| [PGAS documents](PGAS_PILOT.md) | Archive entries, signed files, settings, approval history, saved names and rosters have their own lifecycle |
| [HereBot](BOT_API.md) | VK links, codes and recipient rows are removed. Bot state, the account's own audited VK ID, broadcast authors, cancellation users, console request identities and current pause actor are cleared. Broadcast text, command arguments and results remain |
| Avatar | The chosen preset or completed avatar survives. Discarded unshared uploads go to the object-deletion queue |

Archive alone preserves the VK link. Pending VK deliveries to an archived
account are cancelled at poll time. A broadcast already sent uses the recipient
remembered at send time.

The `achievement_pilot` model is registered for cleanup when its table exists
even with the API flag off. This leaves public pilot routes disabled and does
not create a pilot table on an installation that never enabled the feature.

## Report, database changes and object deletion

**The report and application result contain account IDs.** Do not paste raw
output into logs, Git, tickets or chat. Share aggregate counts only. For a
local rehearsal from `backend/`, use an existing disposable SQLite database
with synthetic data and an absolute path. In Bash or Zsh, print only the count
or the schema warning.

```bash
set -o pipefail
python scripts/cleanup_accounts.py --database "${SYNTHETIC_DB:?set an absolute path}" \
  | python -c '
import json, sys
report = json.load(sys.stdin)
print(report.get("schema") or len(report["eligible_user_ids"]))
'
```

The CLI opens SQLite in read-only mode and does not import startup migrations. `--as-of 2029-10-19T00:00:00+00:00` supports deterministic rehearsal. The report returns `schema: not_migrated` if there is no archive table.

`--apply` applies only the database transaction and records discarded, unshared avatar keys in the durable deletion queue. It makes no storage calls. All selected accounts and module callbacks form one transaction. A failure rolls the entire batch back. Repeating it after a successful cleanup is a no-op.

Object deletion requires an explicit `--delete-pending` invocation, separate from `--apply`. It commits completed keys individually and retries failed keys on a later run. Unused uploads queue both staging and sealed keys. The current legacy bucket avatar stays until replaced. Shared objects and contextual work attachments survive. The command never fetches VK images. Database cleanup cannot erase existing backups or revoke previously public object URLs.

## Historical block access

Block archive snapshots keep the proved `scope_block_id` across rename and name reuse. Restoring an account never replays old roles, including those without a proved block ID. Old tenure dates and labels are immutable. `scope_tenures.scope_block_id` is nullable for legacy data. A current roster operation closes an unproved active interval and starts a new proved interval at the operation time. Legacy labels do not grant historical authority over a new block that reuses a name.

Block lifecycle decisions retain their timestamps, state and request identity after
account retention. Typed first/second approver IDs are anonymized alongside other
actor fields. Restoring an account cannot restore membership, scoped role or master
appointment in an archived block. The archive transaction removes the account
from the retained task and guide access roster. The historical membership
interval remains available to the archived block card.

## Verification

[Chair and historical role snapshots](../tests/test_archive_restore_release.py) ·
[Private work after restore](../tests/test_queue_request_archive.py) ·
[Temporary passwords](../tests/test_admin_cabinet.py) ·
[Concurrent permission changes](../tests/test_password_own_transaction.py) ·
[Boundaries, CLI and storage retries](../tests/test_v13_accounts.py) ·
[Retention callbacks](../tests/test_retention_release_criteria.py) ·
[Former profiles and PGAS](../tests/test_former_profiles.py) ·
[Collection enabled](../tests/test_achievement_pilot.py)
