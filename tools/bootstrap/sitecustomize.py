"""Loaded via PYTHONPATH only in isolated verification processes."""
import socket

try:
    import dotenv
    import dotenv.main
except ImportError:
    pass
else:
    # Includes the python-dotenv reader used by pydantic-settings.
    dotenv.load_dotenv = dotenv.main.load_dotenv = lambda *a, **kw: False
    dotenv.dotenv_values = dotenv.main.dotenv_values = lambda *a, **kw: {}


_local = {"localhost", "127.0.0.1", "::1"}
_lookup = socket.getaddrinfo


def _lookup_local(host, *args, **kwargs):
    if host not in _local | {None, "", "0.0.0.0", "::"}:
        raise RuntimeError("External DNS is disabled in local checks")
    return _lookup(host, *args, **kwargs)


def _local_only(connect):
    def checked(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6) and address[0] not in _local:
            raise RuntimeError("External connections are disabled in local checks")
        return connect(sock, address)
    return checked


socket.getaddrinfo = _lookup_local
socket.socket.connect = _local_only(socket.socket.connect)
socket.socket.connect_ex = _local_only(socket.socket.connect_ex)
