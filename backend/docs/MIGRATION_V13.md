# Rehearsing API 1.3 migration

This procedure is for an installation that still needs the old API 1.3
identity and storage mapping. A new or already migrated installation follows
the [normal setup](../README.md). Use synthetic data for local rehearsals.
Treat copies, candidate mappings, reports and reviews as private. Keep them
outside Git, logs and chat. The candidate can contain personal identifiers
even when it contains no credentials.

Use [SQLite's backup API](../../DEPLOY.md#3-подготовить-резервную-копию-и-откат)
to create a consistent copy. With `SQLITE_JOURNAL_MODE=WAL`, committed data
can remain in `-wal` after an interruption. Keep the original and record its
SHA-256. Use **distinct absolute paths** for the database, mapping, review
and each report. Import-time schema changes are additive. Duplicate
planned/current seasons, role assignments, contributions or final reports
can prevent integrity indexes from being installed. Resolve the cause on
a copy before retrying.

```sh
cd backend
python scripts/migrate_v13.py --database /absolute/copy.db --report /absolute/dry-run.json
python scripts/mapping_candidate.py --database /absolute/copy.db --out /absolute/ids.json --review /absolute/review.json
```

Review and correct the candidate before applying it to the disposable copy.
Keep distinct reports for each run.

```sh
python scripts/migrate_v13.py --database /absolute/copy.db --apply --mapping /absolute/ids.json --report /absolute/mapped.json
python scripts/migrate_v13.py --database /absolute/copy.db --apply --mapping /absolute/ids.json --report /absolute/repeated.json
```

- [Dry run](../scripts/migrate_v13.py) and [candidate generation](../scripts/mapping_candidate.py)
  open SQLite with `mode=ro` without importing the app. A WAL database may
  still acquire empty `-wal` and `-shm` files. Compare `source_sha256` with the
  hash of the copy before the script ran. If `source_wal_bytes` is nonzero,
  that hash covers only part of the database. Start from a backup-API copy.
- Dry run with `--mapping` reports the supplied `mapping_fields`. It does
  not execute the validation inside `apply_mapping`. Rehearse `--apply`
  on the disposable copy. It imports the application, runs startup
  migrations and then applies the supplied mapping.
- Compare `before.integrity` and `after.integrity` (both `ok`), table counts,
  stable IDs and `unresolved` on both runs. Check original text hashes and
  accounting separately. The report does not include per-document hashes.
  A repeated mapping can add its audit record. Rollback restores the whole
  backup and matching application version.

## The report

- `unresolved` — what the operator still has to map or accept, by IDs. After apply it is the current state of the database, so a later mapping shows up in it (A-DIR-17); `initial_report` keeps what the first apply found, with its time. The dry-run computes the same sections from the schema of the old site.
  - `chair_missing`, `legacy_super_user_ids`, `legacy_admin_ids`: map `chair_user_id`.
  - `hr_block_missing`, `hr_block_candidates`: map `hr_block_id`.
  - `vk_only`: accounts without a password and without a VK identity, with the VK ID their saved link or `vk_<id>@vk.com` address names and the evidence. `vk_id_shared`: a VK ID named by more than one account.
  - `email_case_groups`: accounts whose addresses differ only in case. The unique index on `lower(email)` is installed on the first start without such pairs.
  - `unmapped_blocks`: blocks without a master, with the legacy master string and the accounts of that name.
  - `incomplete_user_ids`: `users` rows without contacts; they become `pending` and get no participation interval.
  - `ambiguous_vk_copy`: accounts with signs of the old VK login whose photo is the bucket object. The old VK login copied the VK photo there, an own upload looks the same.
  - `without_documented_participation`: approved accounts whose participation is only observed from the migration.
- `applied_mapping` — the supplied mapping for this run with category reasons
  removed. Participation dates, category values and community URLs can still
  appear. The full mapping is recorded in the migration audit.
- `categories` — the categories by the rule below (dry-run: the plan).
- `guides` — blocks with an own guide and blocks with a placeholder.
- `schema` — columns and indexes missing after apply. The dry run does not include this section. Require no remaining schema gaps before switching.
- `migrations` — what each step recorded when it ran.

Open the site only when `unresolved` is empty or its rest is accepted by the owner. The following exceptions were specific to release 1 and need a fresh decision for a different installation. The owner accepted `unmapped_blocks` (masters, deputies and HR curators are assigned by hand after the release, УВ-1), `without_documented_participation` (tenure is not invented, decision 36) and `ambiguous_vk_copy` as far as the operator does not reset photos (decision 34).

## The mapping

Use this example only to check the shape. Replace every synthetic ID with a reviewed value and omit inapplicable keys.

```json
{
  "chair_user_id": 123,
  "deputy_chair_user_ids": [456],
  "hr_block_id": "stable-block-uuid-from-the-first-report",
  "block_masters": [{"block_id": "stable-block-uuid", "user_id": 789}],
  "block_communities": [{"block_id": "stable-block-uuid", "community_url": "https://vk.com/example"}],
  "vk_identities": [{"vk_user_id": "123456", "user_id": 123}],
  "participation_intervals": [{"user_id": 123, "started_at": "2026-01-01T00:00:00Z", "ended_at": null}],
  "categories": [{"user_id": 123, "category": "junior", "reason": "Joined this season"}],
  "reset_avatars": [123]
}
```

The candidate proposes a chair if the previous system had only one
`super_user` and there is no chair, a single matching HR block if missing,
and unambiguous VK identifiers saved by the old login for accounts without
a password. Check ownership before use. Review accounts without a VK ID,
shared or conflicting VK IDs and pending registrations individually.

- Confirm the chair before setting deputies. An existing different chair
  requires the normal transfer command. `hr_block_id` selects one HR block.
  `block_masters` uses stable block and active user IDs. `pgas_admin` remains
  independent of these roles.
- `block_communities` accepts an existing block ID and an explicit HTTPS
  address on `vk.com` or `vk.ru` with a path, no credentials, query or
  fragment. The script refreshes placeholder materials after mapping.
- `vk_identities` requires a positive numeric VK ID. A pending account is
  eligible, a banned, archived or purged account is ineligible. A conflicting
  link aborts the mapping. Never infer ownership from a name or email.
- A newly observed approved account and its current memberships count from
  migration onward (`memberships.observed_since`, unknown `joined_at`).
  A pending account's roster row counts from approval. Earlier tenure
  requires documented `participation_intervals`. An end date must follow
  the start. Identical intervals are skipped. Overlaps are refused except
  when moving the start of the single open, migration-observed interval earlier.

A VK login whose VK ID a current account names in its saved link, while no account holds that identity, answers 409 (`vk_link_required`) and creates no second account until the identity is mapped. A VK ID that no account names signs in as a new pending application, as before.

Approved accounts receiving the newly added category column default move
to `activist` with an audit record. Other accounts stay `junior`. Memberships
on a confirmed roster become `member`. Pending rows stay `junior`. A manual
`categories` item requires `junior` or `activist` and a nonblank reason.

`reset_avatars` clears the saved photo link and detaches an adopted file with
the same old storage key. A different selected file stays in place. The
storage object is retained.

[Initial setup](../scripts/preset_db.py) can create one chair only on an
empty installation with configured `ADMIN_NAME` and `ADMIN_PASSWORD`
(minimum 12 characters). It preserves existing accounts, passwords and
guide contents. Map an existing initial chair by ID.

Check original guide IDs and texts, [material mapping](MATERIALS.md#старые-идентификаторы-и-скрытые-объекты),
PGAS references, adopted photos and frozen categories, rosters and bonus
recipients in closed summaries. Run [local regression and HTTP checks](../TESTING.md)
against synthetic data, including `/session` capabilities and object access.
Use mocks for storage and VK. Real provider checks and rollout require
separate authorization. See also [account retention](ACCOUNT_RETENTION.md).

## Order for the database of 6eb9dea

1. Stop the old API, back up the database with the backup API, record its SHA-256.
2. Generate and review the dry run, candidate and review file on the copy.
3. Apply the reviewed mapping twice and compare the reports.
4. Rehearse the link repair, adoption and sealing steps below, each with a read-only check first.
5. Check `unresolved` and `schema`. Switching the API and touching real storage require a separate release decision.

## Перенос прежних ссылок

Сначала завершите сопоставление базы. На одноразовой копии из `backend/`
проверьте [ремонт ссылок](../scripts/repair_storage_links.py) и затем
[перенос загрузок](../scripts/adopt_legacy_files.py). Для каждого скрипта
сначала запустите команду без `--apply`. После проверки счётчиков добавьте
`--apply` к этой же команде. Убедитесь повторным запуском, что не осталось
новых замен. Оба скрипта работают с БД без запросов к хранилищу.

```sh
python scripts/repair_storage_links.py --database /absolute/copy.db
python scripts/adopt_legacy_files.py --database /absolute/copy.db
```

- Ремонт возвращает ссылкам на собственные завершённые вложения материалов
  вид `file:<id>` и убирает подпись у прежних публичных загрузок. При
  обычном сохранении [адаптер](../legacy_files.py) также узнаёт собственный
  адрес `/api/files/<id>/content`. Новую ссылку в бакет, которой не было
  в опубликованном тексте, добавлять нельзя. Компилятор журнала проверяет
  JSON отдельно.
- Перенос обрабатывает старые URL аватаров, общего архива ПГАС, материалов
  и их гайдов. Создаётся завершённая файловая запись с исходным
  `storage_key`, без копирования объекта. Её размер в БД равен нулю,
  тип выводится по расширению. Для аватара заполняется
  `profile_metadata.avatar_file_id`, остальные ссылки заменяются на
  `file:<id>`. Ключи `private/`, `sealed/` и неизвестные ключи только
  подсчитываются. Их нельзя автоматически считать публичными.
- Замена URL в БД сама не отзывает доступ по прежним публичным адресам.
  Режим доступа хранилища проверяется отдельно в рамках разрешённой
  поставки.

## Completed files cutover

Uploads use `private/file_id` only as staging. Served bytes are create-only
`sealed/file_id` objects. Before opening an upgraded installation, stop the old
API and seal all completed records with `scripts/seal_completed_files.py`.
This avoids leaving old publications mutable until their first new read.

`python scripts/seal_completed_files.py --database /explicit/copy.db` is a
read-only count and quick check. It skips application import, schema writes
and storage calls. Rehearse apply against synthetic data/storage first. With separately
approved target environment and backups, `--apply` seals completed objects.
Each verified record is committed separately. Failures abort visibly
and a retry preserves already sealed objects. The dry run counts all completed
records. Apply skips adopted records with `storage_key` and counts checked
records, including those already sealed. Verify
conditional PutObject support before cutover. File IDs and SQLite schema stay
unchanged. Lazy sealing on read remains a compatibility fallback. It cannot
recover a historical overwrite before the first seal. Previously issued URLs
retain their provider TTL. The upgraded file API never reuses them.

Running against real storage/data is a separate approved operator action. This
project's local checks exercise only the synthetic database and storage doubles.

## Regression checks

[Source schema and mapping](../tests/test_v13_migration_6eb9dea.py) ·
[Concurrency](../tests/test_v13_migration_concurrency.py) ·
[Link repair](../tests/test_storage_links.py) ·
[Adoption](../tests/test_file_delivery.py) ·
[Sealing](../tests/test_file_seal_cutover.py) ·
[File access](FILES.md)
