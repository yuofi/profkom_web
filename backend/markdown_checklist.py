"""GFM task markers in Markdown descriptions that a reader may toggle.

The frontend renders checkboxes from the micromark/mdast tree. This module mirrors
the parts of that tree that decide whether ``[ ]`` is a task marker, without a
Markdown dependency; the expected offsets in tests/test_markdown_checklist.py were
taken from the frontend parser.

Offsets inside this module index the Python string (code points). A browser counts
string positions in UTF-16 code units, so the HTTP command names a marker by its
UTF-16 offset; ``checklist_marker_utf16_offsets`` maps one to the other.
"""
import re
from bisect import bisect_left

_FENCE = re.compile(r"(`{3,}|~{3,}|\${2,})")
_ITEM = re.compile(r"([-+*]|(\d{1,9})[.)])(?= |$)")
_BREAK = re.compile(r"([-*_])(?: *\1){2,} *$")
_HEADING = re.compile(r"#{1,6}(?: |$)")
_LINE = re.compile(r"[^\r\n]*(?:\r\n|\r|\n)?")
_TASK = re.compile(r"\[[ xX]\](?:( +\S)| *$)")
_ASTRAL = re.compile("[\U00010000-\U0010FFFF]")
# A GFM footnote definition is a container whose later lines are indented by four.
_NOTE = re.compile(r"\[\^(?:\\[\[\\\]]|\\(?![\[\\\]])|[^\s\[\]\\]){1,999}\]: *")
_SETEXT = re.compile(r"(?:=+|-+)[ \t]*$")
_DELIMITER = re.compile(r"\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$")
# HTML blocks as micromark starts them (CommonMark kinds 1-7) and the ends of kinds 1-5.
_RAW = ("pre", "script", "style", "textarea")
_BLOCK = frozenset(
    "address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl "
    "dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend "
    "li link main menu menuitem nav noframes ol optgroup option p param search section summary table tbody td "
    "tfoot th thead title tr track ul".split())
_DECLARATION = re.compile(r"<![A-Za-z]")
_TAG_NAME = r"[A-Za-z][A-Za-z0-9-]*"
_TAG = re.compile(rf"<(/?)({_TAG_NAME})(?=[ \t/>]|$)")

# Kind 7 needs a complete tag on its own line. _html starts this match just after '<'.
_ATTR_NAME = r"[A-Za-z_:][A-Za-z0-9_.:-]*"
_ATTR_VALUE = r"""(?:[^ \t"'=<>`/]+|'[^']*'|"[^"]*")"""
_ATTRIBUTE = rf"{_ATTR_NAME}(?:[ \t]*=[ \t]*{_ATTR_VALUE})?"
_OPEN_TAG = rf"{_TAG_NAME}(?:[ \t]+{_ATTRIBUTE})*[ \t]*/?"
_COMPLETE = re.compile(rf"(?:/{_TAG_NAME}|{_OPEN_TAG})[ \t]*>[ \t]*$")

_HTML_END = {1: re.compile(r"</(?:pre|script|style|textarea)>", re.I), 2: re.compile("-->"), 3: re.compile(r"\?>"),
             4: re.compile(">"), 5: re.compile(r"\]\]>")}


def _expand(text):
    """Tabs as spaces to the next 4-column stop, with the source index of every column."""
    expanded, source = [], []
    for index, char in enumerate(text):
        width = 4 - len(source) % 4 if char == "\t" else 1
        expanded.append(" " * width if char == "\t" else char)
        source.extend([index] * width)
    return "".join(expanded), source


def _opener(rest):
    match = _FENCE.match(rest)
    return match if match and match[1][0] not in rest[match.end():].replace("~", "") else None


def _spaces(text, position):
    return len(text) - position - len(text[position:].lstrip(" "))


def _html(rest):
    """The HTML block kind a line starts and where the search for its end begins."""
    # The end may reuse the opener's characters: <!--> and <?> are complete.
    for prefix, kind, end in (("<!--", 2, 2), ("<?", 3, 1), ("<![CDATA[", 5, 9)):
        if rest.startswith(prefix):
            return kind, end
    if _DECLARATION.match(rest):
        return 4, 2
    tag = _TAG.match(rest)
    if not tag:
        return None
    name, slash = tag[2].lower(), rest[tag.end():tag.end() + 1] == "/"
    if not tag[1] and not slash and name in _RAW:
        return 1, tag.end()
    if name in _BLOCK and (not slash or rest.startswith("/>", tag.end())):
        return 6, None
    return (7, None) if _COMPLETE.match(rest, 1) else None


