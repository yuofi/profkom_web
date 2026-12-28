"""Executable checks of the CLI contract, including an isolated checkout without .local."""
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import profkom
from profkom_cli.checks import Result, junit_result, run_checks, run_step
from profkom_cli.runtime import CONFIGS, NPM_SCRIPTS, contract_issues, doctor, isolated_env


ROOT = Path(__file__).resolve().parents[2]


class Commands(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="profkom tools ")
        self.addCleanup(directory.cleanup)
        self.tmp = Path(directory.name)

    def test_project_contract_and_missing_files(self):
        self.assertEqual(contract_issues(ROOT), [])
        for relative in CONFIGS:
            target = self.tmp / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.touch()
        manifest = self.tmp / "frontend/package.json"
        scripts = {name: "command" for name in NPM_SCRIPTS}
        manifest.write_text(json.dumps({"scripts": scripts}))
        self.assertFalse(contract_issues(self.tmp))
        for name in scripts:
            with self.subTest(script=name):
                manifest.write_text(json.dumps({"scripts": {**scripts, name: ""}}))
                self.assertIn(f"Нет npm-команды {name}", contract_issues(self.tmp))
        for relative in CONFIGS:
            (self.tmp / relative).unlink()
        issues = contract_issues(self.tmp)
        for relative in CONFIGS:
            self.assertIn(f"Отсутствует {relative}", issues)

    def test_temporary_checkout_without_user_environment(self):
        # Exercise the entrypoint itself, including imports and root resolution.
        project = self.tmp / "copy"
        shutil.copytree(ROOT / "tools", project / "tools", ignore=shutil.ignore_patterns("__pycache__"))
        release = project / ".agents/skills/profkom-release/SKILL.md"
        release.parent.mkdir(parents=True)
        release.write_text("---\nname: profkom-release\ndescription: Release\n---\n[deliver](../../../DEPLOY.md)")
        (project / "DEPLOY.md").write_text("# Release\n")
        (project / "tools/README.md").write_text("# Tools\n")
        (project / "tools/AGENTS.md").write_text("[Tools](README.md)")
        command = [sys.executable, str(project / "tools/profkom.py"), "check", "docs", "--json"]
        result = subprocess.run(command, cwd=self.tmp, env={"PATH": os.defpath},
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0)
        self.assertTrue(json.loads(result.stdout)["passed"])
        self.assertFalse((project / ".local").exists())

    def test_missing_dependencies_are_reported_without_installing(self):
        env = {"PATH": str(self.tmp)}
        with patch.dict(os.environ, {"PROFKOM_PYTHON": str(self.tmp / "missing")}):
            issues = doctor(ROOT, env)
        for message in ("Python", "Node", "npm", "PROFKOM_BROWSER"):
            self.assertTrue(any(message in issue for issue in issues))

    def test_does_not_inherit_connection_settings_or_shell_secrets(self):
        marker = "unexpected-synthetic-value"
        keys = ["AWS_PROFILE", "DATABASE_PATH", "S3_ENDPOINT", "VK_CLIENT_ID", "ADMIN_PASSWORD", "NODE_OPTIONS",
                "ACHIEVEMENT_PILOT", "VITE_ACHIEVEMENT_PILOT", "VITE_WINTER_THEME",
                "PROFKOM_TASK_CHAT_BOT_SOURCE", "PROFKOM_TASK_CHAT_BOT_PYTHON",
                "VITE_BACKEND_URL", "PROFKOM_TEST_API_ORIGIN", "PROFKOM_TEST_API_NONCE", "VITE_APP_ID"]
        with patch.dict(os.environ, dict.fromkeys(keys, marker)):
            env = isolated_env(ROOT, self.tmp)
        self.assertNotIn(marker, env.values())
        self.assertNotIn("VK_CLIENT_ID", env)  # conftest sets the synthetic app ID
        self.assertTrue(Path(env["DATABASE_PATH"]).is_relative_to(self.tmp))
        self.assertEqual(Path(env["PROFKOM_CHECK_DIR"]), self.tmp)
        self.assertEqual(env["npm_config_offline"], "true")
        (self.tmp / ".env").write_text("CLI_TEST_SENTINEL=synthetic\n")
        probe = "from dotenv import dotenv_values; assert not dotenv_values('.env')"
        result = run_step("bootstrap", [sys.executable, "-c", probe], self.tmp, env)
        self.assertEqual(result.exit_code, 0)

    def test_failed_child_propagates_exit_code_but_not_its_output(self):
        marker = "synthetic-private-output"
        env = isolated_env(ROOT, self.tmp)
        child = [sys.executable, "-c", f"print('{marker}');raise SystemExit(17)"]
        with patch("profkom.doctor", return_value=[]), patch("profkom.run_checks") as checks:
            checks.return_value = [run_step("tools", child, self.tmp, env)]
            status, report = self.execute_check("tools")
        self.assertEqual(status, 17)
        self.assertFalse(report["passed"])
        self.assertNotIn(marker, json.dumps(report))

    def test_missing_or_empty_report_never_passes(self):
        path = self.tmp / "suite.xml"
        self.assertNotEqual(junit_result("unit", 0, path).exit_code, 0)
        for content in ("", "<testsuite/>", "<testsuite><testcase><skipped/></testcase></testsuite>"):
            path.write_text(content)
            self.assertNotEqual(junit_result("unit", 0, path).exit_code, 0)

    def test_browser_preview_build_and_api_agree_on_origin(self):
        env = isolated_env(ROOT, self.tmp)
        (self.tmp / "dist").mkdir()
        (self.tmp / "dist/index.html").touch()
        origin = "http://127.0.0.1:42910"
        with patch("profkom_cli.checks.free_port", return_value=42910), \
                patch("profkom_cli.checks.disposable_api", return_value=nullcontext({})) as api, \
                patch("profkom_cli.checks.run_step", side_effect=[Result("build", 0), Result("e2e", 0)]) as run:
            list(run_checks(ROOT, self.tmp, env, "browser"))
        self.assertEqual(api.call_args.args[3], origin)
        for call in run.call_args_list:
            self.assertEqual(call.args[3]["VITE_REDIRECT_URL"], origin)
        self.assertEqual(run.call_args.args[3]["PROFKOM_E2E_PORT"], "42910")

    @staticmethod
    def execute_check(*args):
        output = StringIO()
        with redirect_stdout(output):
            status = profkom.execute(profkom.options(["check", *args, "--json"]))
        return status, json.loads(output.getvalue())

    def test_required_step_and_explicit_skip_policy(self):
        with patch("profkom.doctor", return_value=[]), patch("profkom.run_checks") as checks:
            checks.return_value = [Result("build", 0)]
            status, summary = self.execute_check("browser")
            self.assertNotEqual(status, 0)
            self.assertEqual(summary["not_run"], ["browser"])
            checks.return_value = [Result("backend", 0, passed=2, skipped=1)]
            self.assertEqual(self.execute_check("backend")[0], 0)
            status, summary = self.execute_check("backend", "--strict")
            self.assertNotEqual(status, 0)
            self.assertFalse(summary["passed"])

    def test_full_check_includes_browser_and_stops_on_failure(self):
        with patch("profkom.doctor", return_value=[]), patch("profkom.check_documents", return_value=[]), \
                patch("profkom.run_checks") as checks:
            checks.return_value = [Result("tools", 9)]
            status, summary = self.execute_check("all")
            self.assertEqual(status, 9)
            self.assertEqual(summary["not_run"], ["frontend", "backend", "integration", "browser"])
            checks.assert_called_once()

    def test_full_run_requires_every_suite(self):
        steps = (("tools",), ("lint", "unit"), ("backend",), ("integration",), ("build", "e2e"))
        with patch("profkom.doctor", return_value=[]), patch("profkom.check_documents", return_value=[]), \
                patch("profkom.run_checks", side_effect=[[Result(name, 0) for name in row] for row in steps]):
            status, summary = self.execute_check("all")
        self.assertEqual(status, 0)
        self.assertTrue(summary["passed"])
        self.assertEqual([step["step"] for step in summary["steps"]],
                         ["docs", "tools", "lint", "unit", "backend", "integration", "build", "e2e"])

    def test_modes_are_scoped_to_the_requested_suite(self):
        with patch("profkom.doctor", return_value=[]), patch("profkom.run_checks") as checks:
            checks.return_value = [Result("backend", 0, passed=1)]
            self.assertEqual(self.execute_check("backend", "--achievements")[0], 0)
            env = checks.call_args.args[2]
            self.assertEqual(env["ACHIEVEMENT_PILOT"], "1")
            self.assertEqual(env["VITE_ACHIEVEMENT_PILOT"], "true")
            checks.return_value = [Result("build", 0), Result("e2e", 0, passed=1)]
            self.assertEqual(self.execute_check("browser", "--winter")[0], 0)
            env = checks.call_args.args[2]
            self.assertEqual(env["VITE_WINTER_THEME"], "true")
            self.assertNotIn("ACHIEVEMENT_PILOT", env)
        for args in (["docs", "--achievements"], ["backend", "--winter"], ["all", "--winter"],
                     ["backend", "--herebot-python", "python"], ["frontend", "--herebot-source", "."]):
            with self.subTest(args=args), redirect_stderr(StringIO()), self.assertRaises(SystemExit) as exc:
                profkom.options(["check", *args])
            self.assertEqual(exc.exception.code, 2)

    def test_external_worker_is_explicit_and_needs_its_own_environment(self):
        with patch("profkom.doctor", return_value=[]), patch("profkom.run_checks") as checks:
            args = ("backend", "--herebot-source", str(self.tmp))
            status, report = self.execute_check(*args)
            self.assertEqual(status, 2)
            checks.assert_not_called()
            self.assertNotIn(str(self.tmp), json.dumps(report))
            (self.tmp / "core").mkdir()
            (self.tmp / "core/site_chat.py").touch()
            launcher = self.tmp / ".venv/bin/python"
            launcher.parent.mkdir(parents=True)
            launcher.symlink_to(sys.executable)
            checks.return_value = [Result("backend", 0, passed=1)]
            self.assertEqual(self.execute_check(*args)[0], 0)
            env = checks.call_args.args[2]
            self.assertEqual(env["PROFKOM_TASK_CHAT_BOT_PYTHON"], str(launcher))
            self.assertEqual(env["PROFKOM_TASK_CHAT_BOT_SOURCE"], str(self.tmp))

    def test_junit_reports_only_recognized_relative_files_for_skips(self):
        path = self.tmp / "suite.xml"
        path.write_text('<testsuite><testcase/><testcase classname="tests.test_example.TestCase">'
                        '<skipped message="private"/></testcase><testcase classname="test_example">'
                        '<skipped/></testcase><testcase classname="private"><skipped/></testcase></testsuite>')
        (self.tmp / "tests").mkdir()
        (self.tmp / "tests/test_example.py").touch()
        result = junit_result("backend", 0, path, self.tmp)
        self.assertEqual((result.passed, result.skipped), (1, 3))
        self.assertEqual(result.skipped_files, ["tests/test_example.py"])
        self.assertNotIn("private", json.dumps(result.report()))
