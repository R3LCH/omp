"""Isolated native client startup with a narrowly delegated operator-control channel."""
from __future__ import annotations

import asyncio
from collections.abc import Callable
import hmac
import json
import os
from pathlib import Path
import secrets
import shlex
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile

import privacy
import clipboard_input
import development_access
from host_policy import installed_manifest
from session_routing import ANTIGRAVITY_HOSTS, SessionRelay

CONTROL_ENV = "OMP_PRIVACY_CONTROL_SOCKET"
REGISTER_ENV = "OMP_PRIVACY_REGISTER_TOKEN"
Controller = Callable[[str], tuple[dict | None, dict]]


def descendant(pid: int, ancestor: int) -> bool:
    if ancestor <= 0:
        return False
    for _ in range(64):
        if pid == ancestor:
            return True
        if pid <= 1:
            return False
        try:
            line = next(item for item in Path(f"/proc/{pid}/status").read_text().splitlines()
                        if item.startswith("PPid:"))
            pid = int(line.split()[1])
        except (OSError, StopIteration, ValueError):
            return False
    return False


class SessionControl:
    """The one-use registration PID survives exec into the genuine native client."""
    def __init__(self, native: Path, controller: Controller = privacy.controller_command):
        self.native = native.resolve(strict=True)
        self.controller = controller
        self.token = secrets.token_hex(32)
        self.route_token = secrets.token_hex(32)
        self.input_dir: Path | None = None
        self.clipboard_lock = asyncio.Lock()
        self.root_pid = 0
        self.primary_pid: int | None = None

    def operator(self, pid: int) -> bool:
        if pid != self.primary_pid:
            return False
        try:
            return Path(f"/proc/{pid}/exe").resolve(strict=True) == self.native
        except OSError:
            return False

    async def serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        response: dict = {"ok": False, "reason": "control-refused"}
        try:
            peer = writer.get_extra_info("socket")
            pid, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            line = await asyncio.wait_for(reader.readuntil(b"\n"), 3)
            if len(line) > 256 or uid != os.getuid() or not descendant(pid, self.root_pid):
                raise PermissionError("Caller is not in this session")
            text = line[:-1].decode("ascii")
            operation, _, token = text.partition(" ")
            if operation == "register":
                if self.primary_pid is not None or not token or not hmac.compare_digest(token, self.token):
                    raise PermissionError("Registration refused")
                self.primary_pid, self.token = pid, ""
                response = {"ok": True}
            else:
                if text not in ("status", "arm", "trip", "routes", "clipboard"):
                    raise ValueError("Unknown control request")
                if operation != "status" and not self.operator(pid):
                    raise PermissionError("Only the primary native client may use operator capabilities")
                if operation == "routes":
                    response = {"ok": True, "token": self.route_token}
                elif operation == "clipboard":
                    if self.input_dir is None or not clipboard_input.interactive_pid(pid):
                        raise PermissionError("Interactive primary terminal required")
                    async with self.clipboard_lock:
                        response = {"ok": True, **await clipboard_input.capture(self.input_dir)}
                else:
                    _, state = await asyncio.to_thread(self.controller, operation)
                    response = {"ok": True, **state}
        except asyncio.CancelledError:
            raise
        except Exception:
            # No request token, PID, exception text, private route or account data is logged.
            pass
        try:
            writer.write(json.dumps(response).encode("ascii") + b"\n")
            await writer.drain()
        except (OSError, ConnectionError):
            pass
        finally:
            await privacy.close_writer(writer)


def control_request(operation: str, token: str = "") -> dict:
    if operation not in ("register", "status", "arm", "trip", "routes", "clipboard"):
        raise ValueError("Unknown privacy control operation")
    path = Path(os.environ[CONTROL_ENV])
    info = path.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Expected private operator socket")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(65 if operation == "arm" else 12 if operation == "clipboard" else 5)
        connection.connect(str(path))
        _, uid, _ = struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != os.getuid():
            raise ValueError("Unexpected operator broker owner")
        request = operation + (" " + token if operation == "register" else "")
        connection.sendall(request.encode("ascii") + b"\n")
        data = bytearray()
        while b"\n" not in data:
            chunk = connection.recv(1024)
            if not chunk or len(data) + len(chunk) > 2048:
                raise ValueError("Invalid operator broker response")
            data.extend(chunk)
    result = json.loads(data.split(b"\n", 1)[0])
    if not isinstance(result, dict) or result.get("ok") is not True:
        raise PermissionError("Operator control request refused")
    return result


