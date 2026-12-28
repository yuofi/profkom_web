"""Offline checks for the project's Markdown conventions and release instructions."""

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path
import re
import shlex
from urllib.parse import unquote

from .options import options

_DEPLOY = Path("DEPLOY.md")
_RELEASE = Path(".agents/skills/profkom-release/SKILL.md")
# Only authored documentation. Historical reports and embedded user content are data.
_SOURCES = (
    "*.md", "backend/*.md", "frontend/*.md", "tools/*.md",
    "backend/docs/**/*.md", "frontend/docs/**/*.md", "tools/docs/**/*.md",
    "docs/**/*.md", ".agents/skills/**/*.md",
)
_LINK = re.compile(r'\[([^\]\n]*)\]\((<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\)')
_FENCE = re.compile(r"^(`{3,}|~{3,})")
_HEADING = re.compile(r"^#{1,6}\s+(.+?)\s*#*$")


@dataclass
class _Page:
    anchors: set[str] = field(default_factory=set)
    links: list[tuple[int, str]] = field(default_factory=list)
    paragraphs: list[tuple[int, str]] = field(default_factory=list)
    commands: list[tuple[int, str]] = field(default_factory=list)


def _parse(text: str) -> _Page:
    page = _Page()
    lines = []
    source = text.splitlines()
    fence = ""

    def finish(number):
        value = " ".join(" ".join(lines).split())
        if value:
            blocks = page.commands if fence else page.paragraphs
            blocks.append((number - len(lines), value))
        lines.clear()

    for number, line in enumerate(source, start=1):
        content = line.strip()
        if fence:
            if content.startswith(fence) and not content.strip(fence[0]):
                finish(number)
                fence = ""
            else:
                lines.append(line)
        elif opening := _FENCE.match(content):
            finish(number)
            fence = opening[1]
        elif not content:
            finish(number)
        else:
            visible = re.sub(r"`+.*?`+", "", content)
            page.links.extend((number, m[2].strip("<>")) for m in _LINK.finditer(visible))
            if heading := _HEADING.match(content):
                finish(number)
                title = _LINK.sub(r"\1", heading[1])
                slug = re.sub(r"[^\w -]", "", title.lower()).replace(" ", "-")
                anchor = slug
                index = 0
                while anchor in page.anchors:
                    index += 1
                    anchor = f"{slug}-{index}"
                page.anchors.add(anchor)
            else:
                item = re.match(r"(?:[-*+]|\d+\.)\s+", content)
                if item:
                    finish(number)
                    content = content[item.end():]
                lines.append(_LINK.sub("", content))
    finish(len(source) + 1)
    return page


def _skill_header(text, path, names):
    """Project convention: unquoted, single-line name and description only."""
    lines = text.splitlines()
    if not lines or lines[0] != "---" or "---" not in lines[1:]:
        yield f"{path}: отсутствует шапка SKILL.md"
        return
    fields = {}
    for number, line in enumerate(lines[1:lines.index("---", 1)], 2):
        key, sep, value = line.partition(": ")
        value = value.strip()
        if (not sep or key not in {"name", "description"} or key in fields or not value
                or value[0] in "#'\"|>!&*[{" or ": " in value or " #" in value
                or value.lower() in {"null", "true", "false", "~"}):
            yield f"{path}:{number}: неверное поле шапки SKILL.md"
            continue
        fields[key] = value
    if not fields.get("description"):
        yield f"{path}: требуется description"
    name = fields.get("name", "")
    if (name != path.parent.name or len(name) > 64
            or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name)):
        yield f"{path}: name должен совпадать с именем каталога скила"
    if name and name in names:
        yield f"{path}: повтор имени скила из {names[name]}"
    names[name] = path