def _starts(rest):
    """Whether a line starts a block that interrupts a paragraph (lists and quotes aside)."""
    html = _html(rest)
    return bool(_opener(rest) or _HEADING.match(rest) or _BREAK.match(rest) or html and html[0] != 7)


def _cells(row):
    """Cells of a GFM table row: unescaped pipes divide it, the outer ones do not."""
    row, cells, escaped, edge = row.strip(), 1, False, False
    for index, char in enumerate(row):
        if escaped:
            escaped = False
        elif char == "\\":
            escaped = True
        elif char == "|":
            cells, edge = cells + 1, index == len(row) - 1
    return cells - row.startswith("|") - (edge and len(row) > 1)


def _match_containers(line, containers):
    """Return the column and depth reached by matching the previous line's containers."""
    position = matched = 0
    for kind, width in containers:
        indent = _spaces(line, position)
        at = position + indent
        if kind == "quote" and indent <= 3 and line.startswith(">", at):
            position = at + 1 + line.startswith(" ", at + 1)
        elif kind in ("item", "note") and (not line[position:].strip() or indent >= width):
            position = min(len(line), position + width)
        else:
            break
        matched += 1
    return position, matched


def _open_containers(line, position, interrupts_paragraph):
    """Consume nested quote, footnote and list prefixes, recording their required indentation."""
    opened = []
    while True:
        indent = _spaces(line, position)
        at = position + indent
        if indent >= 4:
            break
        if line.startswith(">", at):
            opened.append(("quote", 0))
            position = at + 1 + line.startswith(" ", at + 1)
            continue
        if note := _NOTE.match(line, at):
            opened.append(("note", 4))
            position = note.end()
            continue
        item = _ITEM.match(line, at)
        if not item or _BREAK.match(line, at):
            break
        empty = not line[item.end() :].strip()
        if interrupts_paragraph and not opened and (empty or item[2] not in (None, "1")):
            break
        gap = _spaces(line, item.end())
        if empty or gap >= 5:
            opened.append(("item", indent + len(item[1]) + 1))
            position = min(len(line), item.end() + 1)
            break
        opened.append(("item", indent + len(item[1]) + gap))
        position = item.end() + gap
    return position, opened


def _closes_fence(line, position, fence):
    indent = _spaces(line, position)
    close = _FENCE.match(line, position + indent)
    char, width = fence
    return (
        indent <= 3
        and close is not None
        and close[1][0] == char
        and len(close[1]) >= width
        and not line[close.end() :].strip()
    )


def _is_table_delimiter(header, rest):
    return (
        header is not None
        and ("|" in rest or ":" in rest)
        and _DELIMITER.match(rest) is not None
        and _cells(header) == _cells(rest)
    )