async def stop(process: subprocess.Popen) -> None:
    if process.poll() is None:
        process.terminate()
        try:
            await asyncio.to_thread(process.wait, timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            await asyncio.to_thread(process.wait)


async def launch(arguments: list[str], builder: Callable, source: Path, native: Path) -> int:
    if sys.platform != "linux" or not shutil.which("bwrap"):
        raise ValueError("Linux bubblewrap required; no host fallback")
    # Static enforcement integrity is required, not live Claude admission.
    # An unavailable Claude controller must not disable unrelated providers.
    manifest = await asyncio.to_thread(installed_manifest)
    state = Path(os.environ.get("XDG_STATE_HOME", privacy.HOME / ".local/state")) / "omp-claude-privacy"
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix="session-", dir=state) as directory:
        runtime = Path(directory)
        operator = runtime / "operator"
        operator.mkdir(mode=0o700)
        control = SessionControl(native)
        control.input_dir = operator
        relay = SessionRelay(privacy.read_config()["proxy"], control.route_token)
        google = SessionRelay(
            os.environ.get("PI_PROXY_GOOGLE_ANTIGRAVITY") or os.environ.get("AG_LS_PROXY")
            or "http://127.0.0.1:53129", secrets.token_urlsafe(32), allowed_hosts=ANTIGRAVITY_HOSTS)
        control_path = operator / "control.sock"
        gateway = await asyncio.start_unix_server(
            relay.serve,
            path=str(runtime / "bridge.sock"))
        (runtime / "bridge.sock").chmod(0o600)
        google_gateway = await asyncio.start_unix_server(
            google.serve, path=str(runtime / "antigravity.sock"))
        (runtime / "antigravity.sock").chmod(0o600)
        broker = await asyncio.start_unix_server(control.serve, path=str(control_path), limit=1024)
        control_path.chmod(0o600)
        env = dict(os.environ, OMP_PRIVACY_HOST_NETNS=os.readlink("/proc/self/ns/net"))
        # The host broker retains desktop context solely for authenticated paste.
        # The genuine client and all of its descendants still receive none of it.
        for key in list(env):
            if key in ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "SSH_AUTH_SOCK", "SSH_CONNECTION",
                       "SSH_CLIENT", "DBUS_SESSION_BUS_ADDRESS", "HOSTNAME", "DESKTOP_STARTUP_ID") or key.startswith(
                           ("NM_", "WIFI_", "BSSID", "SSID", "DHCP4_", "DHCP6_")):
                env.pop(key, None)
        development_access.prepare(runtime, env)
        credentials = development_access.Credentials()
        credential_server = await asyncio.start_unix_server(
            credentials.serve, path=env[development_access.SOCKET_ENV])
        Path(env[development_access.SOCKET_ENV]).chmod(0o600)
        env[CONTROL_ENV], env[REGISTER_ENV] = str(control_path), control.token
        command = [sys.executable, str(source), "__session", str(runtime), "--", *arguments]
        async with gateway, google_gateway, broker, credential_server:
            process = subprocess.Popen(builder(runtime, command, manifest), env=env)
            control.root_pid = process.pid
            try:
                return await asyncio.to_thread(process.wait)
            finally:
                await stop(process)


async def inside(runtime: Path, arguments: list[str], source: Path) -> int:
    if not all(privacy.namespace_report().values()):
        raise ValueError("Required production namespace checks failed")
    server = await asyncio.start_server(
        lambda r, w: privacy.serve_inside(r, w, str(runtime / "bridge.sock")), "127.0.0.1", 0)
    proxy = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
    google_server = await asyncio.start_server(
        lambda r, w: privacy.serve_inside(r, w, str(runtime / "antigravity.sock")), "127.0.0.1", 0)
    google_proxy = f"http://127.0.0.1:{google_server.sockets[0].getsockname()[1]}"
    env = dict(os.environ)
    for key in list(env):
        if key.upper().endswith("_PROXY") or key.startswith(("PI_PROXY", "OTEL_")) or key in (
                "DBUS_SESSION_BUS_ADDRESS", "OMP_DAEMON_PROJECT_DIR", "OMP_DAEMON_RUNTIME_DIR",
                "OMP_DAEMON_IDLE_GRACE_MS", "NODE_TLS_REJECT_UNAUTHORIZED", "SSLKEYLOGFILE", "ANTHROPIC_LOG"):
            env.pop(key, None)
    env.update({"HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "ALL_PROXY": proxy,
                "http_proxy": proxy, "https_proxy": proxy, "all_proxy": proxy,
                "NO_PROXY": "localhost,127.0.0.1,::1", "no_proxy": "localhost,127.0.0.1,::1",
                "PI_PROXY": proxy, "PI_PROXY_ANTHROPIC": proxy,
                "PI_PROXY_GOOGLE_ANTIGRAVITY": google_proxy, "TZ": "UTC", "LANG": "C.UTF-8",
                "LC_ALL": "C.UTF-8", "XDG_STATE_HOME": str(runtime / "state"),
                "XDG_CACHE_HOME": str(runtime / "cache"),
                "XDG_RUNTIME_DIR": os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")})
    development_access.configure_tools(runtime, proxy, env)
    for target in (runtime / "state/omp", runtime / "cache/omp"):
        target.mkdir(parents=True, exist_ok=True, mode=0o700)
    profile = privacy.CONFIG_DIR / "firefox"
    privacy.browser_prefs(profile, server.sockets[0].getsockname()[1])
    firefox = shutil.which("firefox")
    if not firefox:
        raise ValueError("Dedicated native authentication browser is required")
    opener = runtime / "bin/xdg-open"
    privacy.private_file(opener, "#!/bin/sh\nexec " + shlex.quote(firefox) + " --no-remote --profile "
                         + shlex.quote(str(profile)) + ' "$@"\n')
    opener.chmod(0o700)
    env["PATH"] = str(opener.parent) + os.pathsep + env["PATH"]
    env["BROWSER"] = str(opener)
    privacy.private_file(runtime / "omp-config.json", json.dumps({"telemetry": {"otlpExportEnabled": False}}))
    # The root gate, not a client startup HTTPS probe, owns actual admission.
    # No provider/route request is made merely to display the blocked native UI.
    os.environ.pop(REGISTER_ENV, None)
    async with server, google_server:
        process = subprocess.Popen([sys.executable, str(source), "__native", *arguments], env=env)
        try:
            return await asyncio.to_thread(process.wait)
        finally:
            await stop(process)
