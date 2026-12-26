# Account archive and retention

The chair and the deputy chairs archive and restore accounts (release 1 policy, `account.archive`/`account.restore` in `access.py`). The legacy DELETE profile command delegates to archive. Transfer the chair first. Archive retains a private assignment snapshot, closes participation/membership intervals and revokes access and refresh tokens. Restore opens new intervals; it does not backdate service. A conflicting master position requires `{block_id, keep_user_id}`. A deputy chair from a previous chair term never returns automatically. Site-wide grants (`scope_kind = "site"`: bot maintainer, broadcast sender) never return with a restore; their owners grant them again ([BOT_API](BOT_API.md)). Archived accounts cannot authenticate or read the working site.

## What directory readers see

Archive creates a **permanent former profile** on the existing `/contacts/{user_id}` URL. The person leaves the active directory, export and registration review list immediately. A signed-in directory reader sees only the name, current photo, Telegram, VK and non-revoked award snapshots. The same restriction applies to editors and to searches of old linked cards. The VK profile link is independent of the authentication identity and bot link. Neither the old URL nor a former card grants access to an account.

The chair, deputies and HR master may edit names and social links with `expected_revision`. The unique `former_contacts.source_user_id` survives cleanup. Restore hides the linked card and reopens the active profile. A later archive refreshes an unedited card and preserves manual corrections. Separate hand-entered cards retain their own participation periods and editor-only phone and email. They have no account ID. Never infer a missing link from names or handles, including for accounts already cleared by older versions.

When the automatic collection is enabled, directory readers can also see a linked
former member's visible badges in their chosen order. The collection endpoint
returns only visible keys and award dates. Cleanup preserves awards and the
hidden selection, discards guide and discovery history, and never recalculates
progress or grants new badges. Unlinked and system accounts have no public collection.

## Three-year cleanup

The cleanup implementation has a fail-closed schema registry. Unknown tables, missing module callbacks and malformed registered JSON stop the entire batch before any account is changed. Report Markdown is preserved verbatim, including report versions. Identity replacement uses exact participant IDs and owned fields; it does not replace matching names, ID substrings or free text. Profile, feedback, history and HereBot modules supply their own typed identity cleanup callbacks. The bot's stage 1 tables (`bot_status`, `bot_errors`) name no account; its callback removes the account's VK link (`bot_links`) and link codes (`bot_link_codes`) and clears `users.bot_link_state`, and `vk_user_id` is blanked in the account's own audit entries like the other private fields. Archive alone keeps the link ([BOT_API](BOT_API.md)). The account's notifications are deleted, and the profile callback deletes its `notification_delivery_events` rows of every channel, the bot's VK queue of stage 3 included; after an archive alone the bot's poll cancels the account's pending VK rows instead of sending them. Of the stage 4 broadcasts, the same HereBot callback deletes the account's rows in `broadcast_recipients` and clears `author_user_id` and `cancelled_by_user_id` in `broadcasts` (the text stays); an archive alone keeps them, and a broadcast already sent still reaches the VK remembered at send. Of the stage 5 console, the callback clears `requested_by_user_id`, `requested_vk_user_id` and `requested_name` of the account's commands in `bot_commands` (the command, its arguments and result stay) and `bot_status.paused_by_user_id` when the pause in force is theirs; an archive alone keeps them. Numeric accounting snapshots, saved versions and historical work remain unchanged.

The report is still available. Run from `backend/` with an explicit database path:

```sh
python scripts/cleanup_accounts.py --database /srv/profkom/data/profkom.db
```

The CLI opens SQLite in read-only mode and does not import startup migrations. `--as-of 2029-10-19T00:00:00+00:00` supports deterministic rehearsal. Eligibility is archived_at plus three calendar years, inclusive; February 29 becomes February 28. Restored accounts are excluded; a later archive starts a new retention period.

`--apply` applies only the database transaction and records discarded, unshared avatar keys in the durable deletion queue. It makes no storage calls. All selected accounts and module callbacks form one transaction; a failure rolls the entire batch back. Repeating it after a successful cleanup is a no-op. The operator selects an explicit database path and rehearses on an isolated backup before scheduling any live run. No schedule is installed by the application.

Cleanup removes credentials, registration, private contacts, notification preferences and restoration data. It retains the selected preset or completed avatar, the former card and historical work. A disabled internal account preserves historical references and cannot be restored. Task authors, comments, submissions and reports link to the former profile. Accounting uses a random participant ID after cleanup. Numeric results and report text stay intact. The pilot PGAS documents, file bytes and settings have their own lifecycle and access rules. Text and names inside documents are preserved.

Object deletion requires an explicit `--delete-pending` invocation, separate from `--apply`. It commits completed keys individually and retries failed keys on a later run. Unused uploads queue both staging and sealed keys. The current legacy bucket avatar stays until replaced. Shared objects and contextual work attachments survive. The command never fetches VK images. Database cleanup cannot erase existing backups or revoke previously public object URLs.

Block archive snapshots keep the proved `scope_block_id` across rename and name reuse. Old snapshots without that proof return `archive_scope_mapping_required` and require explicit role-to-block mapping before restore. Old tenure dates and labels are immutable. `scope_tenures.scope_block_id` is nullable for legacy data; a current roster operation closes an unproved active interval and starts a new proved interval at the operation time. Legacy labels do not grant historical authority over a new block that reuses a name.

Block lifecycle decisions retain their timestamps, state and request identity after
account retention. Typed first/second approver IDs are anonymized alongside other
actor fields. Restoring an account cannot restore membership, scoped role or master
appointment in an archived block; the block's historical material/task ACL remains
subject to the existing active-account and retention checks.
