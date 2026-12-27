"""Browser MIME compatibility still requires canonical metadata and real file bytes."""

import pytest
from database import db, FileRecordORM
from errors import InvalidInput
from file_access import validate_metadata
from test_v13_tracker import work  # noqa: F401


@pytest.mark.parametrize(
    "name,mime,canonical,content",
    [
        ("a.JPG", "image/jpg", "image/jpeg", b"\xff\xd8\xffsynthetic"),
        ("a.png", "", "image/png", b"\x89PNG\r\n\x1a\nsynthetic"),
        ("a.pdf", "application/octet-stream", "application/pdf", b"%PDF-1.7 synthetic"),
        (
            "a.docx",
            "",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            b"PK\x03\x04synthetic",
        ),
    ],
)
def test_browser_metadata_normalized_before_signing_and_completion(
    client, pgas_admin, mock_s3, name, mime, canonical, content
):
    result = client.post(
        "/api/files/upload-intents",
        headers=pgas_admin.headers,
        json=dict(
            owner_kind="pgas",
            purpose="pgas",
            name=name,
            mime_type=mime,
            size_bytes=len(content),
        ),
    )
    assert result.status_code == 200, result.text
    fid = result.json()["file_id"]
    assert result.json()["headers"]["Content-Type"] == canonical
    mock_s3["objects"]["private/" + fid] = (content, canonical)
    result = client.post(
        "/api/files/" + fid + "/complete", headers=pgas_admin.headers, json={}
    )
    assert result.status_code == 200 and result.json()["mime_type"] == canonical
    with db._session() as session:
        assert session.get(FileRecordORM, fid).mime_type == canonical


@pytest.mark.parametrize(
    "kind,purpose,limit", [("avatar", "avatar", 10), ("pgas", "pgas", 20)]
)
def test_exact_size_limit_and_one_byte_over(client, pgas_admin, kind, purpose, limit):
    payload = dict(
        owner_kind=kind,
        purpose=purpose,
        name="a.png",
        mime_type="",
        size_bytes=limit * 1024 * 1024,
    )
    assert (
        client.post(
            "/api/files/upload-intents", headers=pgas_admin.headers, json=payload
        ).status_code
        == 200
    )
    for size in (0, limit * 1024 * 1024 + 1):
        payload["size_bytes"] = size
        assert (
            client.post(
                "/api/files/upload-intents", headers=pgas_admin.headers, json=payload
            ).status_code
            == 422
        )


@pytest.mark.parametrize(
    "name,mime",
    [
        ("a.gif", "image/gif"),
        ("a.pdf", "text/html"),
        ("a.zip", "application/x-zip-compressed"),
        ("a.xlsx", ""),
    ],
)
def test_pgas_cannot_bypass_context_format_restriction(client, pgas_admin, name, mime):
    r = client.post(
        "/api/files/upload-intents",
        headers=pgas_admin.headers,
        json=dict(
            owner_kind="pgas", purpose="pgas", name=name, mime_type=mime, size_bytes=10
        ),
    )
    assert r.status_code == 422


HTML = '<!doctype html><meta charset="utf-8"><h1>Пример</h1>\n'.encode()


@pytest.mark.parametrize("purpose", ["attachment", "comment", "submission"])
@pytest.mark.parametrize("mime", ["text/html", "text/plain", "", "application/octet-stream"])
def test_task_html_is_plain_text(purpose, mime):
    assert validate_metadata("task", purpose, "page.HTML", mime, len(HTML)) == "text/plain"


@pytest.mark.parametrize(
    "kind,purpose,name,mime",
    [
        ("material", "material", "page.html", "text/plain"),
        ("report", "report", "page.html", "text/html"),
        ("assignment", "submission", "page.html", ""),
        ("avatar", "avatar", "page.html", "text/html"),
        ("block", "avatar", "page.html", "text/html"),
        ("pgas", "pgas", "page.html", "text/html"),
        ("task", "comment", "page.html", "image/png"),
        ("task", "comment", "page.html", "application/javascript"),
        ("task", "comment", "page.txt", "text/html"),
        ("task", "attachment", "page.html.png", "text/html"),
    ],
)
def test_task_html_does_not_expand_other_formats(kind, purpose, name, mime):
    with pytest.raises(InvalidInput):
        validate_metadata(kind, purpose, name, mime, len(HTML))


def test_task_comment_html_preserves_bytes_and_checks_read_access(client, work, mock_s3):
    tid = work["task"]["task_id"]
    author, reader = work["member"], work["master"]
    intent = client.post(
        "/api/files/upload-intents",
        headers=author.headers,
        json=dict(
            owner_kind="task",
            owner_id=tid,
            purpose="comment",
            name="page.html",
            mime_type="text/html",
            size_bytes=len(HTML),
        ),
    )
    assert intent.status_code == 200, intent.text
    assert intent.json()["headers"]["Content-Type"] == "text/plain"
    fid = intent.json()["file_id"]
    path = f"/api/files/{fid}"
    mock_s3["objects"]["private/" + fid] = (HTML, "text/plain")
    done = client.post(path + "/complete", headers=author.headers, json={})
    assert done.status_code == 200 and done.json()["mime_type"] == "text/plain"
    assert mock_s3["objects"]["sealed/" + fid] == (HTML, "text/plain")
    assert client.get(path + "/content", headers=reader.headers).status_code == 404
    made = client.post(
        f"/api/tasks/{tid}/comments",
        headers=author.headers,
        json={"content": "", "file_ids": [fid]},
    )
    assert made.status_code == 200, made.text
    assert made.json()["attachments"] == [done.json()]
    assert (
        client.get(path + "/download", headers=reader.headers).json()["download_url"]
        == path + "/content"
    )
    response = client.get(path + "/content", headers=reader.headers)
    assert response.content == HTML
    assert response.headers["content-type"] == "text/plain"
    assert response.headers["content-disposition"].startswith('attachment; filename="page.html"')
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["content-security-policy"] == "sandbox"


@pytest.mark.parametrize("bad", [b"\x00", b"\xff"])
def test_draft_html_checks_entire_text_before_sealing(client, user, mock_s3, bad):
    data = HTML * 12 + bad
    intent = client.post(
        "/api/files/upload-intents",
        headers=user.headers,
        json=dict(
            owner_kind="task",
            purpose="attachment",
            name="page.html",
            mime_type="text/plain",
            size_bytes=len(data),
        ),
    )
    assert intent.status_code == 200, intent.text
    fid = intent.json()["file_id"]
    mock_s3["objects"]["private/" + fid] = (data, "text/plain")
    assert (
        client.post(f"/api/files/{fid}/complete", headers=user.headers, json={}).status_code == 422
    )
    assert "sealed/" + fid not in mock_s3["objects"]
