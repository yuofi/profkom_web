"""Small documentation trees exercise the same offline checks as a fresh checkout."""

import tempfile
import textwrap
import unittest
from pathlib import Path

from profkom_cli.documents import check_documents


class DocumentChecks(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.release = self.root / ".agents/skills/profkom-release/SKILL.md"
        self.release.parent.mkdir(parents=True)
        self.deploy = self.root / "DEPLOY.md"
        self.link = "[Выкладка](../../../DEPLOY.md#1-снимок-sqlite)"
        self.header = "---\nname: profkom-release\ndescription: Подготовка поставки\n---\n"
        self.release.write_text(self.header + self.link, encoding="utf-8")
        self.deploy.write_text("# 1. Снимок SQLite\n", encoding="utf-8")

    def test_selects_live_docs_and_ignores_code_and_remote_links(self):
        for folder in ("docs/archive", "docs/audit", "docs/user-guides/data", "backend/md", ".local"):
            (self.root / folder).mkdir(parents=True)
            (self.root / folder / "history.md").write_text("[old](gone)", encoding="utf-8")
        (self.root / "README.md").write_text(
            "[online](https://example.invalid) `[example](missing)`\n~~~md\n[demo](missing)\n~~~",
            encoding="utf-8",
        )
        self.assertEqual(check_documents(self.root), [])

    def test_local_links_and_duplicate_heading_numbers(self):
        product = self.root / "docs/product"
        product.mkdir(parents=True)
        (product / "tracker list.md").write_text(
            "# Роли\n## Роли\n[Ещё](#роли-1)\n[Назад](../../DEPLOY.md#1-снимок-sqlite)",
            encoding="utf-8",
        )
        source = self.root / "AGENTS.md"
        source.write_text("[трекер](docs/product/tracker%20list.md#роли)", encoding="utf-8")
        self.assertEqual(check_documents(self.root), [])
        source.write_text(
            "[трекер](docs/product/tracker%20list.md#удалён)\n[нет](missing?private=content)",
            encoding="utf-8",
        )
        self.assertEqual(check_documents(self.root), [
            "AGENTS.md:1: не найден заголовок", "AGENTS.md:2: неработающая локальная ссылка",
        ])

    def test_release_requires_live_instructions_and_an_actual_link(self):
        self.release.write_text(self.header + f"`{self.link}`", encoding="utf-8")
        self.assertIn("нет ссылки на DEPLOY.md", check_documents(self.root)[0])
        self.release.unlink()
        self.assertIn("profkom-release/SKILL.md", check_documents(self.root)[0])

    def test_duplicate_commands_and_rewrapped_paragraph_but_not_terms_or_links(self):
        paragraph = (
            "Сохраните резервную копию перед переключением сервиса. "
            "Убедитесь в сохранности всех записей и возможности возврата к предыдущей схеме."
        )
        commands = "check backup\ncheck integrity"
        self.deploy.write_text(
            f"# 1. Снимок SQLite\n\nРезервная копия\n\n- {paragraph}\n- Выберите стенд\n\n```bash\n{commands}\n```",
            encoding="utf-8",
        )
        intro = self.header + f"{self.link}\n\nРезервная копия\n\n[{paragraph}](../../../DEPLOY.md)"
        self.release.write_text(intro, encoding="utf-8")
        self.assertEqual(check_documents(self.root), [])
        self.release.write_text(
            f"{intro}\n\n{textwrap.fill(paragraph, 40)}\n\n~~~sh\n{commands}\n~~~",
            encoding="utf-8",
        )
        errors = check_documents(self.root)
        self.assertEqual(len(errors), 2)
        self.assertTrue(any("повторён блок команд" in error for error in errors))
        self.assertTrue(any("повторён абзац" in error for error in errors))

    def test_skill_headers_are_required_and_unique(self):
        for header, issue in (
            ("", "шапка"),
            ("---\nname: profkom-release\n---\n", "description"),
            (self.header.replace("Подготовка поставки", "  "), "description"),
            (self.header.replace("profkom-release", "other"), "каталога"),
            (self.header.replace("name:", "name: duplicate\nname:"), "поле"),
        ):
            with self.subTest(issue=issue):
                self.release.write_text(header + self.link)
                self.assertIn(issue, " ".join(check_documents(self.root)))
        self.release.write_text(self.header + self.link)
        other = self.release.parents[1] / "profkom-review/SKILL.md"
        other.parent.mkdir()
        other.write_text(self.header)
        self.assertIn("повтор имени", " ".join(check_documents(self.root)))

    def test_skill_references_and_cli_examples_use_current_parser_without_execution(self):
        page = self.root / "AGENTS.md"
        page.write_text(
            "Используйте `$profkom-release` и `python3 tools/profkom.py check docs`.\n"
            "```sh\npython3 tools/profkom.py serve demo\npython3 tools/profkom.py check browser --winter\n```"
        )
        self.assertEqual(check_documents(self.root), [])
        for bad in ("check unknown", "deploy", "serve unknown", "check backend --winter",
                    "check browser --only missing.ts", "doctor --private-marker", "check 'invalid"):
            with self.subTest(bad=bad):
                self.release.write_text(self.header + self.link + f"\n`python3 tools/profkom.py {bad}`")
                issues = check_documents(self.root)
                self.assertEqual(len(issues), 1)
                self.assertIn("команда CLI", issues[0])
                self.assertNotIn(bad, issues[0])
        self.release.write_text(self.header + self.link)
        for ref in ("`profkom-obsolete`", "profkom-obsolete", "$profkom-obsolete"):
            page.write_text(f"Используйте {ref}")
            self.assertIn("неизвестный скил", check_documents(self.root)[0])
