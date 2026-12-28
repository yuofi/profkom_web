"""Loopback-only test API and lifetime of CLI-owned POSIX process groups."""

from contextlib import contextmanager, suppress
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import subprocess
from tempfile import TemporaryDirectory
import time


HOST = "127.0.0.1"
RESERVED_PORTS = {15173, 18000}


def free_port(*, exclude: int | None = None) -> int:
    """Choose a candidate. The child must bind this exact port and prove ownership."""
    for _ in range(20):
        with socket.socket() as sock:
            sock.bind((HOST, 0))
            port = sock.getsockname()[1]
        if port not in RESERVED_PORTS and port != exclude:
            return port
    raise RuntimeError("No available loopback port")


@contextmanager
def process(args, *, cwd, env, stdout, single=False):
    """Keep npm's grandchildren in the same private group even if npm exits first."""
    child = subprocess.Popen(
        args, cwd=cwd, env=env, stdout=stdout, stderr=subprocess.STDOUT, start_new_session=True,
    )
    try:
        yield child
    finally:
        if single:
            # live_api runs one uvicorn process. Wait on our child directly:
            # macOS can deny a group probe while the process is exiting.
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
        else:
            _stop_group(child)


def _stop_group(child):
    with suppress(ProcessLookupError):
        os.killpg(child.pid, signal.SIGTERM)
    deadline = time.monotonic() + 5
    with suppress(subprocess.TimeoutExpired):
        child.wait(timeout=5)
    while True:
        try:
            os.killpg(child.pid, 0)
        except ProcessLookupError:
            break
        except PermissionError:
            # On macOS an exiting group can briefly report EPERM before ESRCH.
            # Retry only the probe. Never escalate a denied probe to SIGKILL.
            if time.monotonic() >= deadline:
                raise
        else:
            if time.monotonic() >= deadline:
                with suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGKILL)
                break
        time.sleep(0.05)
    child.wait(timeout=5)


def _wait_ready(child, port: int, nonce: str | None, request_log: Path) -> None:
    # Browser tests use normal pagination and have no integration-only nonce route.
    # The disposable server can attest to our probe in its private request log.
    path = "/_test/integration-nonce" if nonce else "/_test/ready-" + secrets.token_hex(16)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if child.poll() is not None:
            raise RuntimeError(f"Disposable API exited during startup (code {child.returncode})")
        # A direct connection avoids proxy environment variables and following redirects.
        conn = HTTPConnection(HOST, port, timeout=1)
        try:
            conn.request("GET", path)
            response = conn.getresponse()
            body = response.read(4096)
        except (OSError, HTTPException):
            time.sleep(0.1)
            continue
        finally:
            conn.close()
        if nonce:
            try:
                matches = response.status == 200 and json.loads(body) == {"nonce": nonce}
            except ValueError:
                matches = False
        else:
            matches = request_log.exists() and f"GET {path}" in request_log.read_text().splitlines()
        if not matches or child.poll() is not None:
            raise RuntimeError("Loopback listener is not the expected disposable API")
        return
    raise TimeoutError("Disposable API startup timed out")


@contextmanager
def disposable_api(
    root: Path, python: str, env: dict[str, str], frontend_origin: str, *, integration: bool,
):
    """Yield client environment additions only after this run's server is ready."""
    match = re.fullmatch(r"http://(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})", frontend_origin)
    if not match or int(match[1]) > 65535 or int(match[1]) in RESERVED_PORTS:
        raise RuntimeError("A local HTTP frontend origin with a permitted port is required")
    port = free_port(exclude=int(match[1]))
    origin = f"http://{HOST}:{port}"
    client = {"VITE_BACKEND_URL": origin}
    server = {**env, "BROWSER_AUTH_ORIGIN": frontend_origin}
    nonce = secrets.token_hex(16) if integration else None
    with TemporaryDirectory(prefix="profkom-api-", dir=env.get("TMPDIR")) as directory:
        folder = Path(directory)
        server.update(TMPDIR=directory, DATABASE_PATH=str(folder / "site.db"))
        request_log = folder / "requests.log"
        args = [
            python, "tests/live_api.py", "--port", str(port),
            "--frontend-origin", frontend_origin, "--database", str(folder / "site.db"),
        ]
        if nonce:
            args.append("--integration-suite")
            server["PROFKOM_TEST_API_NONCE"] = nonce
            client.update(PROFKOM_TEST_API_ORIGIN=origin, PROFKOM_TEST_API_NONCE=nonce)
        else:
            args.extend(["--request-log", str(request_log)])
        # live_api prints its nonce on startup. Keep that out of logs and reports.
        with process(args, cwd=root / "backend", env=server, stdout=subprocess.DEVNULL, single=True) as child:
            _wait_ready(child, port, nonce, request_log)
            yield client
            if child.poll() is not None:
                raise RuntimeError("Disposable API stopped before checks completed")
