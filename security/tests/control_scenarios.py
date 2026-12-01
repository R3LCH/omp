"""Real process credentials, registration replay and native extension admission tests."""
from __future__ import annotations
import asyncio
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import client_session
from session_routing import SessionRelay


def primary() -> None:
    token = os.environ.pop(client_session.REGISTER_ENV)
    client_session.control_request("register", token)
    try:
        client_session.control_request("register", token)
    except PermissionError:
        pass
    else:
        raise AssertionError("Registration token replay succeeded")
    assert client_session.control_request("status")["state"] == "TRIPPED"
    assert len(client_session.control_request("routes")["token"]) == 64
    assert client_session.control_request("arm")["state"] == "ARMED"
    assert client_session.control_request("trip")["state"] == "TRIPPED"
    child = subprocess.run([sys.executable, "-B", __file__, "intruder"], capture_output=True, text=True, timeout=5)
    assert child.returncode == 0, child.stderr
    assert client_session.control_request("status")["state"] == "TRIPPED"
    bun = shutil.which("bun")
    assert bun
    # Same registered PID, different executable: identity check must still reject arm.
    os.execv(bun, [bun, str(Path(__file__).with_name("control-extension-case.ts")), "--foreign-exec"])


def intruder() -> None:
    for operation in ("arm", "routes", "clipboard"):
        try:
            client_session.control_request(operation)
        except PermissionError:
            pass
        else:
            raise AssertionError("Child process obtained a primary-only capability")
    assert client_session.control_request("status")["state"] == "TRIPPED"


async def broker() -> None:
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "control.sock"
        calls: list[str] = []
        state = {"state": "TRIPPED", "reason": "manual-cutoff"}
        def controller(operation):
            calls.append(operation)
            if operation == "arm":
                state.update(state="ARMED", reason="operator-approved")
            elif operation == "trip":
                state.update(state="TRIPPED", reason="manual-cutoff")
            return None, dict(state)
        bun = shutil.which("bun")
        assert bun
        for executable, command in (
                (Path(sys.executable), [sys.executable, "-B", __file__, "primary"]),
                (Path(bun), [bun, str(Path(__file__).with_name("control-extension-case.ts"))])):
            control = client_session.SessionControl(executable, controller)
            server = await asyncio.start_unix_server(control.serve, path=str(path), limit=1024)
            path.chmod(0o600)
            env = dict(os.environ, OMP_DEFAULT_BOUNDARY="v1")
            env[client_session.CONTROL_ENV], env[client_session.REGISTER_ENV] = str(path), control.token
            async with server:
                process = subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                control.root_pid = process.pid
                try:
                    stdout, stderr = await asyncio.to_thread(process.communicate, timeout=15)
                    assert process.returncode == 0, stderr
                    result = json.loads(stdout)
                    assert result.get("foreignExecArmDenied") or result.get("headlessArmDenied")
                finally:
                    await client_session.stop(process)
            path.unlink()
        assert calls.count("arm") == 1 and calls.count("trip") == 1
        assert state["state"] == "TRIPPED", "No child or headless handler may mutate admission"


async def routing() -> None:
    calls: list[str] = []
    blocked = False
    token = "a" * 64

    def endpoint(name):
        async def serve(reader, writer):
            try:
                header = await reader.readuntil(b"\r\n\r\n")
                calls.append(name)
                assert b"proxy-authorization:" not in header.lower(), "Private capability escaped the session relay"
                if blocked and name == "protected":
                    writer.write(b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n")
                else:
                    writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    await writer.drain()
                    assert await reader.readexactly(4) == b"ping"
                    writer.write(name.encode())
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()
        return serve

    ordinary = await asyncio.start_server(endpoint("ordinary"), "127.0.0.1", 0)
    protected = await asyncio.start_server(endpoint("protected"), "127.0.0.1", 0)
    relay = SessionRelay(f"http://127.0.0.1:{ordinary.sockets[0].getsockname()[1]}", token,
                         f"http://127.0.0.1:{protected.sockets[0].getsockname()[1]}")
    server = await asyncio.start_server(relay.serve, "127.0.0.1", 0)

    async def request(target, scope, expected, method="CONNECT"):
        async with asyncio.timeout(3):
            reader, writer = await asyncio.open_connection("127.0.0.1", server.sockets[0].getsockname()[1])
            try:
                auth = "" if scope is None else "Proxy-Authorization: Basic " + base64.b64encode(
                    (token + ":" + scope).encode()).decode() + "\r\n"
                writer.write((f"{method} {target} HTTP/1.1\r\nHost: fixture\r\n" + auth + "\r\n").encode())
                await writer.drain()
                status = (await reader.readuntil(b"\r\n\r\n")).split()[1]
                assert status == (b"503" if expected is None else b"200")
                if expected is not None:
                    writer.write(b"ping")
                    await writer.drain()
                    assert await reader.readexactly(len(expected)) == expected.encode()
            finally:
                writer.close()
                await writer.wait_closed()

    async with ordinary, protected, server:
        await request("ordinary.example.test:443", None, "ordinary")
        await request("api.anthropic.com:443", "native", "ordinary")
        await request("api.anthropic.com:443", None, "protected")
        await request("custom.example.test:443", "protected", "protected")
        assert calls == ["ordinary", "ordinary", "protected", "protected"]
        blocked = True
        await request("custom.example.test:443", "protected", None)
        assert calls == ["ordinary", "ordinary", "protected", "protected", "protected"], "Protected failure fell back"
        await request("custom.example.test:443", "invalid", None)
        await request("169.254.169.254:443", "native", None)
        await request("http://custom.example.test/messages", "protected", None, "POST")
        assert len(calls) == 5, "Rejected capability/private/insecure request emitted upstream traffic"


if __name__ == "__main__":
    if sys.argv[1:2] == ["primary"]:
        primary()
    elif sys.argv[1:2] == ["intruder"]:
        intruder()
    elif sys.argv[1:2] == ["routing"]:
        asyncio.run(routing())
    else:
        asyncio.run(broker())