class _ChecklistScanner:
    """State carried between lines of one Markdown document."""

    def __init__(self):
        self.offsets = set()
        self.containers = []
        self.fence = None
        self.html = None
        self.previous = "blank"
        self.paragraph_lines = 0
        self.header_candidate = ""
        self.pending_marker = None

    def _settle(self, kept):
        """Keep a pending checkbox only if the paragraph retains text after its marker."""
        if self.pending_marker:
            offset, empty = self.pending_marker
            if kept >= 2 or (kept == 1 and not empty):
                self.offsets.add(offset)
            self.pending_marker = None

    def _consume_literal(self, line, position, same_containers):
        """Leaving a container ends its block before this line. A closing fence is consumed."""
        if not same_containers:
            self.fence = self.html = None
            return False
        if self.fence:
            if _closes_fence(line, position, self.fence):
                self.fence = None
            return True
        if self.html:
            if self.html >= 6 and not line[position:].strip():
                self.html = None
                return False
            if self.html < 6 and _HTML_END[self.html].search(line, position):
                self.html = None
            return True
        return False

    def _continue_paragraph(self, rest, indent, lazy):
        """A heading or table may retroactively take lines from the current paragraph."""
        if self.previous != "para":
            return False
        if not lazy and indent < 4:
            if _SETEXT.match(rest):
                self.pending_marker = None
                self.previous = "other"
                return True
            if _is_table_delimiter(self.header_candidate, rest):
                self._settle(self.paragraph_lines - 1)
                # A complete tag as the header line starts an HTML block that takes this row.
                if _html(self.header_candidate):
                    self.html, self.previous = 7, "other"
                else:
                    self.previous = "table"
                return True
            if _starts(rest):
                return False
        self.paragraph_lines += 1
        # An indented line cannot be a table header.
        self.header_candidate = rest if indent < 4 else None
        return True

    def _start_block(self, rest, indent, exited):
        if indent >= 4:
            # micromark ends indented code that starts on a line leaving containers with that line.
            self.previous = "other" if exited else "code"
        elif fence := _opener(rest):
            self.fence = (fence[1][0], len(fence[1]))
            self.previous = "other"
        elif _HEADING.match(rest) or _BREAK.match(rest):
            self.previous = "other"
        elif block := _html(rest):
            kind, start = block
            self.html = kind
            self.previous = "other"
            if kind < 6 and _HTML_END[kind].search(rest, start):
                self.html = None
        elif self.previous != "table":
            self.previous = "para"
            self.paragraph_lines = 1
            self.header_candidate = rest

    def _consume_line(self, text, start):
        # Without tabs each source offset is already the corresponding column.
        line, source = text, None
        if "\t" in text:
            line, source = _expand(text)
        position, matched = _match_containers(line, self.containers)
        same_containers = matched == len(self.containers)
        if self._consume_literal(line, position, same_containers):
            return

        interrupts = same_containers and self.previous in ("para", "code")
        position, opened = _open_containers(line, position, interrupts)
        indent = _spaces(line, position)
        at = position + indent
        rest = line[at:]
        blank = not rest.strip()
        leaving = not same_containers and not opened
        lazy = (
            leaving and self.previous == "para" and not blank and (indent >= 4 or not _starts(rest))
        )
        if lazy and indent < 4 and _html(rest):
            # A complete tag ends a lazy paragraph but stays inside its open containers.
            self._settle(self.paragraph_lines)
            self.html, self.previous = 7, "other"
            return
        if not lazy and (not same_containers or opened):
            self.previous = "blank" if opened else "other"
            del self.containers[matched:]
            self.containers.extend(opened)

        if blank:
            self._settle(self.paragraph_lines)
            self.previous = "code" if self.previous == "code" else "blank"
            return
        if self._continue_paragraph(rest, indent, lazy):
            return
        self._settle(self.paragraph_lines)
        self._start_block(rest, indent, exited=leaving)
        if self.previous == "para" and opened and opened[-1][0] == "item":
            if task := _TASK.match(rest):
                offset = at + 1 if source is None else source[at + 1]
                self.pending_marker = (start + offset, task[1] is None)

    def scan(self, body):
        start = 0
        for raw in _LINE.findall(body):
            if not raw:
                break
            self._consume_line(raw.rstrip("\r\n"), start)
            start += len(raw)
        self._settle(self.paragraph_lines)
        return self.offsets


def checklist_marker_offsets(body):
    """Source offsets of GFM task markers ([ ]/[x]) that a reader may toggle.

    A conservative model of CommonMark containers (block quotes, list items and GFM
    footnote definitions at any depth, including tab indentation and lazy paragraph
    continuation) and of the leaves that hide markers: fenced code, ``$$`` math, indented code
    and HTML blocks (rendered as nothing). A marker it does not recognize is refused,
    so a reader never changes literal text.

    A task line stays pending until its paragraph ends: a setext underline turns the
    paragraph into a heading and a table delimiter row takes its last line as the
    table header, and neither renders a checkbox. Like micromark, an indented code
    block that may still continue (also over blank lines) is interrupted only as a
    paragraph is, while a table is not.
    """
    return _ChecklistScanner().scan(body)


def checklist_marker_utf16_offsets(body):
    """Toggleable markers keyed by their UTF-16 offset (a JavaScript string index).

    A character outside the Basic Multilingual Plane (most emoji) is one code point here
    and two UTF-16 code units in the browser; every such character before a marker
    shifts its browser offset by one. Values are the code-point offsets in ``body``.
    An offset that is not a marker, including one inside a surrogate pair, is absent.
    """
    astral = [match.start() for match in _ASTRAL.finditer(body)]
    return {offset + bisect_left(astral, offset): offset for offset in checklist_marker_offsets(body)}
