# Profiles, manual achievements and KKR templates

`profile_features_models.py` registers additive tables before `Base.metadata.create_all`.
`profile_features.py` owns the HTTP commands and `anonymize(session, uid, old_pid, new_pid)`
retention callback. It never dispatches external messages or provider requests.

## Profile editor

GET/PATCH `/profile/me/editor` keeps contact fields and an optional avatar choice in
one request transaction. The expected revision and fingerprint both protect the saved
baseline, including changes made through compatible older contact/avatar APIs. An
invalid avatar or contact command rolls everything back. Presets and completed owned
avatar files are accepted; replaced files are retired through the object-deletion queue.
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

## Manual achievements

The catalogue has an explicit global/block/event scope and a finite local-icon set.
The central `achievement.manage` policy grants chair/deputies and HR master global
management, plus actual block masters/event heads in their own scopes. Their deputies
do not acquire this extra permission. Any current manager of the scope may issue
an active award, regardless of who created it. This includes the new master after
a block leadership transfer. Any active approved account may receive the award,
including the author. The service account cannot receive awards.

Each manual issue has a separate grant ID and a frozen title/description/icon/scope
snapshot. Repeated issues are independent. Catalogue editing or archival never changes
past grants. Revocation is versioned, keeps grant/event history and does not affect KKR.
Active awards and safe issue/revocation facts are public to approved members. Service
notes and revocation reasons are visible only to the recipient and current scope award
managers. UserRefs resolve against current account identity; event JSON stores no names.

## Notification preferences and delivery outside the site

The owner stores an independent email/Telegram/VK choice for tracker changes, new or
approved applications, and PGAS documents. Defaults are all off; the first VK link of an
account through the bot turns VK on for tracker and applications (owner, 2026-11-04). PUT
requires the saved preference revision. GET and PUT also answer `channels`: email and
Telegram are `not_connected`, VK is `ready`, `link_required` or `not_connected` (see
[BOT_API](BOT_API.md), stage 3).

`collect_delivery_event(session, recipient, kind, payload, event_key)` receives already
authorized internal recipients. It stores only source kind/ID, channel/category/key and
state, deduplicated by recipient+event key+channel. No titles, message bodies, addresses,
provider credentials or task data are copied. Notifications emitted through
`notifications.emit` call it in the same transaction. Other owning modules call the same
helper for their events. Email and Telegram rows stay `not_connected`: no sender is
installed for them, and a future adapter must call `delivery_event_allowed` immediately
before attempting delivery. With the HereBot integration on the VK row is the bot's queue
(`pending` while the recipient's VK takes the community's messages, no row otherwise); the
bot's poll rechecks the account, the preference and the bell's access for each recipient at
hand-out and builds the text from the bell's own wording ([BOT_API](BOT_API.md),
«Уведомления через бота»).

## KKR templates

Personal templates remain owner-only; team templates use current original KKR scope
permissions. They never grant access to a team, assignment, recipient or private field.
Values include a work title/description, hours, evaluation and the KKR criteria flags
(`database.KKR_CRITERIA_TABLE`). The DTO and prepare answer exactly the table's keys
(`profile_features.template_values`): a stored template that lacks one reads it as false,
and a key the table does not name is dropped.
GET/list, versioned edit/archive, copying and prepare all preserve ownership/scope.
The DTO names `author` (`owner_user_id`) and `updated_by` (`updated_by_user_id`, set on
create and every PATCH) as user refs; there is no creation date in it. The column is
added idempotently at startup and backfilled from the latest template audit actor, or
the owner when a template has no audit row; an anonymized actor leaves it NULL.

Prepare only copies values to the current editor; dates, recipients and correction
reasons stay under user control. Assignment preparation changes only hours/evaluation,
never public task text/status. Saving still uses normal merit/assessment commands and
their complete existing validations, dates, season rules and self-rating restrictions.

The optional `template_selection: {template_id, revision}` accompanies the final save.
`capture_template_use(session, actor, selection, target_kind, target_id, actual_values)`
rechecks template visibility, archive state, revision and target scope inside that same
transaction. It stores the frozen template version/values and actual saved values in
`kkr_template_uses`. A stale/inaccessible/foreign-team template rolls back the complete
command. Later template edits cannot recalculate or rewrite the saved work. Closed
season corrections use the same callback through their owning correction service.

Such a refusal names the template, not the record, so the client can offer the same
save without `template_selection`: `template_unavailable` (404, missing or no longer
visible), `template_archived` (409), `template_changed` (409, edited after prepare) and
`template_scope_mismatch` (422). Prepare itself keeps the template's own 404 and
`revision_conflict`. Pickers offer only templates the target scope accepts: personal,
global, the same team, and for a subevent also its event.

Retention nulls explicit actor/owner/grantee identity fields, transfers grant participant
identity, removes personal preferences/delivery state and leaves personal templates
personal even after their owner is gone. Known recipient ID slots in use snapshots are
anonymized precisely; numeric values and template version snapshots remain intact.

## Verification

`tests/test_profile_features.py` exercises real HTTP permissions, versions, snapshots,
rollback, public history, atomic avatar replacement/discard and retention. Frontend
`profile-features.test.tsx` covers preference categories, role privacy, safe template
draft application and cache revocation; the avatar regression checks common Save.
`profile-features.integration.test.tsx` drives the actual profile/award/assessment UI
against a disposable nonce-guarded localhost API with synthetic accounts and storage.

## Automatic collection

Set `ACHIEVEMENT_PILOT=1` on the API and `VITE_ACHIEVEMENT_PILOT=true` at
frontend build time. The API initializes a separate achievement_pilot table.
The manual ledger stays independent. To disable the collection, withdraw the
frontend flag and then the API flag. Keep the table for previously earned badges.

Run `ACHIEVEMENT_PILOT=1 pytest tests/test_achievement_pilot.py` and repeat without
the flag to check that the endpoint is absent.

POST /profile/me/collection refreshes the caller's one-time automatic awards on
entry, profile visits and guide or discovery actions. The pilot dates awards at
first detection. It counts distinct closed ordinary tasks with accepted assignments
(1/50/100 completed, 1/25 delegated to other people), closed bug tickets (1/10),
distinct started seasons intersecting participation intervals (9/12), current or
historical leadership, the VK link and three general guides. The pilot recognises
the three published material IDs and checks reader access independently of ownership. Guide completion,
discovery and browser time zone are user-reported. No privileges or points depend on them.

GET /profiles/{user_id}/collection applies the directory ACL. Others receive only
visible earned badges. The shelf shows the first ten. The full view also keeps
the separate manual grants, history and management. POST /profile/me/collection/ideas
uses the rate-limited feedback outbox and a UUID retry key. Only this endpoint
sets the stored kind `achievement`. The [Ачивка] prefix is a display label.
Public /feedback still accepts only bug and feature. Each channel retries only
when its own queue is connected. Existing tickets and their addresses stay put.

Provision the private IT queue once with `support.provision_ideas_queue(service_id)`
using the active service account. It records a separate binding in support_config
(2 for ACHIEVEMENTS, 1 for WEBSUPPORT) and refuses an occupied key or alias.
Both queues retain the support staff access checks. Set
`ACHIEVEMENT_IDEAS_ASSIGNEE_USER_ID` to an active member of that staff for ideas.
`SUPPORT_DEFAULT_ASSIGNEE_USER_ID` only handles website reports. Both assignments
require an active service account. The personal list includes both queues, while
the staff /support/reports list covers website feedback only.
