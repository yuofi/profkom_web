# Comment attachments

[Upload and file delivery](FILES.md) · [Task history](HISTORY.md) ·
[Comment commands](TRACKER_WORKFLOW.md#roster-mentions-and-comments)

Comments use their own file bindings, separate from task attachments and results.
Upload with `owner_kind="task"`, the stable internal task ID, and `purpose="comment"`.
Anyone with task access can upload a comment file. Access to instruction
attachments follows the separate public editing check, including closed-season
and support restrictions. Upload completion still verifies/seals the bytes.

`POST /api/tasks/{id}/comments` and `PATCH /api/comments/{id}` accept optional
`file_ids` (at most 100 unique completed IDs). Create defaults to an empty list;
omitting `file_ids` on PATCH preserves the current bindings, while `[]` removes
them. A comment may contain files without text, but cannot have neither. Newly
bound files must belong to this task, use the comment purpose and have been uploaded
by the acting user. An authorized editor of another user's comment may retain its
existing files. Comment DTOs expose `attachments` as safe FileRefs: ID, name, MIME
type and size only.

The comment PATCH requires `content` (an empty body is allowed with files)
and `expected_revision` from the comment being edited, including an
attachment-only change. The task revision cannot substitute for it. A stale write returns 409 `revision_conflict` without
changing the current bindings or publishing uploaded drafts. Older SQLite
comments start at revision 1. See [comment versioning and mention requests](TRACKER_WORKFLOW.md#roster-mentions-and-comments).

Image paste and file drop in the tracker comment editor use the same upload.
Markdown `![caption](file:file-…)` renders an image inline only when the file is
a PNG, JPEG or WebP bound to that comment (or its current draft). The client reads
the image through the protected `/content` route.
A single drop may combine images and documents, including while editing a comment.
Documents stay attached independently of the text. The picker and the drop target
share the 100-file limit, including uploads in progress. [HTML source](TRACKER_WORKFLOW.md#files-hierarchy-and-history)
is available for download only.

An unpublished file is readable only by its uploader while that user still has
current task access. A current comment binding publishes it to current task
readers. Byte/download/preview requests recheck that access. Removing the last
current binding revokes publication; its uploader can still read the own draft
within current task access. Old comment-history snapshots contain only FileRef
metadata and never authorize old bytes. Task membership/grant revocation also
revokes file access immediately.

A checklist toggle in a comment uses `expected_body` and the UTF-16
`offset` of the marker. An actual change advances the comment revision,
so the full editor must reconcile concurrent changes before saving a file list.
`DELETE /api/comments/{id}` takes no revision and returns 204 on success.
Deleting a comment withdraws its files from the task for
everyone, its uploader included: no read, download or new binding, unless a live
comment still binds the same file. The records and stored bytes are kept.

Comment history records previous content and attachment metadata; task activity
contains an attachment diff, including attachment-only edits. Invalid later file
or mention validation rolls the entire HTTP command back. Existing SQLite comments
receive an additive `files_json` column defaulting to `[]`, and additive nullable
`deleted_at`/`deleted_by_user_id`; old text/history, IDs, indexes and triggers are
retained. Account-retention explicitly reviews the JSON column and clears a purged
deleter.

[Attachment tests](../tests/test_comment_attachments.py) cover binding and
[comment command tests](../tests/test_comment_commands.py) cover stale edits,
toggles, deleted comments and a file shared by two comments. Run these with
[file access checks](../tests/test_file_delivery.py) on disposable SQLite
and mocked object storage.
