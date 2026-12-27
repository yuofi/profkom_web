from datetime import date
from copy import deepcopy
from pathlib import Path
from docx import Document
from docx.shared import Pt
from docx.oxml import OxmlElement

from errors import InvalidInput

T = Path(__file__).with_name("pgas_templates")


def replace(p, txt):
    runs = p.runs
    if not runs:
        p.add_run(txt)
    else:
        runs[0].text = txt
        for r in runs[1:]:
            r.clear()


def wording(s):
    k = s["kind"]
    title = s["title"].strip()
    m = s.get("meta", {})
    phrase = "Студенческая комиссия Профкома факультета ВМК подтверждает, что данные студенты действительно "
    block = phrase + f"работали в блоке «{title}»"
    if k == "project1":
        return (
            block
            + f', которым в течение года было обработано {int(m["annual"])} заявлений, в течение семестра — {int(m["term"])} заявлений:'
        )
    if k == "project2":
        start = date.fromisoformat(m["start"])
        end = date.fromisoformat(m["end"])
        days = (end - start).days + 1
        assert days > 0
        return (
            block
            + f' при подготовке мероприятия «{m["event"]}» с {start:%d.%m.%Y} по {end:%d.%m.%Y} ({day_count(days)}):'
        )
    if k in ("support", "reps"):
        autumn = m["semester"] == "autumn"
        year = int(m["year"])
        sy = f"{year}–{year+1} учебного года"
        if k == "reps":
            return (
                phrase
                + "участвовали в информационном обеспечении общественно значимых мероприятий в качестве профоргов групп в "
                + ("осеннем" if autumn else "весеннем")
                + " семестре "
                + sy
                + "."
            )
        group = m.get("team", "").strip()
        if "posts" in m:
            semester = "осеннего" if autumn else "весеннего"
            return (
                "Студенческая комиссия профкома факультета ВМК подтверждает, что данные студенты "
                f"действительно работали в блоке {title} в рамках группы «{group}» "
                f"в течение {semester} семестра {year}-{year + 1} года. "
                + post_count(m["posts"])
            )
        return (
            block
            + (f" в рамках группы «{group}»" if group else "")
            + " в течение "
            + ("осеннего" if autumn else "весеннего")
            + " семестра "
            + sy
            + ":"
        )
    if k == "combined":
        start = date.fromisoformat(m["start"])
        end = date.fromisoformat(m["end"])
        count = int(s["attendance"])
        if end < start or count < 1:
            raise InvalidInput("Проверьте период и число участников мероприятия")
        period = f"{start:%d.%m.%Y}"
        if end != start:
            period += f" – {end:%d.%m.%Y}"
        text = (
            phrase
            + f"принимали участие в организации мероприятия «{title}» {period} "
            + f"({day_count((end - start).days + 1)}), в котором приняло участие {count} человек."
        )
        parts = [name.strip() for name in s.get("subevents", []) if name.strip()]
        if parts:
            text += " В состав мероприятия входили: " + ", ".join(parts) + "."
        return text
    day = date.fromisoformat(s["day"]).strftime("%d.%m.%Y")
    count = int(s["attendance"])
    assert count > 0
    if k == "main":
        phrase += f"являются главными организаторами мероприятия «{title}», проходившего {day} (1 день)"
    else:
        phrase += (
            f"принимали участие в организации мероприятия «{title}» {day} (1 день)"
        )
        if k == "sub" and s.get("event_id"):
            phrase += f' в рамках мероприятия «{s["section"]}»'
        elif k == "sub":
            parent = {
                "День математика": "Дня математика",
                "Посвят": "Посвящения",
                "День факультета": "Дня факультета",
            }[s.get("parent", "День математика")]
            phrase += ", проходившего в рамках " + parent
    return (
        phrase
        + f", в котором приняло участие {count} человек"
        + (":" if k == "main" else ".")
    )


