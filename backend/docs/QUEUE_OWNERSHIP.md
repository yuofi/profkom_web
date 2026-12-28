# Team queue ownership

[Product rules](../../docs/product/tracker.md#очереди-и-доступ) ·
[Queue permissions](../task_queues.py) · [Recovery](../queue_ownership.py) ·
[Logical deletion](QUEUE_DELETION.md)

## Initial and explicit ownership

The same team leads own the default queue and every additional queue for that
team, including private ones. Creating a queue grants no separate ownership.

| Scope | Owners |
| --- | --- |
| `block` | Current block master |
| `event` | All principals assigned `event_leader` for this event |
| `subevent` | All principals assigned `subevent_leader` for this subevent |
| `chair` | Current chair |

The server resolves the set through `queue_ownership.owner_ids`. Each owner
can access a private team queue, manage access requests and receive request
notifications. [Task access](../tracker_collaboration.py) and the
[fallback for an unavailable task author](../tracker.py) also use the full set.
A deputy, parent event lead or former master may have separate access.
None of these roles alone makes them an owner.

When a requester becomes an owner, the pending access request is cancelled
in the ownership transaction, including when a second principal joins.
The cancellation increments the request revision and creates no personal grant.
Previously approved grants remain independent of ownership.

For a readable queue, `owners` lists all current owners in ascending user ID
order. The API's `owner` and the stored `TaskQueue.owner_user_id` represent
the first entry for compatibility. A change to another principal can alter the
set without changing the representative. Locked catalogue rows omit these fields.

`POST /api/task-queues` uses `_default_owner`, as does automatic creation of
the default queue. Explicit creation without a candidate fails with 422
`queue_owner_required`. On creation and on `PATCH /api/task-queues/{queue_id}`,
an optional `owner_user_id` must already be a team owner. Selecting an unrelated
person fails with 422 `queue_owner_managed`. The service account may operate
the queue but cannot own it.

Only a legacy independent queue (`scope_kind=queue`) allows manual transfer
through PATCH with `expected_revision` and `owner_user_id`. The owner or
service account can assign an active eligible person. The transfer records the
actor and `automatic=false` in the audit. Control and support queues have
their own management commands.

## Choosing a successor

Candidates must be active, unblocked human accounts. A new team principal
replaces the former owner even if the latter remains a team member or still
has a personal grant. Changing private visibility leaves the owners intact.

1. Use the team's current principals. An archived block can keep its own
   master for historical queues. An independent queue keeps its eligible owner.
2. With no eligible principal, use the master of a non-archived `is_hr` block,
   considering such blocks in name order.
3. If there is no eligible HR master, use the current chair.
4. With no candidate, clear `owner_user_id`. The readable projection has
   `owners: []`, `owner: null` and `owner_unavailable: true`. A later appointment
   resolves the vacancy. Former owners keep only independently granted access.

For the [connected support queues](../support.py) `WEBSUPPORT` and
`ACHIEVEMENTS`, use the master of the active block named exactly `IT`,
then the chair. The owner has staff access to both queues for the duration
of the appointment. The configured support block still determines its own
staff and who may delegate staff access. With neither eligible owner,
connecting support fails with `support_owner_required`. Existing inboxes
hold new feedback pending until a successor is available for the retry worker.

## Atomicity and history

`queue_ownership.install_hooks()` is installed after normal database startup
migrations. It marks ORM account/membership/role/leadership/scope changes, including
ORM bulk UPDATE/DELETE, and reconciles only at the actual outer Session commit.
Nested domain `_SessionLease.commit()` calls merely flush and cannot transfer a
queue halfway through archive. Final flush and identity expiration make current
ACL checks observe the same transaction, including bulk commands that deliberately
did not synchronize their ORM identity map.

The check includes queues of the affected scopes and accounts, including
non-representative event leads and both support queues. Changes to global
candidates, HR status, block archival, support configuration or staff, and
bulk updates can require a full scan. Material and site grants alone do not
affect ownership.

An automatic change of the stored representative, including clearing it,
increments the queue revision once and creates a private AuditLog record
containing IDs, the automatic marker and recovery tier.
The real triggering actor is used when available; actor ID 0 represents a system
startup repair. The session access_revision fingerprints the queue representative, revision
and full set of event and subevent principals. A change to a second leader also
invalidates private caches. Membership,
roles, grants, task workflow, roster, private inputs, KKR, dates, contributions and
immutable summaries are not changed by recovery. Any failure rolls back the owner,
audit and triggering account/membership command together.

`reconcile_existing()` performs one idempotent startup reconciliation of existing
queues after schema migration. It does not infer historical dates or
actors. GET handlers only project current availability and never repair or write
ownership. Out-of-band raw SQL should use the normal domain commands or an explicit
repair during a separately authorized maintenance operation; it is not silently
repaired on a subsequent GET.

[Ownership tests](../tests/test_queue_ownership.py) cover master replacement,
private queues, missing successors, archived HR blocks, rollback, bulk updates
and read-only GETs. [API tests](../tests/test_tracker_iteration.py) cover
attempts to assign an unrelated owner. [Deletion tests](../tests/test_queue_deletion.py) verify that
the remaining requests and grants can still be managed after removal.
