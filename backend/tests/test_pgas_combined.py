from io import BytesIO

import pytest
from docx import Document

from errors import InvalidInput
from pgas_forms import fill, wording


def test_combined_event_docx():
    spec = dict(
        kind="combined",
        title="Учебный фестиваль",
        meta=dict(start="2026-03-08", end="2026-03-19"),
        subevents=["Квиз", "Квест"],
        attendance=150,
        people=[
            dict(name=f"Участник {i}", group="123", role=i, days=12-i)
            for i in range(3)
        ],
        signers=[("Должность А", "А. А."), ("Должность Б", "Б. Б.")],
    )
    output = BytesIO()
    fill(spec).save(output)
    doc = Document(output)
    text = " ".join(p.text for p in doc.paragraphs)
    assert "«Учебный фестиваль» 08.03.2026 – 19.03.2026 (12 дней)" in text
    assert "150 человек. В состав мероприятия входили: Квиз, Квест." in text
    assert "Должность А" in text and "Должность Б" in text
    assert len(doc.tables) == 3
    for i, table in enumerate(doc.tables):
        assert len(table.rows) == 2
        assert [c.text for c in table.rows[1].cells] == [
            "1", f"Участник {i}", "123", str(12-i)
        ]


def test_combined_single_day_without_subevents():
    spec = dict(
        kind="combined", title="Встреча", attendance=100,
        meta=dict(start="2026-03-08", end="2026-03-08"),
    )
    assert wording(spec).endswith("08.03.2026 (1 день), в котором приняло участие 100 человек.")


@pytest.mark.parametrize(
    ("end", "attendance"),
    [("2026-03-07", 100), ("2026-03-08", 0), ("2026-03-08", -1)],
)
def test_combined_rejects_reversed_period_or_no_attendees(end, attendance):
    spec = dict(
        kind="combined",
        title="Встреча",
        attendance=attendance,
        meta=dict(start="2026-03-08", end=end),
    )
    with pytest.raises(InvalidInput, match="Проверьте период и число участников мероприятия"):
        wording(spec)
