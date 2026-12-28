# VK avatar import

[Sign-in and registration](REGISTRATION_DECISIONS.md#вход-и-поля-анкеты) ·
[Profile editor](PROFILE_FEATURES.md#profile-editor) · [Private files](FILES.md)

## Eligible sign-in

On the first eligible VK login after registration is approved, try to import the
photo for an account without an avatar or to replace an automatically imported
VK thumbnail with a larger rendition. Preserve manually uploaded photos, selected
presets (including an explicitly chosen default) and legacy photos chosen outside
this importer. Pending and rejected applications do not import.

`POST /api/auth/browser/vk` passes the access token to
[`verified_identity`](../vk_auth.py). VK ID checks it for the configured
application. Verify the subject from that response before looking up an account.
Unverified ID-token fields do not establish identity. [`main._vk_sign_in`](../main.py)
commits identity, registration and session changes and then schedules
`vk_avatar.import_avatar` as a response background task. The photo lookup uses
`users.get` with that verified VK subject and prefers `photo_max_orig`, then ranked
`photo_max_size.sizes` and other larger profile-photo fields. The optional
`VK_AVATAR_API_TOKEN` is a backend-only VK API key. Without it, the importer can
try the just-verified VK ID token when VK ID supplied an avatar URL. Tokens and
provider URLs are not stored or logged. The auth response does not wait for any
photo I/O, and the lookup does not participate in authentication. The
`external_identities.vk_avatar_import_attempted_at` column claims the attempt before I/O, so a
later login will not re-import a failed, removed or replaced photo.

## Source and limits

The [downloader](../vk_avatar.py) requires HTTPS on port 443 on an allowlisted VK CDN domain, rejects
redirects and non-public DNS answers, pins the selected IP and still verifies the
TLS hostname. Provider query signatures are preserved. Downloads have a 2-second
socket timeout, a 5-second read deadline and a 3 MiB limit. DNS uses the operating
system resolver. Only JPEG, PNG and WebP with matching signatures are accepted.
The dedicated S3 client has 2-second connect and 3-second read timeouts, one attempt.
At most two imports run per worker, with duplicate work for the same user suppressed.
The importer tries at most two larger URLs and reads the dimensions from the image
headers. To upgrade a stored thumbnail, the new image's shorter edge must exceed
the current one and be at least 128 px. Keep a saved thumbnail when no such image
is available. A new profile falls back to the VK ID avatar.

## Concurrent changes and storage

No network I/O holds a database transaction. The importer rechecks the same verified
identity, eligible account state and unchanged avatar selection before recording the
upload and again before attaching it. A manual choice during the transfer wins.
The file is written create-only to `sealed/<file_id>`, with a normal owned avatar
`FileRecordORM` and `ProfileMetadataORM.avatar_file_id`. Reads retain the ordinary
[private file policy](FILES.md#выдача-range-и-отзыв) at `/api/files/<id>/content`. A pending account does not gain new
file-reading rights. Browser/profile reads made before the import finishes may need
a refresh to show it. Neither the external photo URL nor a storage URL reaches clients.

Failed or superseded imports queue object deletion through the existing retention
mechanism, without calling DELETE on storage. An interrupted process can leave an
unattached pending upload. A later login honors the recorded attempt and does not
retry the import. Physical deletion remains a separate cleanup operation.

## Backfill and checks

The separate backfill command uses `python -m scripts.backfill_vk_avatars` from
`backend/`. With `--apply` it claims the same attempts as login, processes only
active accounts with verified VK identities and prints aggregate counts. By
default it counts eligible accounts. A run can use the configured VK API key or
read an ephemeral key through standard input using `--token-stdin`. The current
photo selection is rechecked before attachment.

For local checks use synthetic providers in [authentication](../tests/test_auth_vk.py),
[avatar import](../tests/test_vk_avatar.py) and [HTTP transaction](../tests/test_integration_http_transactions.py)
tests. Check attempt state, the selected avatar and the deletion queue separately.
Backfill with `--apply` can contact VK and storage. The local tests do not verify
real VK login or deployed S3 delivery.
