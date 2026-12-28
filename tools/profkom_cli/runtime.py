"""Choose installed runtimes and isolate child processes from the operator's settings."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


TEST_SCRIPTS = {"unit": "test", "integration": "test:integration", "e2e": "test:e2e"}
NPM_SCRIPTS = ("dev", "lint", "build", *TEST_SCRIPTS.values())
CONFIGS = (
    "backend/requirements.txt", "backend/pytest.ini", "backend/tests/conftest.py",
    "backend/tests/live_api.py", "frontend/tsconfig.json", "frontend/eslint.config.js",
    "frontend/package-lock.json", "frontend/vite.config.ts", "frontend/vitest.config.ts",
    "frontend/vitest.integration.config.ts", "frontend/playwright.config.ts",
    "tools/bootstrap/sitecustomize.py",
)


def backend_python(root: Path) -> str:
    local = root / "backend/.venv/bin/python"
    override = os.environ.get("PROFKOM_PYTHON")
    if override:
        return str(Path(shutil.which(override) or override).absolute())
    return str(local) if local.is_file() else sys.executable


def isolated_env(root: Path, tmp: Path) -> dict[str, str]:
    # Allow-list instead of forwarding cloud, proxy, provider or shell configuration.
    env = {k: os.environ[k] for k in ("PATH", "LANG", "LC_ALL", "NGINX_BIN", "PROFKOM_BROWSER")
           if k in os.environ}
    home = tmp / "home"
    home.mkdir(exist_ok=True, mode=0o700)
    env.update(
        HOME=str(home), TMPDIR=str(tmp), PYTHONPATH=str(root / "tools/bootstrap"),
        PYTEST_DISABLE_PLUGIN_AUTOLOAD="1", PYTHONDONTWRITEBYTECODE="1",
        PYTHONNOUSERSITE="1", AWS_EC2_METADATA_DISABLED="true", APP_ENV="test",
        DATABASE_PATH=str(tmp / "synthetic.db"), S3_ENDPOINT="http://127.0.0.1:1",
        # Leave VK_CLIENT_ID unset. The pytest fixture owns the ID matched by mock_vk.
        S3_REGION_NAME="test", ADMIN_NAME="", ADMIN_PASSWORD="",
        PROFKOM_CHECK_DIR=str(tmp), PROFKOM_PYTHON=backend_python(root),
        npm_config_offline="true", npm_config_audit="false",
        npm_config_update_notifier="false", npm_config_userconfig=os.devnull,
        VITE_ENVIRONMENT="production", VITE_APP_ID="0", VITE_DEMO_MODE="false",
        VITE_BACKEND_URL="http://127.0.0.1:1", VITE_REDIRECT_URL="http://127.0.0.1:1",
        NO_COLOR="1",
    )
    return env


def configure_checks(env: dict[str, str], args) -> list[str]:
    """Optional checks are selected explicitly, never inherited from the shell."""
    if args.achievements:
        env.update(ACHIEVEMENT_PILOT="1", VITE_ACHIEVEMENT_PILOT="true")
    if args.winter:
        env["VITE_WINTER_THEME"] = "true"
    if args.herebot_source:
        source = args.herebot_source.absolute()
        # A venv interpreter is usually a symlink. Resolving it loses its site-packages.
        python = (args.herebot_python or source / ".venv/bin/python").absolute()
        if not (source / "core/site_chat.py").is_file() or not python.is_file() or not os.access(python, os.X_OK):
            return ["Нужны локальный HereBot с core/site_chat.py и его исполняемый Python"]
        env.update(PROFKOM_TASK_CHAT_BOT_SOURCE=str(source), PROFKOM_TASK_CHAT_BOT_PYTHON=str(python))
    return []


def contract_issues(root: Path) -> list[str]:
    issues = [f"Отсутствует {name}" for name in CONFIGS if not (root / name).is_file()]
    try:
        manifest = json.loads((root / "frontend/package.json").read_text())
    except (OSError, ValueError):
        return issues + ["Недоступен frontend/package.json"]
    scripts = manifest.get("scripts") if isinstance(manifest, dict) else None
    for key in NPM_SCRIPTS:
        value = scripts.get(key) if isinstance(scripts, dict) else None
        if not isinstance(value, str) or not value.strip():
            issues.append(f"Нет npm-команды {key}")
    return issues


def _probe(args: list[str], env: dict[str, str]) -> str:
    try:
        return subprocess.check_output(args, stderr=subprocess.DEVNULL, env=env,
                                       text=True, timeout=15).strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def doctor(root: Path, env: dict[str, str], *, backend=True, frontend=True, browser=True) -> list[str]:
    issues = contract_issues(root)
    if backend:
        python = backend_python(root)
        if not _probe([python, "--version"], env).startswith("Python 3.12."):
            issues.append("Нужен Python 3.12 в backend/.venv или PROFKOM_PYTHON")
        elif not _probe([python, "-c", "import pytest, fastapi, sqlalchemy, uvicorn, boto3, dotenv; print(1)"], env):
            issues.append("Проверьте установку backend/requirements.txt")
    if frontend:
        if not _probe(["node", "--version"], env).startswith("v24."):
            issues.append("Нужен Node 24 в PATH")
        if not shutil.which("npm", path=env.get("PATH")):
            issues.append("Нужен npm в PATH")
        for binary in ("vite", "vitest", "tsc", "eslint", "playwright"):
            if not os.access(root / "frontend/node_modules/.bin" / binary, os.X_OK):
                issues.append(f"Нет {binary} в frontend/node_modules, проверьте установку npm ci")
    if browser:
        path = env.get("PROFKOM_BROWSER", "")
        if not Path(path).is_file() or not os.access(path, os.X_OK):
            issues.append("Укажите PROFKOM_BROWSER с путём к установленному Chromium")
    return issues