def _examples(text, path, root, skills):
    """Parse documented invocations. Never run examples or print their contents."""
    fence = ""
    for number, line in enumerate(text.splitlines(), 1):
        content = line.strip()
        if opening := _FENCE.match(content):
            fence = "" if fence and content.startswith(fence) else opening[1]
            continue
        snippets = [content] if fence else re.findall(r'`([^`]+)`', content)
        if path.name in {"AGENTS.md", "SKILL.md"}:
            for name in re.findall(r"(?<![\w-])\$?(profkom-[a-z0-9-]+)(?![\w-])", content):
                if name not in skills:
                    yield f"{path}:{number}: неизвестный скил"
        for snippet in snippets:
            match = re.search(r"(?:^|\s)(?:python3?(?:\.\d+)?\s+)?(?:\./)?tools/profkom\.py(?:\s+|$)", snippet)
            if not match:
                continue
            try:
                # argparse may echo arbitrary invalid arguments, even for --help.
                with redirect_stderr(StringIO()), redirect_stdout(StringIO()):
                    options(shlex.split(snippet[match.end():], comments=True), root=root)
            except SystemExit as exc:
                if exc.code:
                    yield f"{path}:{number}: некорректная команда CLI"
            except (ValueError, OSError, RuntimeError):
                yield f"{path}:{number}: некорректная команда CLI"


def check_documents(root: Path) -> list[str]:
    """Report source locations only. A malformed destination may contain private data."""
    root = root.resolve()
    errors = []

    @cache
    def source(path):
        return path.read_text(encoding="utf-8")

    @cache
    def read(path):
        return _parse(source(path))

    sources = {path for pattern in _SOURCES for path in root.glob(pattern)}
    for directory in ("docs/archive", "docs/audit", "docs/user-guides"):
        sources = {path for path in sources if not path.is_relative_to(root / directory)}
    sources.discard(root / "docs/USER_GUIDE.md")
    sources.update(root.glob("docs/user-guides/README.md"))
    release, deploy = root / _RELEASE, root / _DEPLOY
    names = {}
    skills = {p.parent.name for p in root.glob(".agents/skills/*/SKILL.md") if p.is_file()}
    linked = False
    for path in sorted(sources | {release, deploy}):
        relative = path.relative_to(root)
        if not path.is_file() or path.resolve() != path:
            errors.append(f"{relative}: отсутствует документ или обнаружена символьная ссылка")
            sources.discard(path)
            continue
        body = source(path)
        if relative.name == "SKILL.md":
            errors.extend(_skill_header(body, relative, names))
        errors.extend(_examples(body, relative, root, skills))
        for line, url in read(path).links:
            if re.match(r"^(?:[a-zA-Z][\w+.-]*:|//)", url):
                continue
            name, _, fragment = url.partition("#")
            name = unquote(name.partition("?")[0])
            try:
                target = (path.parent / name).resolve() if name else path
                valid = target.is_relative_to(root) and target.exists()
            except (OSError, ValueError, RuntimeError):
                valid = False
            if not valid:
                errors.append(f"{relative}:{line}: неработающая локальная ссылка")
                continue
            if path == release and target == deploy:
                linked = True
            if fragment and target.is_file() and target.suffix.lower() == ".md":
                if unquote(fragment) not in read(target).anchors:
                    errors.append(f"{relative}:{line}: не найден заголовок")

    if release not in sources or deploy not in sources:
        return errors
    if not linked:
        errors.append(f"{_RELEASE}: нет ссылки на DEPLOY.md")
    # Only detect literal copies. profkom-verify reviews semantic overlap as well.
    original = read(deploy)
    copied = read(release)
    for line, commands in copied.commands:
        if any(block in commands for _, block in original.commands):
            errors.append(f"{_RELEASE}:{line}: повторён блок команд из DEPLOY.md")
    for line, paragraph in copied.paragraphs:
        if any(len(block) >= 100 and block in paragraph for _, block in original.paragraphs):
            errors.append(f"{_RELEASE}:{line}: повторён абзац из DEPLOY.md")
    return errors
