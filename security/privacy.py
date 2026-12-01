#!/usr/bin/env python3
"""Rootless, proxy-only networking for the existing installed OMP. Python 3.12+."""
from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import ipaddress
import json
import os
import pwd
from pathlib import Path
import re
import shlex
import shutil
import socket
import struct
import ssl
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlsplit
import urllib.request

HOME = Path.home()
CONFIG_DIR = Path(os.environ.get("XDG_CONFIG_HOME", HOME / ".config")) / "omp-claude-privacy"
MARKER = "# Managed by omp-claude-privacy; no account credentials belong here.\n"
LIMIT = 16_384


def private_file(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as stream:
        stream.write(content)
    path.chmod(0o600)


def proxy_config(value: str):
    parsed = urlsplit(value)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise ValueError("Proxy must be an HTTP(S) proxy URL without a path, query or fragment")
    if parsed.scheme == "http" and parsed.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("Remote proxy connections require HTTPS; plaintext proxy auth is permitted only on loopback")
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        raise ValueError("Invalid proxy port") from None
    if not 1 <= port <= 65535:
        raise ValueError("Invalid proxy port")
    return parsed, port


def destination(authority: str) -> tuple[str, int]:
    if not authority.isascii() or any(char in authority for char in "/\\?#@%\r\n\t "):
        raise ValueError("Invalid CONNECT authority")
    parsed = urlsplit("//" + authority)
    host, port = parsed.hostname, parsed.port
    if not host or not port or not 1 <= port <= 65535:
        raise ValueError("CONNECT needs an explicit valid port")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        if "." not in host or host.endswith(".") or not re.fullmatch(r"[A-Za-z0-9.-]+", host):
            raise ValueError("Public fully qualified destination required") from None
        if host.lower().endswith((".localhost", ".local", ".internal", ".home", ".lan")):
            raise ValueError("Local network destinations are not allowed") from None
    else:
        if not address.is_global or address.is_multicast:
            raise ValueError("Private, loopback and metadata destinations are not allowed")
    return host, port


async def close_writer(writer: asyncio.StreamWriter) -> None:
    writer.close()
    with contextlib.suppress(Exception):
        await writer.wait_closed()


async def tunnel(left_r, left_w, right_r, right_w) -> None:
    async def copy(reader, writer):
        while chunk := await reader.read(65_536):
            writer.write(chunk)
            await writer.drain()
    tasks = [asyncio.create_task(copy(left_r, right_w)), asyncio.create_task(copy(right_r, left_w))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(close_writer(left_w), close_writer(right_w))


async def upstream_connection(proxy: str, authority: str):
    parsed, port = proxy_config(proxy)
    tls = ssl.create_default_context() if parsed.scheme == "https" else None
    reader, writer = await asyncio.wait_for(asyncio.open_connection(parsed.hostname, port, ssl=tls), 15)
    try:
        auth = ""
        if parsed.username is not None:
            credentials = f"{unquote(parsed.username)}:{unquote(parsed.password or '')}".encode()
            auth = "Proxy-Authorization: Basic " + base64.b64encode(credentials).decode() + "\r\n"
        writer.write(f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n{auth}\r\n".encode("ascii"))
        await writer.drain()
        header = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 15)
        if len(header) > LIMIT or not re.match(rb"HTTP/1\.[01] 200(?: |\r)", header):
            raise ConnectionError("Upstream proxy refused CONNECT")
        return reader, writer
    except BaseException:
        await close_writer(writer)
        raise


async def serve_host(reader, writer, proxy: str) -> None:
    remote = None
    established = False
    try:
        header = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
        if len(header) > LIMIT:
            raise ValueError("Header too large")
        method, authority, version = header.split(b"\r\n", 1)[0].decode("ascii").split(" ")
        if method != "CONNECT" or version not in ("HTTP/1.1", "HTTP/1.0"):
            raise ValueError("Only opaque CONNECT tunnels are supported")
        destination(authority)
        if proxy.startswith("/"):
            from host_policy import SERVICE
            from native_transport import upstream_connection as unix_upstream_connection
            remote = await unix_upstream_connection(proxy, authority, expected_uid=pwd.getpwnam(SERVICE).pw_uid)
        else:
            remote = await upstream_connection(proxy, authority)
        writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        await writer.drain()
        established = True
        await tunnel(reader, writer, *remote)
    except asyncio.CancelledError:
        raise
    except Exception:
        # Never print exception text: upstream errors/URLs may contain credentials.
        if not established:
            with contextlib.suppress(Exception):
                writer.write(b"HTTP/1.1 502 Proxy route unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                await writer.drain()
    finally:
        await close_writer(writer)
        if remote:
            await close_writer(remote[1])


async def serve_inside(reader, writer, bridge: str) -> None:
    try:
        remote_r, remote_w = await asyncio.open_unix_connection(bridge)
        await tunnel(reader, writer, remote_r, remote_w)
    except Exception:
        await close_writer(writer)


def browser_prefs(profile: Path, port: int) -> None:
    prefs = {
        "network.proxy.type": 1, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": port,
        "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": port,
        "network.proxy.no_proxies_on": "localhost,127.0.0.1,::1", "network.proxy.failover_direct": False,
        "network.trr.mode": 5, "network.dns.disablePrefetch": True, "network.prefetch-next": False,
        "network.http.speculative-parallel-limit": 0, "media.peerconnection.enabled": False,
        "geo.enabled": False, "permissions.default.geo": 2, "permissions.default.camera": 2,
        "permissions.default.microphone": 2, "dom.netinfo.enabled": False,
        "privacy.resistFingerprinting": True, "intl.accept_languages": "en-US,en",
        "datareporting.healthreport.uploadEnabled": False, "datareporting.policy.dataSubmissionEnabled": False,
        "toolkit.telemetry.enabled": False, "browser.shell.checkDefaultBrowser": False,
        "browser.startup.page": 0, "browser.startup.homepage": "about:blank",
        "signon.rememberSignons": False,
    }
    private_file(profile / "user.js", "// Dedicated profile; existing browser profiles are untouched.\n" + "".join(
        f"user_pref({json.dumps(key)}, {json.dumps(value)});\n" for key, value in prefs.items()))


def read_config() -> dict:
    path = CONFIG_DIR / "config.json"
    if not path.exists():
        raise ValueError("Run configure --proxy URL --country CC first")
    if path.stat().st_mode & 0o077:
        raise ValueError("Private config permissions must be 0600")
    config = json.loads(path.read_text())
    proxy_config(config["proxy"])
    if not re.fullmatch(r"[A-Z]{2}", config["country"]):
        raise ValueError("Expected country must be an ISO two-letter code")
    return config


def namespace_report() -> dict:
    original = os.environ.get("OMP_PRIVACY_HOST_NETNS")
    changed = bool(original and os.readlink("/proc/self/ns/net") != original)
    interfaces = [name for _, name in socket.if_nameindex()]
    tests = {}
    for name, family, address, socktype in [
        ("directIPv4Blocked", socket.AF_INET, ("1.1.1.1", 443), socket.SOCK_STREAM),
        ("directIPv6Blocked", socket.AF_INET6, ("2606:4700:4700::1111", 443), socket.SOCK_STREAM),
        ("directDnsRouteBlocked", socket.AF_INET, ("1.1.1.1", 53), socket.SOCK_DGRAM),
    ]:
        with socket.socket(family, socktype) as connection:
            connection.settimeout(0.3)
            try:
                connection.connect(address)
            except OSError:
                tests[name] = True
            else:
                tests[name] = False
    return {"privateNetworkNamespace": changed, "loopbackOnly": interfaces == ["lo"],
            "hostSysfsHidden": not any(Path("/sys").iterdir()),
            "hostDbusHidden": not Path("/run/dbus/system_bus_socket").exists(), **tests}


def route_report(proxy: str, expected: str) -> dict:
    handler = urllib.request.ProxyHandler({"https": proxy})
    opener = urllib.request.build_opener(handler)
    observations = []
    for url in ("https://1.1.1.1/cdn-cgi/trace", "https://www.cloudflare.com/cdn-cgi/trace"):
        with opener.open(url, timeout=15) as response:
            observations.append(dict(line.split("=", 1) for line in response.read(16_384).decode().splitlines() if "=" in line))
    stable = observations[0].get("ip") == observations[1].get("ip")
    countries = [item.get("loc") for item in observations]
    report = {"observedCountry": countries[0], "expectedCountryMatches": all(country == expected for country in countries),
              "sameObservedExit": stable, "measurementScope": "two Cloudflare probes, not Anthropic destination IP attestation"}
    if not stable or not report["expectedCountryMatches"]:
        raise ValueError("Configured stable egress/country check failed; no OMP process started")
    return report


def sandbox_args(runtime: Path, command: list[str], manifest: dict | None) -> list[str]:
    args = ["bwrap", "--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-net", "--unshare-ipc",
            "--unshare-uts", "--hostname", "omp-private", "--bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
            "--tmpfs", "/sys", "--tmpfs", "/run", "--tmpfs", "/tmp", "--chdir", os.getcwd()]
    for target in (HOME / ".omp/run", HOME / ".omp/agent/cache"):
        if target.is_dir():
            args += ["--tmpfs", str(target)]
    for target in ("/etc/NetworkManager", "/etc/netplan", "/var/lib/NetworkManager", "/var/lib/iwd", "/var/lib/dhcp", "/var/lib/bluetooth"):
        if Path(target).is_dir():
            args += ["--tmpfs", target]
    for name, content in (("resolv.conf", "nameserver 127.0.0.1\n"), ("hostname", "omp-private\n"), ("machine-id", ""), ("timezone", "Etc/UTC\n")):
        source = runtime / name
        private_file(source, content)
        target = Path("/etc", name)
        if target.exists():
            # /etc/resolv.conf commonly points into the /run tree just hidden.
            # Mount the replacement at that resolved private-namespace target.
            args += ["--ro-bind", str(source), str(target.resolve(strict=True))]
    localtime = Path("/etc/localtime")
    if Path("/usr/share/zoneinfo/UTC").exists() and localtime.exists():
        args += ["--ro-bind", "/usr/share/zoneinfo/UTC", str(localtime.resolve(strict=True))]
    # Expose only the GUI transport needed by the new browser, never the D-Bus bus.
    wayland = os.environ.get("WAYLAND_DISPLAY", "")
    xdg = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
    if wayland and Path(wayland).name == wayland and (xdg / wayland).exists():
        args += ["--dir", str(xdg), "--ro-bind", str(xdg / wayland), str(xdg / wayland)]
    display = re.fullmatch(r":(\d+)(?:\.\d+)?", os.environ.get("DISPLAY", ""))
    if display:
        path = f"/tmp/.X11-unix/X{display[1]}"
        if Path(path).exists():
            args += ["--dir", "/tmp/.X11-unix", "--ro-bind", path, path]
    if manifest:
        # Remove only our denial inside containment; preserve unrelated policies.
        for index, target in enumerate(manifest["firefoxPolicies"]):
            original = manifest["portablePolicies"].get(target, {}).get("insidePolicy",
                manifest["firefoxOriginalPolicies"].get(target, {"policies": {}}))
            private_policy = runtime / f"firefox-policy-{index}.json"
            private_file(private_policy, json.dumps(original))
            args += ["--ro-bind", str(private_policy), target]
    return args + command


async def inside(runtime: Path, diagnostic: bool, command: list[str]) -> int:
    report = namespace_report()
    if not all(report.values()):
        raise ValueError("Required containment checks failed; refusing to start OMP")
    server = await asyncio.start_server(lambda r, w: serve_inside(r, w, str(runtime / "bridge.sock")), "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    proxy = f"http://127.0.0.1:{port}"
    env = dict(os.environ)
    for key in list(env):
        if key.upper().endswith("_PROXY") or key.startswith("PI_PROXY") or key.startswith("OTEL_") or key in ("DBUS_SESSION_BUS_ADDRESS", "OMP_DAEMON_PROJECT_DIR", "OMP_DAEMON_RUNTIME_DIR", "OMP_DAEMON_IDLE_GRACE_MS", "NODE_TLS_REJECT_UNAUTHORIZED", "SSLKEYLOGFILE", "ANTHROPIC_LOG"):
            env.pop(key, None)
    env.update({"HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "ALL_PROXY": proxy, "http_proxy": proxy,
                "https_proxy": proxy, "all_proxy": proxy, "NO_PROXY": "localhost,127.0.0.1,::1", "no_proxy": "localhost,127.0.0.1,::1",
                "PI_PROXY": proxy, "PI_PROXY_ANTHROPIC": proxy, "TZ": "UTC", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8",
                "XDG_STATE_HOME": str(runtime / "state"), "XDG_CACHE_HOME": str(runtime / "cache"), "XDG_RUNTIME_DIR": os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")})
    for target in (runtime / "state/omp", runtime / "cache/omp"):
        target.mkdir(parents=True, exist_ok=True, mode=0o700)
    profile = CONFIG_DIR / "firefox"
    browser_prefs(profile, port)
    firefox = shutil.which("firefox")
    if not firefox:
        raise ValueError("Firefox is required for the dedicated native OAuth browser")
    opener = runtime / "bin/xdg-open"
    private_file(opener, "#!/bin/sh\nexec " + shlex.quote(firefox) + " --no-remote --profile " + shlex.quote(str(profile)) + ' "$@"\n')
    opener.chmod(0o700)
    env["PATH"] = str(opener.parent) + os.pathsep + env.get("PATH", os.defpath)
    env["BROWSER"] = str(opener)
    overlay = runtime / "omp-config.json"
    private_file(overlay, json.dumps({"telemetry": {"otlpExportEnabled": False}}))
    os.environ.clear()
    os.environ.update(env)
    async with server:
        route = await asyncio.to_thread(route_report, proxy, read_config()["country"])
        if diagnostic:
            print(json.dumps({"containment": report, "route": route, "browserProfile": "dedicated Firefox; WebRTC/geolocation disabled", "accountAccessVerified": False}), flush=True)
            return 0
        if not command:
            raise ValueError("Native OMP command is missing")
        # Main-session flags apply to normal OMP; subcommands keep their native argument shape.
        if Path(command[0]).name == "omp" and (not command[1:] or command[1].startswith("-")):
            command = [command[0], "--offline", "--config", str(overlay), *command[1:]]
        process = subprocess.Popen(command, env=env)
        try:
            return await asyncio.to_thread(process.wait)
        finally:
            if process.poll() is None:
                process.terminate()
                await asyncio.to_thread(process.wait)


def controller_command(action: str) -> tuple[dict | None, dict]:
    from host_policy import SERVICE, installed_manifest
    if action not in ("status", "arm", "trip"):
        raise ValueError("Unknown controller action")
    # A broken/missing deployment must never prevent an operator's emergency trip.
    manifest = installed_manifest() if action != "trip" else None
    account = pwd.getpwnam(SERVICE)
    if account.pw_uid <= 0 or account.pw_gecos != "OMP Claude privacy egress":
        raise ValueError("Expected dedicated service identity is missing")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(60 if action == "arm" else 3)
        connection.connect("/run/omp-claude-privacy/control.sock")
        _, uid, _ = struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != account.pw_uid:
            raise ValueError("Unexpected controller owner")
        connection.sendall(action.encode("ascii") + b"\n")
        data = bytearray()
        while b"\n" not in data:
            chunk = connection.recv(1024)
            if not chunk or len(data) + len(chunk) > 1024:
                raise ValueError("Invalid controller response")
            data.extend(chunk)
    value = json.loads(data.split(b"\n", 1)[0])
    if not isinstance(value, dict) or value.get("state") not in ("BLOCKED", "ARMED", "TRIPPED"):
        raise ValueError("Invalid controller state")
    reason = value.get("reason")
    if not isinstance(reason, str) or not re.fullmatch(r"[a-z-]{1,64}", reason):
        raise ValueError("Invalid controller reason")
    return manifest, {"state": value["state"], "reason": reason}


async def protected(config: dict, diagnostic: bool, command: list[str]) -> int:
    if sys.platform != "linux" or not shutil.which("bwrap"):
        raise ValueError("Linux bubblewrap is required; no unisolated fallback is available")
    manifest = None
    proxy = config["proxy"]
    if not diagnostic:
        manifest, status = await asyncio.to_thread(controller_command, "status")
        if status["state"] != "ARMED":
            raise ValueError("Fixed exit is not armed; refusing native OMP/browser launch")
        proxy = "/run/omp-claude-privacy/gateway.sock"
    state = Path(os.environ.get("XDG_STATE_HOME", HOME / ".local/state")) / "omp-claude-privacy"
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix="session-", dir=state) as directory:
        runtime = Path(directory)
        host = await asyncio.start_unix_server(lambda r, w: serve_host(r, w, proxy), path=str(runtime / "bridge.sock"))
        (runtime / "bridge.sock").chmod(0o600)
        env = dict(os.environ, OMP_PRIVACY_HOST_NETNS=os.readlink("/proc/self/ns/net"))
        argv = [sys.executable, str(Path(__file__).resolve()), "__inside"]
        if diagnostic:
            argv.append("--diagnostic")
        argv += [str(runtime), "--", *command]
        async with host:
            child = subprocess.Popen(sandbox_args(runtime, argv, manifest), env=env)
            try:
                return await asyncio.to_thread(child.wait)
            finally:
                if child.poll() is None:
                    child.terminate()
                    await asyncio.to_thread(child.wait)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    configure = sub.add_parser("configure")
    proxy_input = configure.add_mutually_exclusive_group(required=True)
    proxy_input.add_argument("--proxy")
    proxy_input.add_argument("--proxy-stdin", action="store_true", help="Read a credential-bearing proxy URL from stdin, not process arguments")
    configure.add_argument("--country", required=True)
    sub.add_parser("install")
    sub.add_parser("uninstall")
    sub.add_parser("doctor")
    for action in ("status", "arm", "trip"):
        sub.add_parser(action)
    browser = sub.add_parser("browser", help="Open only the isolated, guarded Firefox profile")
    browser.add_argument("url", nargs="?", default="https://claude.ai")
    open_command = sub.add_parser("open", help="Managed browser handoff; refuses unprotected Claude authentication")
    open_command.add_argument("url")
    run = sub.add_parser("run")
    run.add_argument("args", nargs=argparse.REMAINDER)
    inner = sub.add_parser("__inside", help=argparse.SUPPRESS)
    inner.add_argument("runtime", type=Path)
    inner.add_argument("--diagnostic", action="store_true")
    inner.add_argument("command", nargs=argparse.REMAINDER)
    options = parser.parse_args()
    try:
        if options.action == "configure":
            proxy = sys.stdin.readline().strip() if options.proxy_stdin else options.proxy
            proxy_config(proxy)
            country = options.country.upper()
            if not re.fullmatch(r"[A-Z]{2}", country):
                raise ValueError("Country must be a two-letter ISO code")
            if country in ("RU", "CN", "IR", "KP", "SY", "CU"):
                raise ValueError("Choose a stable egress in an Anthropic-supported region; locale spoofing cannot change provider access")
            if CONFIG_DIR.resolve().is_relative_to(Path(__file__).resolve().parent):
                raise ValueError("Private configuration must stay outside reusable source")
            private_file(CONFIG_DIR / "config.json", json.dumps({"proxy": proxy, "country": country}, indent=2) + "\n")
            print("Private routing config saved; no account credentials read or copied")
            return 0
        if options.action == "install":
            target = HOME / ".local/bin/omp-claude-privacy"
            source = Path(__file__).resolve()
            extension = HOME / ".omp/agent/extensions/claude-privacy.ts"
            extension_source = source.with_name("extension.ts")
            shims = CONFIG_DIR / "shims"
            shim = shims / "xdg-open"
            if target.exists() and MARKER not in target.read_text():
                raise ValueError("Existing launcher is not managed by this project; not overwriting it")
            if (extension.exists() or extension.is_symlink()) and not (extension.is_symlink() and extension.resolve() == extension_source):
                raise ValueError("Existing OMP extension is not owned by this project")
            if shim.exists() and MARKER not in shim.read_text():
                raise ValueError("Existing browser shim is not owned by this project")
            search_path = os.pathsep.join(path for path in os.environ.get("PATH", os.defpath).split(os.pathsep) if Path(path).resolve() != shims.resolve())
            original_open = shutil.which("xdg-open", path=search_path)
            if not original_open:
                raise ValueError("The native xdg-open browser handoff is required")
            content = MARKER + "exec " + shlex.quote(sys.executable) + " " + shlex.quote(str(source)) + ' "$@"\n'
            private_file(target, "#!/bin/sh\n" + content)
            target.chmod(0o700)
            private_file(shim, "#!/bin/sh\n" + MARKER + "exec " + shlex.quote(sys.executable) + " " + shlex.quote(str(source)) + ' open "$@"\n')
            shim.chmod(0o700)
            private_file(CONFIG_DIR / "install.json", json.dumps({"shims": str(shims), "originalOpen": original_open}))
            extension.parent.mkdir(parents=True, exist_ok=True)
            if not extension.is_symlink():
                extension.symlink_to(extension_source)
            print("Installed native OMP privacy guard and launcher; binary, auth storage, other providers and host network are unchanged")
            return 0
        if options.action == "uninstall":
            target = HOME / ".local/bin/omp-claude-privacy"
            if target.exists():
                if MARKER not in target.read_text():
                    raise ValueError("Refusing to remove an unmanaged launcher")
                target.unlink()
            extension = HOME / ".omp/agent/extensions/claude-privacy.ts"
            if extension.is_symlink() and extension.resolve() == Path(__file__).resolve().with_name("extension.ts"):
                extension.unlink()
            shim = CONFIG_DIR / "shims/xdg-open"
            if shim.exists() and MARKER in shim.read_text():
                shim.unlink()
            (CONFIG_DIR / "install.json").unlink(missing_ok=True)
            print("Launcher removed; private configuration/browser profile retained for explicit owner-controlled removal")
            return 0
        if options.action == "open":
            host = (urlsplit(options.url).hostname or "").lower().rstrip(".")
            if host in ("claude.ai", "claude.com", "anthropic.com") or host.endswith((".claude.ai", ".claude.com", ".anthropic.com")):
                print("Claude login requires omp-claude-privacy run -- login anthropic; no unprotected browser was opened", file=sys.stderr)
                return 2
            original = json.loads((CONFIG_DIR / "install.json").read_text())["originalOpen"]
            os.execv(original, [original, options.url])
        if options.action == "__inside":
            command = options.command[1:] if options.command[:1] == ["--"] else options.command
            return asyncio.run(inside(options.runtime, options.diagnostic, command))
        if options.action in ("status", "arm", "trip"):
            _, status = controller_command(options.action)
            print(json.dumps(status))
            expected = {"arm": "ARMED", "trip": "TRIPPED"}.get(options.action)
            return 0 if expected is None or status["state"] == expected else 2
        config = read_config()
        if options.action == "doctor":
            return asyncio.run(protected(config, True, []))
        if options.action == "browser":
            url = urlsplit(options.url)
            if url.scheme != "https" or not url.hostname:
                raise ValueError("Protected browser entry requires an HTTPS URL")
            firefox = shutil.which("firefox")
            if not firefox:
                raise ValueError("Firefox is required")
            return asyncio.run(protected(config, False, [firefox, "--no-remote", "--profile", str(CONFIG_DIR / "firefox"), options.url]))
        omp = shutil.which("omp")
        if not omp:
            raise ValueError("Install the normal OMP client before using this launcher")
        args = options.args[1:] if options.args[:1] == ["--"] else options.args
        return asyncio.run(protected(config, False, [omp, *args]))
    except (ValueError, TypeError, KeyError, OSError, ConnectionError, TimeoutError, json.JSONDecodeError):
        # Exception strings may include upstream credentials, paths, addresses or tokens.
        print("Privacy setup failed; OMP was not allowed to fall back to the host network. Check dependencies, private config, proxy and expected country.", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
