#!/usr/bin/env python3
"""Developer commands for the current checkout. No deployment, network setup or package install."""
from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True

from profkom_cli.checks import Result, run_checks, serve
from profkom_cli.documents import check_documents
from profkom_cli.options import ALL, REQUIRED_STEPS, ROOT, options
from profkom_cli.runtime import configure_checks, doctor, isolated_env


def execute(args, root: Path = ROOT):
    groups = (ALL if args.group == "all" else (args.group,)) if args.command == "check" else ()
    required = set(groups) if args.command == "check" else {getattr(args, "mode", "doctor")}
    results = []
    pending = list(groups)
    status = 0

    def record(result):
        results.append(result.report())
        if not args.json:
            print(json.dumps(results[-1], ensure_ascii=False), flush=True)

    try:
        with tempfile.TemporaryDirectory(prefix="profkom-") as directory:
            tmp = Path(directory)
            env = isolated_env(root, tmp)
            issues = doctor(
                root, env,
                backend=bool(required & {"doctor", "tools", "api", "backend", "integration", "browser"}),
                frontend=bool(required - {"docs", "tools", "backend"}),
                browser=bool(required & {"doctor", "browser"}),
            ) if groups != ("docs",) else []
            if args.command == "check":
                issues = issues + configure_checks(env, args)
            if args.command == "serve":
                if issues:
                    print("\n".join(issues), file=sys.stderr)
                    return 2
                return serve(root, env, args.mode)
            if args.command == "doctor" or issues:
                status = 2 if issues else 0
                record(Result("doctor", status, issue="\n".join(issues)))
            for group in groups:
                if status:
                    break
                if not args.json:
                    print("Проверка", group, flush=True)
                if group == "docs":
                    problems = check_documents(root)
                    steps = [Result(group, int(bool(problems)), issue="\n".join(problems))]
                else:
                    steps = run_checks(root, tmp, env, group, args.only)
                expected = REQUIRED_STEPS.get(group, (group,))
                if group == "frontend" and args.only:
                    expected = ("unit",)
                completed = []
                for result in steps:
                    completed.append(result.step)
                    if args.strict and result.skipped and not result.exit_code:
                        result.exit_code = 1
                        result.issue = "Пропуски в строгом режиме"
                    record(result)
                    if result.exit_code:
                        status = result.exit_code if result.exit_code > 0 else 1
                        break
                if not status and tuple(completed) != expected:
                    status = 1
                    record(Result(group, status, issue="Пропущен обязательный шаг"))
                    break
                pending.remove(group)
    except KeyboardInterrupt:
        status = 130
        if args.command == "serve":
            return status
        record(Result("interrupted", status))
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        status = 1
        # A subprocess exception can include the full command or sensitive output.
        if args.command == "serve":
            print(type(error).__name__, file=sys.stderr)
            return status
        record(Result(pending[0] if pending else "doctor", status, issue=type(error).__name__))
    summary = {"passed": status == 0 and not pending, "not_run": pending, "steps": results}
    if args.json:
        print(json.dumps(summary, ensure_ascii=False))
    elif pending:
        print("Не завершены группы", ", ".join(pending))
    return status


def interrupted(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    os.umask(0o077)
    signal.signal(signal.SIGTERM, interrupted)
    sys.exit(execute(options()))
