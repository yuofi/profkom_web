# Profiles, manual achievements and KKR templates

[Product rules](../../docs/product/accounts.md#профиль-фото-и-достижения) ·
[Account cleanup](ACCOUNT_RETENTION.md) · [Schemas](../profile_features_models.py) ·
[Commands and retention callback](../profile_features.py)

All paths below are relative to `/api`. The profile module writes delivery
references in the current transaction. It makes no provider requests.

## Profile editor

GET/PATCH `/profile/me/editor` keeps contact fields and an optional avatar choice in
one transaction. Return `revision` and `fingerprint` from GET in the PATCH
body as `expected_revision` and `expected_fingerprint`. Either mismatch returns
409 `revision_conflict`. This includes changes made through older contact and avatar
APIs. A partial `profile` object accepts the [profile fields](REGISTRATION_DECISIONS.md#вход-и-поля-анкеты).
In particular, `gender` may be omitted. An explicit value must be `female` or
`male`. The [profile form](../../frontend/src/pages/ProfileEditPage/ProfileEditPage.tsx)
requires a choice. The completion prompt skips the editor and service accounts.
An invalid avatar or contact command rolls everything back. Presets and completed owned
avatar files are accepted. Replaced files are retired through the object-deletion queue.
DELETE `/profile/me/avatar-drafts/{id}` can discard only the actor's unused avatar.
It cannot remove somebody else's file or the current bound avatar.

The UI prepares uploads, but applies the avatar only with the profile's common Save.
Discarding or replacing an unused prepared image queues cleanup. Navigation guards cover
contact edits, the avatar choice, upload activity and the separate password form.

GET `/profiles/{id}/activity` is a public-to-approved-members projection of role and
membership intervals. It returns safe team labels, roles and known dates, never private
audit reasons, scores, task content or working links. Imported assignments without an
interval remain explicitly undated. The profile separates current blocks/events from
the chronological history. Read failures remove cached information.

Archived and cleared accounts use the restricted `GET /profiles/{id}/former`
view instead. It shows the selected avatar, name, Telegram, VK and non-revoked
award snapshots. The original profile URL still works. Activity, private notes,
revocation history and new grants are unavailable. See [retention](ACCOUNT_RETENTION.md).

## Directory and export

[Directory queries](../directory.py) restrict contacts to active, unblocked
personal accounts with `in_profcom=true`. No query parameter can widen this
set. The same restriction applies to email lists, export and the legacy
`GET /profile/{id}` contact view. The actor can still read their own profile
through `GET /profile/me`.

The block filter accepts IDs or names and includes current masters even
when they have no ordinary membership. The same selection applies to
the list, filtered search and email queries. Archived blocks are excluded.

`GET /accounts/candidates` returns only `user_id`, `surname`, `name` and
`photo_url`. It includes other active, unblocked personal accounts only for
`account.pick_nonmembers` (chair, deputies, active team leads and deputies).
Ordinary callers see the same people as the directory. A picker result never
substitutes for the target check in the command.

| Operation | Returned data and selection |
| --- | --- |
| `POST /contacts/filter`, `GET /contacts` without `user_id` | `ContactSummary` contains ID, name components, group, block names, Profkom membership and photo. Search terms may match phone, email, Telegram and VK. The POST filter can match funding and gender, including `unspecified`, without returning either field |
| `GET /contacts?user_id=…` | Contact details include location, phone, email, Telegram, VK and funding. Gender is absent. `GET /profile/me` and the owner's editor include it |
| `GET /contacts/emails` | Sorted distinct nonempty email addresses from the selected contacts |
| `POST /contacts/export` | Explicit field selection from `name`, `group_number`, `blocks`, `email`, `tg`, `vk`. Every selected ID must still be a visible Profkom member |

The [export command](../contact_export.py) accepts 1–5000 unique IDs and unique
fields in the requested order. `copy` accepts one column and skips empty values.
`xlsx` keeps the column and row order. An unavailable person rejects the entire
export with 409 `contact_selection_changed`. Block names include blocks led by
the person and exclude archived blocks. Telegram and VK handles are formatted
for copying. Both responses use `private, no-store`. Filtering by gender or
funding can identify a matching person even though the fields are omitted from
the summary and the exported columns.

## Manual achievements

The catalogue has an explicit global/block/event scope and a finite local-icon set.
The central `achievement.manage` policy grants chair/deputies and HR master global
management, plus actual block masters/event heads in their own scopes.
Block archive and season close end the respective local rights. Closing
the event itself while its season is ongoing preserves them. Their deputies
do not acquire this extra permission. Any current manager of the scope may issue
an active award, regardless of who created it. This includes the new master after
a block leadership transfer. Any active approved account may receive the award,
including the author. The service account cannot receive awards.

Each manual issue has a separate grant ID and a frozen title/description/icon/scope
snapshot. Repeated issues are independent. Catalogue editing or archival never changes
past grants. Revocation is versioned, keeps grant/event history and does not affect KKR.
Active awards and safe issue/revocation facts are public to approved members. Service
notes and revocation reasons are visible only to the recipient and current scope award
managers. UserRefs resolve against current account identity. Event JSON stores no names.

## Notification preferences and delivery outside the site

`GET /profile/me/notification-preferences` returns the preference version and
`channels`. The matching PUT sends `expected_revision` and the full preference
set for tracker changes, applications and PGAS. The first VK link turns on VK
for the first two categories only. A later link preserves the saved choice.

VK reports `ready`, `link_required` or `not_connected`. Direct email and Telegram
channels remain `not_connected`. The [UI](../../frontend/src/components/Workspace/NotificationPreferences.tsx)
preserves legacy Telegram flags on save. Forwarding to Telegram is configured
through the bot separately. The [bot contract](BOT_API.md#уведомления-через-бота-этап-3)
describes the queue and final access check. The PGAS category covers archive
entries. [Team review notices](PGAS_PILOT.md#проверка) stay on the site.

## KKR templates

[Template usage](KKR_ACCOUNTING.md#входные-факты-и-шаблоны) is checked in
the final accounting transaction. Template permissions do not grant rights
to view participants or work. The DTO exposes `author` and `updated_by`
as references. The stored editor ID is initialized from the last audit actor,
or the owner if there is no audit history. An anonymized actor stays null.

The retention callback removes personal preferences and delivery events,
clears private grant notes, replaces typed participant references in use
snapshots and preserves numeric values and template versions. Personal
templates whose owner has been cleared remain inaccessible.

## Verification

`tests/test_profile_features.py` exercises real HTTP permissions, versions, snapshots,
rollback, public history, atomic avatar replacement/discard and retention. Frontend
`profile-features.test.tsx` covers preference categories, role privacy, safe template
draft application and cache revocation. The avatar regression checks common Save.
`profile-features.integration.test.tsx` drives the actual profile/award/assessment UI
against a disposable nonce-guarded localhost API with synthetic accounts and storage.

## Automatic collection

Set `ACHIEVEMENT_PILOT=1` on the API and `VITE_ACHIEVEMENT_PILOT=true` at
frontend build time. The API initializes a separate achievement_pilot table.
The manual ledger stays independent. To disable the collection, withdraw the
frontend flag and then the API flag. Keep the table for previously earned badges.

Run `ACHIEVEMENT_PILOT=1 pytest tests/test_achievement_pilot.py` and repeat without
the flag to check that the endpoint is absent.

The API registers [collection routes](../achievement_pilot.py) only while enabled.
The [browser flag](../../frontend/src/utils/api/collection.api.ts) controls the
UI independently. Demo mode outside tests also displays the collection.
Disabling the UI or API does not delete earned badges or existing tickets.
[Account cleanup](ACCOUNT_RETENTION.md#three-year-cleanup) removes reading and
discovery history whenever the table exists, including with the API flag off.
Earned badges, their order and the owner's hidden selection are retained.

`POST /profile/me/collection` awards a badge once, dated at first detection.
A GET or `reorder` cannot grant an award. Reordering requires every currently
visible key exactly once. `hide`, `show` and `pin` only accept earned keys.
`GET /profiles/{user_id}/collection` returns progress, reading and discovery
history to the owner. Other readers receive only visible awards and their dates.
[Linked former profiles](ACCOUNT_RETENTION.md#what-directory-readers-see)
also expose only the saved public selection.

- Closed ordinary tasks with accepted assignments count once per task. The
  thresholds are 1, 50 and 100 completed, or 1 and 25 delegated to another person.
  Feedback tickets do not count as ordinary tasks. Closed `bug` reports by the
  user count separately at 1 and 10, regardless of who closed them.
- Started, non-planned seasons intersecting participation intervals count at
  9 and 12 distinct seasons. Leadership uses activity history. A working
  bot link counts when `bot_link_state` is `ok`.
- Guide actions require one of the configured published guides and current
  reading access. Completing the introductory tour also marks the site guide.
  Reading, discovery and the browser time zone are user-reported. No privileges
  or accounting points depend on them.

`POST /profile/me/collection/ideas` submits `title`, `body` and a UUID `token`.
The 100-character title and 2,000-character description limits also apply
to pending idea edits through `PATCH /feedback/{report_id}`.
It can save a pending suggestion before the queue exists. Provision the private
IT queue with `support.provision_ideas_queue(service_id)` using an active service
account. An active IT block is required. Its master owns the queue, with
the chair as fallback. The command records a
separate binding and refuses an occupied key or alias. Repeating it on a valid
binding returns the existing queue ID. For staff access, retries, assignment
settings and visibility see [feedback queues](../../docs/architecture/tracker.md#обращения-и-предложения-ачивок).

[Directory tests](../tests/test_v13_directory.py) ·
[Export and gender](../tests/test_contact_export.py) ·
[Collection tests](../tests/test_achievement_pilot.py) ·
[Visibility and routing](../tests/test_website_support.py)
