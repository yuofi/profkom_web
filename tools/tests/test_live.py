"""Use only loopback listeners and one-off synthetic storage."""

from pathlib import Path
import signal
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import Mock, call, patch
from urllib.parse import urlsplit

from profkom_cli.live import HOST, _stop_group, _wait_ready, disposable_api, free_port, process


ROOT = Path(__file__).resolve().parents[2]


def listening(port):
    with socket.socket() as sock:
        sock.settimeout(0.5)
        return sock.connect_ex((HOST, port)) == 0


class LifecycleTests(unittest.TestCase):
    def test_skip_reserved_and_frontend_ports(self):
        with patch("profkom_cli.live.socket.socket") as make_socket:
            sock = make_socket.return_value.__enter__.return_value
            sock.getsockname.side_effect = [(HOST, port) for port in (15173, 18000, 3000, 41000)]
            self.assertEqual(free_port(exclude=3000), 41000)

    def test_foreign_listener_is_rejected(self):
        child = Mock()
        child.poll.return_value = None
        with TemporaryDirectory() as tmp, patch("profkom_cli.live.HTTPConnection") as conn:
            response = conn.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"nonce":"other-run"}'
            for nonce in ("this-run", None):
                with self.subTest(integration=bool(nonce)), self.assertRaises(RuntimeError):
                    _wait_ready(child, 23456, nonce, Path(tmp) / "missing.log")

    def test_interrupt_stops_descendant_even_when_launcher_exited(self):
        # Model a package manager that left its preview server behind.
        listener = (
            "import socket, time, pathlib; s = socket.socket(); s.bind(('127.0.0.1', 0)); "
            "s.listen(); pathlib.Path('port').write_text(str(s.getsockname()[1])); time.sleep(20)"
        )
        launcher = f"import subprocess, sys; subprocess.Popen([sys.executable, '-I', '-c', {listener!r}])"
        with TemporaryDirectory() as tmp:
            with self.assertRaises(KeyboardInterrupt):
                with process(
                    [sys.executable, "-I", "-c", launcher], cwd=tmp, env={}, stdout=subprocess.DEVNULL,
                ) as child:
                    self.assertEqual(child.wait(timeout=10), 0)
                    marker = Path(tmp) / "port"
                    deadline = time.monotonic() + 5
                    while not (marker.exists() and marker.stat().st_size):
                        if time.monotonic() > deadline:
                            self.fail("Synthetic child did not take its port")
                        time.sleep(0.02)
                    port = int(marker.read_text())
                    self.assertTrue(listening(port))
                    raise KeyboardInterrupt
            self.assertFalse(listening(port))

    def test_real_api_isolated_and_stopped_after_client_failure(self):
        from profkom_cli.runtime import backend_python, isolated_env

        for integration in (False, True):
            with self.subTest(integration=integration), TemporaryDirectory() as tmp:
                root = Path(tmp)
                env = isolated_env(ROOT, root)
                env["TMPDIR"] = str(root)
                web = free_port()
                with self.assertRaisesRegex(RuntimeError, "^synthetic client failure$"):
                    with disposable_api(
                        ROOT, backend_python(ROOT), env, f"http://{HOST}:{web}", integration=integration,
                    ) as client:
                        port = urlsplit(client["VITE_BACKEND_URL"]).port
                        self.assertNotEqual(port, web)
                        self.assertTrue(listening(port))
                        self.assertEqual("PROFKOM_TEST_API_ORIGIN" in client, integration)
                        self.assertEqual(bool(client.get("PROFKOM_TEST_API_NONCE")), integration)
                        self.assertEqual(len(list(root.glob("profkom-api-*/site.db"))), 1)
                        raise RuntimeError("synthetic client failure")
                self.assertFalse(listening(port))
                self.assertFalse(list(root.glob("profkom-api-*")))

    def test_group_disappears_after_transient_denial_of_probe(self):
        child = Mock(pid=4321)
        with patch("profkom_cli.live.os.killpg", side_effect=[None, PermissionError, ProcessLookupError]) as send:
            _stop_group(child)
        self.assertEqual(send.call_args_list, [call(child.pid, signal.SIGTERM), call(child.pid, 0), call(child.pid, 0)])

    def test_persistent_group_permission_failure_is_reported_without_killing(self):
        child = Mock(pid=4321)
        with patch("profkom_cli.live.os.killpg", side_effect=[None, PermissionError]) as send, \
                patch("profkom_cli.live.time.monotonic", side_effect=[1, 7]), self.assertRaises(PermissionError):
            _stop_group(child)
        self.assertEqual(send.call_args_list, [call(child.pid, signal.SIGTERM), call(child.pid, 0)])

    def test_single_process_waits_without_group_probes(self):
        with patch("profkom_cli.live.os.killpg", side_effect=PermissionError):
            with process([sys.executable, "-I", "-c", "import time; time.sleep(20)"], cwd=ROOT,
                         env={}, stdout=subprocess.DEVNULL, single=True) as child:
                self.assertIsNone(child.poll())
            self.assertIsNotNone(child.returncode)
