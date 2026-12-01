"""Behavior assertions run by the native Bun reporter; all upstreams are local."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import copy
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import gate
import host_policy
import native_transport
import privacy

PIN = "8.8.8.8"  # Synthetic fixture value, never a detected machine egress.
SERVER_FRAME = bytes(reversed(range(256))) * 4096


async def eof(reader):
    try:
        assert await asyncio.wait_for(reader.read(1), 2) == b""
    except (ConnectionResetError, BrokenPipeError):
        pass


@asynccontextmanager
async def laboratory(*, witness=None, resolver=None, approved=frozenset({PIN})):
    with tempfile.TemporaryDirectory() as directory:
        state = {"ip": PIN, "down": False, "requests": 0}
        closed = asyncio.Queue()
        tasks = set()

        async def upstream(reader, writer):
            task = asyncio.current_task()
            tasks.add(task)
            try:
                header = await reader.readuntil(b"\r\n\r\n")
                assert header.startswith(b"CONNECT 1.1.1.1:443 HTTP/1.1\r\n")
                state["requests"] += 1
                writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await writer.drain()
                while True:
                    length = struct.unpack("!I", await reader.readexactly(4))[0]
                    data = await reader.readexactly(length)
                    writer.write(hashlib.sha256(data).digest() + SERVER_FRAME)
                    await writer.drain()
            except (asyncio.IncompleteReadError, ConnectionResetError, BrokenPipeError):
                pass
            finally:
                closed.put_nowait(True)
                await privacy.close_writer(writer)
                tasks.discard(task)

        async with await asyncio.start_server(upstream, "127.0.0.1", 0) as target:
            def observe(_proxy):
                if state["down"]:
                    raise OSError("synthetic local witness unavailable")
                return frozenset({state["ip"]})
            proxy = "http://127.0.0.1:" + str(target.sockets[0].getsockname()[1])
            controller = gate.Gate(approved, Path(directory) / "state.json", proxy,
                witness=witness or observe, resolver=resolver or (lambda _proxy, _host: "1.1.1.1"))
            original_state = controller.state_path
            async with await asyncio.start_server(controller.connect, "127.0.0.1", 0) as frontend:
                async def connect(authority="api.anthropic.com:443"):
                    reader, writer = await asyncio.open_connection("127.0.0.1", frontend.sockets[0].getsockname()[1])
                    writer.write(f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n".encode())
                    await writer.drain()
                    header = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
                    return reader, writer, header
                try:
                    yield controller, state, connect, closed
                finally:
                    controller.state_path = original_state
                    controller.trip("fixture-stopped")
            if tasks:
                await asyncio.wait_for(asyncio.gather(*tuple(tasks), return_exceptions=True), 2)


async def exchange(reader, writer):
    data = bytes(range(256)) * 8192
    writer.write(struct.pack("!I", len(data)) + data)
    await writer.drain()
    result = await asyncio.wait_for(reader.readexactly(32 + len(SERVER_FRAME)), 5)
    assert result[:32] == hashlib.sha256(data).digest()
    assert result[32:] == SERVER_FRAME


async def drift():
    async with laboratory() as (controller, state, connect, closed):
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 503") and state["requests"] == 0
        await privacy.close_writer(writer)
        await controller.arm()
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 200")
        await exchange(reader, writer)
        state["ip"] = "1.1.1.1"
        assert not await controller.check(controller.generation)
        await eof(reader)
        await asyncio.wait_for(closed.get(), 2)
        await privacy.close_writer(writer)
        before = state["requests"]
        _, rejected, header = await connect()
        assert header.startswith(b"HTTP/1.1 503") and state["requests"] == before
        await privacy.close_writer(rejected)
        assert controller.approved == frozenset({PIN}) and controller.phase == "TRIPPED"
        state["ip"] = PIN
        monitor = asyncio.create_task(controller.monitor(0.01))
        await asyncio.sleep(0.05)
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        assert controller.phase == "TRIPPED"  # Recovery is never an automatic re-arm.
        await controller.arm()
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 200")
        await exchange(reader, writer)
        await privacy.close_writer(writer)


async def loss():
    async with laboratory() as (controller, state, connect, closed):
        await controller.arm()
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 200")
        await exchange(reader, writer)
        state["down"] = True
        assert not await controller.check(controller.generation)
        await eof(reader)
        await asyncio.wait_for(closed.get(), 2)
        await privacy.close_writer(writer)
        _, rejected, header = await connect()
        assert header.startswith(b"HTTP/1.1 503") and state["requests"] == 1
        await privacy.close_writer(rejected)
        assert controller.phase == "TRIPPED" and controller.reason == "egress-unavailable"


async def cancellation():
    async with laboratory() as (controller, state, connect, closed):
        await controller.arm()
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 200")
        await exchange(reader, writer)
        await privacy.close_writer(writer)
        await asyncio.wait_for(closed.get(), 2)
        assert controller.phase == "ARMED"
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 200")
        await exchange(reader, writer)
        await privacy.close_writer(writer)


async def persistence():
    async with laboratory() as (controller, state, connect, _closed):
        # A directory cannot be truncated as a file, even in a root-run CI.
        controller.state_path = controller.state_path.parent
        try:
            await controller.arm()
        except OSError:
            pass
        else:
            raise AssertionError("Failed state persistence must refuse arming")
        assert controller.phase == "TRIPPED"
        _, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 503") and state["requests"] == 0
        await privacy.close_writer(writer)


async def stale_dns():
    started, release = threading.Event(), threading.Event()
    def resolve(_proxy, _host):
        started.set()
        if not release.wait(3):
            raise TimeoutError("Fixture release missing")
        return "1.1.1.1"
    async with laboratory(resolver=resolve) as (controller, state, connect, _closed):
        await controller.arm()
        pending = asyncio.create_task(connect())
        assert await asyncio.to_thread(started.wait, 2)
        controller.trip("fixture-network-changed")
        release.set()
        try:
            _reader, writer, _header = await pending
        except (asyncio.IncompleteReadError, ConnectionResetError):
            pass
        else:
            await privacy.close_writer(writer)
        await asyncio.sleep(0.03)
        assert controller.phase == "TRIPPED" and state["requests"] == 0


async def slow_probe():
    calls = 0
    completed = threading.Event()
    def observe(_proxy):
        nonlocal calls
        calls += 1
        if calls == 2:
            time.sleep(2.1)
            completed.set()
        return frozenset({PIN})
    async with laboratory(witness=observe) as (controller, _state, _connect, _closed):
        await controller.arm()
        monitor = asyncio.create_task(controller.monitor(0.01))
        try:
            assert await asyncio.to_thread(completed.wait, 4)
            await asyncio.sleep(0.04)
            assert controller.phase == "ARMED"
        finally:
            monitor.cancel()
            await asyncio.gather(monitor, return_exceptions=True)


async def destinations():
    async with laboratory() as (controller, state, connect, _closed):
        await controller.arm()
        for authority in ("127.0.0.1:443", "169.254.169.254:443", "192.168.1.1:443", "[::1]:443",
                          "[::ffff:127.0.0.1]:443", "[ff02::1]:443", "router.local:443", "localhost:443",
                          "example.org:22", "example.org:443@127.0.0.1", "example.org:443%0d%0a"):
            _, writer, header = await connect(authority)
            assert header.startswith(b"HTTP/1.1 503")
            await privacy.close_writer(writer)
        assert state["requests"] == 0
        state["ip"] = "1.1.1.1"
        controller.trip("fixture-reset")
        try:
            await controller.arm()
        except ValueError:
            pass
        else:
            raise AssertionError("Cannot approve a newly observed exit")
        assert controller.phase == "TRIPPED" and controller.approved == frozenset({PIN})


def profiles():
    base = {"outbounds": [{"protocol": "vless", "settings": {"vnext": [{"address": "proxy.example.org", "port": 443,
        "users": [{"id": "11111111-1111-4111-8111-111111111111", "encryption": "none"}]}]},
        "streamSettings": {"network": "tcp", "security": "tls"}}]}
    variants = []
    item = copy.deepcopy(base)
    item["outbounds"].append({"protocol": "freedom"})
    variants.append(item)
    item = copy.deepcopy(base)
    item["outbounds"][0]["streamSettings"]["security"] = "none"
    variants.append(item)
    item = copy.deepcopy(base)
    item["outbounds"][0]["streamSettings"]["tlsSettings"] = {"allowInsecure": True}
    variants.append(item)
    item = copy.deepcopy(base)
    item["outbounds"][0]["proxySettings"] = {"tag": "direct"}
    variants.append(item)
    for profile in variants:
        try:
            native_transport.core_config(profile, "1.1.1.1", "/run/private-fixture.sock")
        except ValueError:
            continue
        raise AssertionError("Unsafe transport profile accepted")
    for proxy in ("http://user:synthetic@example.org:8080", "socks5://127.0.0.1:10808", "https://example.org/path"):
        try:
            privacy.proxy_config(proxy)
        except ValueError:
            continue
        raise AssertionError("Unsafe/unsupported proxy accepted")


def installer():
    with tempfile.TemporaryDirectory() as directory:
        home = Path(directory)
        env = dict(os.environ, HOME=str(home), XDG_CONFIG_HOME=str(home / ".config"), PYTHONDONTWRITEBYTECODE="1")
        binary = home / "bin/xdg-open"
        binary.parent.mkdir()
        binary.write_text("#!/bin/sh\nexit 0\n")
        binary.chmod(0o700)
        env["PATH"] = str(binary.parent) + os.pathsep + os.environ.get("PATH", os.defpath)
        program = str(Path(__file__).resolve().parents[1] / "privacy.py")
        def execute(action):
            return subprocess.run([sys.executable, program, action], env=env, capture_output=True, text=True)
        target = home / ".local/bin/omp-claude-privacy"
        target.parent.mkdir(parents=True)
        target.write_text("unmanaged launcher\n")
        assert execute("install").returncode == 2 and target.read_text() == "unmanaged launcher\n"
        target.unlink()
        native_auth = home / ".omp/agent/agent.db"
        native_auth.parent.mkdir(parents=True)
        native_auth.write_bytes(b"synthetic untouched native auth fixture")
        assert execute("install").returncode == 0
        extension = home / ".omp/agent/extensions/claude-privacy.ts"
        assert extension.is_symlink()
        assert execute("uninstall").returncode == 0
        assert not target.exists() and not extension.exists()
        assert native_auth.read_bytes() == b"synthetic untouched native auth fixture"
        assert (home / ".config/omp-claude-privacy").exists()


async def admission():
    # Place runtime outside /tmp, which the real launcher intentionally masks.
    cache = Path.home() / ".cache"
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="omp-privacy-fixture-", dir=cache) as directory:
        home = Path(directory)
        privacy.HOME, privacy.CONFIG_DIR = home, home / ".config/omp-claude-privacy"
        host_policy.BASE = home / "missing-root-deployment"
        os.environ.update(HOME=str(home), XDG_CONFIG_HOME=str(home / ".config"), XDG_STATE_HOME=str(home / ".local/state"))
        observed = []
        async def spy(reader, writer):
            observed.append(await reader.read(16384))
            writer.write(b"HTTP/1.1 502 Fixture denies every external destination\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
            await privacy.close_writer(writer)
        async with await asyncio.start_server(spy, "127.0.0.1", 0) as server:
            config = {"proxy": "http://127.0.0.1:" + str(server.sockets[0].getsockname()[1]), "country": "DE"}
            privacy.private_file(privacy.CONFIG_DIR / "config.json", json.dumps(config))
            try:
                await privacy.protected(config, False, [sys.executable, "-c", "raise SystemExit(71)"])
            except (OSError, ValueError, KeyError):
                pass
            else:
                raise AssertionError("Missing root enforcement admitted an application")
            assert not observed, "Admission failure must occur before even opening the general upstream"


def root_policy_paths():
    with tempfile.TemporaryDirectory() as directory:
        # Make an actually running user-writable portable-browser installation.
        binary = Path(directory) / "zen"
        sleeper = shutil.which("sleep")
        assert sleeper is not None, "Coreutils sleep is required for the real process fixture"
        shutil.copyfile(sleeper, binary)
        binary.chmod(0o700)
        process = subprocess.Popen([str(binary), "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            try:
                host_policy.browser_policies("http://127.0.0.1:10809", os.getuid())
            except (ValueError, FileNotFoundError):
                pass
            else:
                raise AssertionError("Unsafe privileged write into a portable browser directory allowed")
            assert not (binary.parent / "distribution").exists()
        finally:
            process.terminate()
            process.wait()


async def uds_identity():
    observed = asyncio.Queue()
    async def upstream(reader, writer):
        try:
            try:
                header = await reader.readuntil(b"\r\n\r\n")
            except asyncio.IncompleteReadError as error:
                await observed.put(error.partial)
                return
            await observed.put(header)
            writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
            await writer.drain()
            while chunk := await reader.read(4096):
                writer.write(chunk)
                await writer.drain()
        finally:
            await privacy.close_writer(writer)
    with tempfile.TemporaryDirectory() as directory:
        path = str(Path(directory) / "gateway.sock")
        async with await asyncio.start_unix_server(upstream, path=path):
            try:
                await native_transport.upstream_connection(path, "example.org:443", expected_uid=os.getuid() + 1)
            except ValueError:
                pass
            else:
                raise AssertionError("Wrong gateway UID accepted")
            assert await asyncio.wait_for(observed.get(), 2) == b"", "CONNECT leaked before gateway identity verification"
            reader, writer = await native_transport.upstream_connection(path, "example.org:443", expected_uid=os.getuid())
            assert (await asyncio.wait_for(observed.get(), 2)).startswith(b"CONNECT example.org:443 ")
            payload = bytes(range(256)) * 16
            writer.write(payload)
            await writer.drain()
            assert await reader.readexactly(len(payload)) == payload
            await privacy.close_writer(writer)


def selected_export():
    outbound = {"protocol": "vless", "settings": {"vnext": [{"address": "fixture.example.org", "port": 443,
        "users": [{"id": "11111111-1111-4111-8111-111111111111", "encryption": "none"}]}]},
        "streamSettings": {"network": "grpc", "security": "reality", "realitySettings": {"serverName": "fixture.example.org"}}}
    exported = {"routing": {"rules": ["never import routing"]}, "inbounds": ["never import listeners"],
        "outbounds": [outbound, {"protocol": "freedom"}, {"protocol": "blackhole"}]}
    original = copy.deepcopy(exported)
    selected = host_policy.selected_profile(exported)
    compiled = native_transport.core_config(selected, "1.1.1.1", "/run/private-fixture.sock")
    assert exported == original and selected == {"outbounds": [outbound]}
    assert len(compiled["outbounds"]) == 1 and compiled["outbounds"][0]["protocol"] == "vless"
    for alternatives in ([], [{"protocol": "freedom"}], [outbound, copy.deepcopy(outbound)], [outbound, {"protocol": "socks"}]):
        try:
            host_policy.selected_profile({"outbounds": alternatives})
        except ValueError:
            continue
        raise AssertionError("Ambiguous or unencrypted selected export accepted")


def real_sandbox():
    cache = Path.home() / ".cache/omp-claude-privacy-test"
    cache.mkdir(parents=True, exist_ok=True, mode=0o700)
    code = ("import sys;from pathlib import Path;sys.path.insert(0," + repr(str(Path(privacy.__file__).resolve().parent)) + ");"
        "import privacy;assert all(privacy.namespace_report().values());"
        "assert Path('/etc/resolv.conf').read_text()=='nameserver 127.0.0.1\\n';"
        "assert Path('/etc/machine-id').read_text()==''")
    with tempfile.TemporaryDirectory(dir=cache) as temporary:
        command = privacy.sandbox_args(Path(temporary), [sys.executable, "-B", "-c", code], None)
        env = dict(os.environ, OMP_PRIVACY_HOST_NETNS=os.readlink("/proc/self/ns/net"))
        subprocess.run(command, env=env, check=True, timeout=10)


async def approved_set():
    approved = frozenset({PIN, "9.9.9.9"})
    observed = approved
    async with laboratory(approved=approved, witness=lambda _proxy: observed) as (controller, state, connect, closed):
        await controller.arm()
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 200")
        await exchange(reader, writer)
        observed = frozenset({"9.9.9.9"})
        assert await controller.check(controller.generation)
        await exchange(reader, writer)  # Approved-set transitions retain the real stream.
        observed = frozenset({"9.9.9.9", "1.1.1.1"})
        assert not await controller.check(controller.generation)
        await eof(reader)
        await asyncio.wait_for(closed.get(), 2)
        await privacy.close_writer(writer)
        assert controller.approved == approved and controller.phase == "TRIPPED"
        _, denied, header = await connect()
        assert header.startswith(b"HTTP/1.1 503") and state["requests"] == 1
        await privacy.close_writer(denied)
        observed = approved
        await asyncio.sleep(0)
        assert controller.phase == "TRIPPED"
        await controller.arm()
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 200")
        await exchange(reader, writer)
        observed = frozenset()
        assert not await controller.check(controller.generation)
        await eof(reader)
        await asyncio.wait_for(closed.get(), 2)
        await privacy.close_writer(writer)
        assert controller.approved == approved


def country_review():
    addresses = frozenset({PIN, "9.9.9.9"})
    for bad in (
        {"success": True, "country_code": "United States", "ip": "9.9.9.9"},
        {"success": False, "country_code": "DE", "ip": "9.9.9.9"},
        {"success": True, "country_code": "DE", "ip": "1.1.1.1"},
        {"success": True, "ip": "9.9.9.9"},
    ):
        def lookup(_proxy, url, _headers):
            address = url.rsplit("/", 1)[1]
            result = {"success": True, "country_code": "DE", "ip": PIN} if address == PIN else bad
            return json.dumps(result).encode()
        try:
            native_transport.review_egress_countries("local synthetic fixture", addresses, lookup=lookup)
        except ValueError:
            continue
        raise AssertionError("A missing, failed, mismatched or invalid-country review was accepted")
    reviewed = native_transport.review_egress_countries("local fixture", addresses,
        lookup=lambda _proxy, url, _headers: json.dumps({"success": True, "ip": url.rsplit("/", 1)[1],
            "country_code": "US" if url.endswith(PIN) else "CA"}).encode())
    assert reviewed == {PIN: "US", "9.9.9.9": "CA"}
    assert native_transport.approved_country_map(reviewed) == reviewed
    for invalid in ({}, {PIN: "us"}, {PIN: "USA"}, {"127.0.0.1": "US"}, {PIN: None}):
        try:
            native_transport.approved_country_map(invalid)
        except ValueError:
            continue
        raise AssertionError("Invalid operator-approved country mapping accepted")
    for invalid in ([], "8.8.8.8", ["127.0.0.1"], ["::1"]):
        try:
            native_transport.approved_ipv4s(invalid)
        except ValueError:
            continue
        raise AssertionError("Invalid or empty approved set accepted")


async def browser_scope():
    async with laboratory() as (controller, state, _connect, _closed):
        await controller.arm()
        async with await asyncio.start_server(controller.browser_connect, "127.0.0.1", 0) as browser:
            for authority in ("unrelated.example.org:443", "169.254.169.254:443", "claude.ai:80", "api.anthropic.com.:443"):
                reader, writer = await asyncio.open_connection("127.0.0.1", browser.sockets[0].getsockname()[1])
                writer.write(f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n".encode())
                await writer.drain()
                assert (await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 3)).startswith(b"HTTP/1.1 503")
                await privacy.close_writer(writer)
            assert state["requests"] == 0, "Restricted browser listener became an arbitrary host relay"
            reader, writer = await asyncio.open_connection("127.0.0.1", browser.sockets[0].getsockname()[1])
            writer.write(b"CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n")
            await writer.drain()
            assert (await reader.readuntil(b"\r\n\r\n")).startswith(b"HTTP/1.1 200")
            await exchange(reader, writer)
            controller.trip("fixture-cutoff")
            await eof(reader)
            await privacy.close_writer(writer)


CASES = {"drift": drift, "loss": loss, "cancellation": cancellation, "persistence": persistence,
         "stale-dns": stale_dns, "slow-probe": slow_probe, "destinations": destinations,
         "profiles": profiles, "installer": installer, "admission": admission, "root-policy-paths": root_policy_paths,
         "uds-identity": uds_identity, "selected-export": selected_export, "real-sandbox": real_sandbox,
         "approved-set": approved_set, "country-review": country_review, "browser-scope": browser_scope}
if __name__ == "__main__":
    result = CASES[sys.argv[1]]()
    if result is not None:
        asyncio.run(result)
