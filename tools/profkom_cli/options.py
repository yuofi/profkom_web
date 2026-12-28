"""Parse developer commands without starting any process or reading external configuration."""
import argparse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ALL = ("docs", "tools", "frontend", "backend", "integration", "browser")
REQUIRED_STEPS = {"frontend": ("lint", "unit"), "browser": ("build", "e2e")}


def options(argv=None, *, root=ROOT):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("doctor", allow_abbrev=False).add_argument("--json", action="store_true")
    commands.add_parser("serve").add_argument("mode", choices=("demo", "api"))
    check = commands.add_parser("check", allow_abbrev=False)
    check.add_argument("group", choices=(*ALL, "build", "all"))
    check.add_argument("--json", action="store_true")
    check.add_argument("--only", help="Test file relative to backend/ or frontend/. pytest node IDs are accepted.")
    check.add_argument("--strict", action="store_true", help="Treat every skipped test as a failure")
    check.add_argument("--achievements", action="store_true", help="Enable the achievement pilot for this run")
    check.add_argument("--winter", action="store_true", help="Enable the winter build")
    check.add_argument("--herebot-source", type=Path, help="Local HereBot checkout for backend worker tests")
    check.add_argument("--herebot-python", type=Path, help="HereBot interpreter (default: .venv/bin/python in checkout)")
    args = parser.parse_args(argv)
    if args.command != "check":
        return args
    if args.achievements and args.group not in ("backend", "frontend", "build", "integration", "browser"):
        parser.error("--achievements requires one application suite")
    if args.winter and args.group not in ("build", "browser"):
        parser.error("--winter requires build or browser")
    if args.herebot_python and not args.herebot_source:
        parser.error("--herebot-python requires --herebot-source")
    if args.herebot_source and args.group != "backend":
        parser.error("--herebot-source requires backend")
    if args.only is not None:
        if args.group not in ("frontend", "backend", "integration", "browser"):
            parser.error("--only requires a single test suite")
        base = root / ("backend" if args.group == "backend" else "frontend")
        path = args.only.split("::", 1)[0] if args.group == "backend" else args.only
        file = (base / path).resolve()
        suffixes = (".py",) if args.group == "backend" else (".ts", ".tsx")
        if (path.startswith("-") or Path(path).is_absolute() or not file.is_relative_to(base)
                or not file.is_file() or file.suffix not in suffixes):
            parser.error("--only requires an existing test file inside the selected project")
    return args
