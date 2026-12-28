"""Run installed test tools. Only structured counts leave the private workspace."""
from __future__ import annotations

from contextlib import nullcontext
from dataclasses import asdict, dataclass, field
from pathlib import Path
import re
import subprocess
import tempfile
from xml.etree import ElementTree

from .live import disposable_api, free_port, process
from .runtime import TEST_SCRIPTS, backend_python


@dataclass
class Result:
    step: str
    exit_code: int
    passed: int = 0
    failed: int = 0
    skipped: int = 0
    issue: str = ""
    skipped_files: list[str] = field(default_factory=list)

    def report(self):
        return asdict(self)


def _test_file(case, cwd):
    # Only report recognized source files, never a case title, parameters or skip reason.
    name = case.get("classname", "")
    match = re.fullmatch(r"(?:tests\.)?(test_\w+)(?:\.\w+)*", name)
    if match:
        name = f"tests/{match[1]}.py"
    elif not re.fullmatch(r"(?:[\w-]+/)*[\w.-]+\.(?:spec|test)\.tsx?", name):
        return None
    for base in (cwd, cwd / "e2e"):
        path = base / name
        if path.is_file() and path.resolve().is_relative_to(cwd.resolve()):
            return path.relative_to(cwd).as_posix()
    return None


def junit_result(step: str, code: int, report: Path, cwd: Path | None = None) -> Result:
    try:
        cases = list(ElementTree.parse(report).iter("testcase"))
    except (OSError, ElementTree.ParseError):
        return Result(step, code or 1, issue="Нет корректного отчёта JUnit")
    skipped = sum(case.find("skipped") is not None for case in cases)
    failed = sum(case.find("failure") is not None or case.find("error") is not None for case in cases)
    passed = len(cases) - skipped - failed
    result = Result(step, code, passed, failed, skipped)
    if cwd and skipped:
        result.skipped_files = sorted({path for case in cases if case.find("skipped") is not None
                                       and (path := _test_file(case, cwd))})
    if failed or passed <= 0:
        result.exit_code = code or 1
        if not failed:
            result.issue = "Ни один тест не выполнен"
    return result


def run_step(step, args, cwd, env, *, report=None, timeout=1800):
    # Raw output may contain a request body or a URL. Never replay it into a report.
    with tempfile.TemporaryFile(dir=env["TMPDIR"]) as stream:
        with process(args, cwd=cwd, env=env, stdout=stream) as child:
            code = child.wait(timeout=timeout)
        if report is not None:
            return junit_result(step, code, report, cwd)
        if step == "tools":
            stream.seek(0)
            output = stream.read().decode(errors="replace")
            total = re.search(r"^Ran (\d+) tests? in ", output, re.M)
            skipped = re.search(r"skipped=(\d+)", output)
            count = int(total[1]) if total else 0
            omissions = int(skipped[1]) if skipped else 0
            return Result(step, code or int(not count or omissions > 0),
                          passed=count - omissions if code == 0 else 0, skipped=omissions)
        return Result(step, code)


def test_args(root, env, step, report, selection):
    if step == "backend":
        return [backend_python(root), "-m", "pytest", selection or "tests", "-q",
                "-p", "no:cacheprovider", "--basetemp", str(report.parent / "pytest"),
                "--junitxml", str(report)]
    args = ["npm", "run", TEST_SCRIPTS[step], "--"]
    if step == "unit":
        args += ["--run"]
    if step == "e2e":
        env["PLAYWRIGHT_JUNIT_OUTPUT_FILE"] = str(report)
        args.append("--reporter=junit")
    else:
        args += ["--reporter=junit", "--outputFile", str(report)]
    if selection:
        args.append(selection)
    return args


def run_checks(root: Path, tmp: Path, env: dict, group: str, selection=None):
    """Yield every requested step, stopping on failure. Browser always gets a fresh build."""
    python = backend_python(root)
    frontend = root / "frontend"
    if group == "tools":
        yield run_step("tools", [python, "-m", "unittest", "discover", "-s", "tests"],
                       root / "tools", env)
        return
    if group == "frontend" and not selection:
        result = run_step("lint", ["npm", "run", "lint"], frontend, env)
        yield result
        if result.exit_code:
            return
    client = env.copy()
    if group in ("integration", "browser"):
        port = free_port()
        client["VITE_REDIRECT_URL"] = f"http://127.0.0.1:{port}"
        if group == "browser":
            client["PROFKOM_E2E_PORT"] = str(port)
    if group in ("build", "browser"):
        result = run_step("build", ["npm", "run", "build"], frontend, client)
        if result.exit_code == 0 and not (tmp / "dist/index.html").is_file():
            result = Result("build", 1, issue="Сборка не создала index.html")
        yield result
        if result.exit_code or group == "build":
            return
    step = {"frontend": "unit", "browser": "e2e"}.get(group, group)
    cwd = root / "backend" if group == "backend" else frontend
    api = (disposable_api(root, python, env, client["VITE_REDIRECT_URL"],
                          integration=group == "integration")
           if group in ("integration", "browser") else nullcontext({}))
    with api as additions:
        client.update(additions)
        report = tmp / f"{step}.xml"
        args = test_args(root, client, step, report, selection)
        result = run_step(step, args, cwd, client, report=report)
    yield result


def serve(root: Path, env: dict, mode: str):
    port = free_port()
    origin = f"http://127.0.0.1:{port}"
    api = (disposable_api(root, backend_python(root), env, origin, integration=False)
           if mode == "api" else nullcontext({}))
    with api as additions:
        client = dict(env, **additions, VITE_REDIRECT_URL=origin, VITE_ENVIRONMENT="development",
                      VITE_DEMO_MODE="true" if mode == "demo" else "false")
        args = ["npm", "run", "dev", "--", "--host", "127.0.0.1", "--port", str(port), "--strictPort"]
        with process(args, cwd=root / "frontend", env=client, stdout=subprocess.DEVNULL) as child:
            print(f"Запуск {mode} на {origin}. Ctrl+C остановит стенд.", flush=True)
            return child.wait()