def post_count(n):
    if n % 10 == 1 and n % 100 != 11:
        return f"Был опубликован {n} пост"
    noun = "поста" if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14 else "постов"
    return f"Было опубликовано {n} {noun}"


def day_count(n):
    suffix = (
        "дней"
        if 11 <= n % 100 <= 14
        else {1: "день", 2: "дня", 3: "дня", 4: "дня"}.get(n % 10, "дней")
    )
    return f"{n} {suffix}"


def populate(t, rows):
    row = deepcopy(t.rows[1]._tr)
    for r in list(t.rows)[1:]:
        t._tbl.remove(r._tr)
    t.rows[0]._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))
    for c in t.rows[0].cells:
        c.paragraphs[0].paragraph_format.keep_with_next = True
    for values in rows or [["—"] * len(t.columns)]:
        t._tbl.append(deepcopy(row))
        new = t.rows[-1]
        new._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
        for c, v in zip(new.cells, values):
            p = c.paragraphs[0]
            replace(p, str(v))
            p.paragraph_format.space_after = Pt(1)
            p.paragraph_format.space_before = Pt(1)


def reps(t, people):
    courses = [[] for _ in range(3)]
    for p in people:
        if p["role"] == 0:
            continue
        course = int(p["course"])
        assert 1 <= course <= 3 and p["name"].strip() and p["group"].strip()
        courses[course - 1].append([p["name"], p.get("group") or ""])
    rows = [
        sum([col[i] if i < len(col) else ["", ""] for col in courses], [])
        for i in range(max(map(len, courses)))
    ]
    populate(t, rows)


def fill(spec):
    k = spec["kind"]
    people = spec["people"]
    doc = Document(T / (k + ".docx"))
    p = doc.paragraphs
    body, headers, sign = {
        "project1": (5, [7, 9, 11], 13),
        "project2": (6, [8, 10, 12], 15),
        "support": (5, [], 9),
        "reps": (3, [5, 7], 10),
        "main": (5, [], 9),
        "combined": (3, [5, 7, 9], 11),
        "sub": (5, [6, 8, 10], 13),
    }[k]
    replace(p[body], wording(spec))
    if k in ("project1", "project2") and sum(x["role"] == 0 for x in people) > 1:
        replace(p[headers[0]], "Руководители орг. блока.")
    for h in headers + [body, body - 1]:
        p[h].paragraph_format.keep_with_next = True
    for q in p[:sign]:
        if not q.text.strip() or q.text.startswith("Шаблон для"):
            q._p.getparent().remove(q._p)
    for h in headers:
        p[h].paragraph_format.space_before = Pt(8)
    for i, t in enumerate(doc.tables):
        for pos in t._tbl.xpath("./w:tblPr/w:tblpPr"):
            pos.getparent().remove(pos)
        if i == 1 and k == "reps":
            reps(t, people)
            continue
        members = [r for r in people if k == "support" or r["role"] == i]
        populate(
            t,
            [
                [j, r["name"], r["group"], r.get("days") or 1]
                for j, r in enumerate(members, 1)
            ],
        )
    dest = p[sign]
    line = next(q for q in p[sign:] if "____" in q.text)
    for q in p[sign:]:
        q._p.getparent().remove(q._p)
    for post, name in spec["signers"]:
        assert post.strip() and name.strip()
        for orig, val, is_line in (
            (dest, post.strip() + "\n" + name.strip(), False),
            (line, "_____________________________", True),
        ):
            q = doc.add_paragraph()
            q._p.addprevious(deepcopy(orig._p))
            q._p.getparent().remove(q._p)
            q = doc.paragraphs[-1]
            replace(q, val)
            q.paragraph_format.keep_together = True
            q.paragraph_format.keep_with_next = not is_line
            q.paragraph_format.space_before = Pt(33 if is_line else 13)
            q.paragraph_format.space_after = Pt(0)
            q.paragraph_format.line_spacing = 1
    return doc
