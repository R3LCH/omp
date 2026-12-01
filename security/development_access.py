"""Approved developer credentials; no direct networking or desktop-bus access."""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import stat
import struct
import subprocess
import sys
from urllib.parse import urlsplit

import privacy

SOCKET_ENV = "OMP_DEVELOPMENT_CREDENTIAL_SOCKET"
LIMIT = 65536


def agent_source() -> Path | None:
    value = os.environ.get("SSH_AUTH_SOCK")
    if value:
        path = Path(value)
        try:
            info = path.stat()
            if path.is_absolute() and stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid():
                return path
        except OSError:
            pass
    return None


def config_paths(home: Path) -> list[Path]:
    config = Path(os.environ.get("XDG_CONFIG_HOME", str(home / ".config")))
    paths = [home / ".gitconfig", home / ".git-credentials", config / "git",
             Path(os.environ.get("GH_CONFIG_DIR", str(config / "gh")))]
    if os.environ.get("GIT_CONFIG_GLOBAL"):
        paths.append(Path(os.environ["GIT_CONFIG_GLOBAL"]))
    for path in paths:
        if not path.is_absolute() or path.resolve() in (Path("/"), home.resolve(), config.resolve()):
            raise ValueError("Developer configuration must name a specific absolute file or application directory")
    return list(dict.fromkeys(paths))


def mounts(home: Path, runtime: Path) -> list[str]:
    result = []
    for path in config_paths(home):
        if path.exists():
            result += ["--ro-bind", str(path), str(path)]
    keys = runtime / "development/ssh"
    if keys.is_dir():
        result += ["--ro-bind", str(keys), str(home / ".ssh")]
    agent = agent_source()
    if agent:
        result += ["--ro-bind", str(agent), str(runtime / "development/agent.sock")]
    return result


def _snapshot(source: Path, target: Path) -> None:
    broad = (Path("/"), privacy.HOME.resolve(), (privacy.HOME / ".config").resolve(),
             Path(os.environ.get("XDG_CONFIG_HOME", str(privacy.HOME / ".config"))).resolve())
    if not source.is_absolute() or source.resolve() in broad:
        raise ValueError("Developer snapshot must name a specific application directory")
    if source.is_dir():
        # Copy selected configuration/key bytes, never host IPC or device nodes.
        shutil.copytree(source, target, ignore=lambda directory, names: [
            name for name in names if not ((Path(directory) / name).is_file()
                                           or (Path(directory) / name).is_dir())])
    else:
        target.mkdir(mode=0o700)
    target.chmod(0o700)


def prepare(runtime: Path, env: dict[str, str]) -> None:
    directory = runtime / "development"
    directory.mkdir(mode=0o700)
    env[SOCKET_ENV] = str(directory / "credentials.sock")
    if agent_source():
        env["SSH_AUTH_SOCK"] = str(directory / "agent.sock")
    # Entire takes file locks even for reads. A session-private writable copy
    # preserves token lookup without changing host credentials/configuration.
    source = Path(os.environ.get("ENTIRE_CONFIG_DIR", str(privacy.HOME / ".config/entire")))
    _snapshot(source, directory / "entire")
    _snapshot(privacy.HOME / ".ssh", directory / "ssh")
    env["ENTIRE_CONFIG_DIR"] = str(directory / "entire")


class Credentials:
    """Fixed credential lookup operations in the unprivileged host parent."""
    def __init__(self):
        self.environment = dict(os.environ, GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never",
                                GIT_ASKPASS="/bin/false", SSH_ASKPASS="/bin/false")
        # Never evaluate tool-writable .git/config helpers in the host parent.
        for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"):
            self.environment.pop(key, None)
        self.executables = {name: shutil.which(name) for name in ("git", "gh", "entire")}

    def lookup(self, request: dict) -> str:
        kind = request.get("kind")
        payload = None
        if kind == "git":
            fields = request.get("fields")
            if not isinstance(fields, dict) or fields.get("protocol") not in ("http", "https") or not fields.get("host"):
                raise ValueError("HTTP Git credential identity required")
            if set(fields) - {"protocol", "host", "path", "username"}:
                raise ValueError("Unsupported credential field")
            if any(not isinstance(value, str) or any(c in value for c in "\r\n\0") for value in fields.values()):
                raise ValueError("Invalid credential identity")
            payload = "".join(f"{key}={value}\n" for key, value in fields.items()) + "\n"
            args, executable = ["credential", "fill"], self.executables["git"]
        elif kind == "github":
            host = request.get("host", "github.com")
            if not isinstance(host, str) or not host or any(c in host for c in "/\r\n\0"):
                raise ValueError("Invalid GitHub host")
            args, executable = ["auth", "token", "--hostname", host], self.executables["gh"]
        elif kind == "entire":
            context = request.get("context")
            if context is not None and (not isinstance(context, str) or not context or any(c in context for c in "\r\n\0")):
                raise ValueError("Invalid Entire context")
            args = (["--context", context] if context else []) + ["auth", "token"]
            executable = self.executables["entire"]
        else:
            raise PermissionError("Unknown credential operation")
        if not executable:
            return ""
        result = subprocess.run([executable, *args], input=payload, text=True, capture_output=True,
                                env=self.environment, cwd="/", timeout=15)
        if result.returncode:
            return ""
        if len(result.stdout) > LIMIT:
            raise ValueError("Oversize credential response")
        return result.stdout

    async def serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            async with asyncio.timeout(20):
                peer = writer.get_extra_info("socket").getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
                if struct.unpack("3i", peer)[1] != os.getuid():
                    raise PermissionError("Credential peer refused")
                data = await reader.readline()
                if len(data) > LIMIT:
                    raise ValueError("Oversize credential request")
                request = json.loads(data)
                if not isinstance(request, dict):
                    raise ValueError("Credential object required")
                value = await asyncio.to_thread(self.lookup, request)
                writer.write(json.dumps({"value": value}).encode() + b"\n")
                await writer.drain()
        except (ValueError, TypeError, OSError, subprocess.SubprocessError, TimeoutError):
            with contextlib.suppress(OSError):
                writer.write(b'{"error":"Host developer credential lookup failed"}\n')
                await writer.drain()
        finally:
            writer.close()
            with contextlib.suppress(OSError):
                await writer.wait_closed()


def request(fields: dict) -> str:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(22)
        connection.connect(os.environ[SOCKET_ENV])
        connection.sendall(json.dumps(fields).encode() + b"\n")
        with connection.makefile("rb") as stream:
            data = stream.readline(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError("Oversize credential response")
    response = json.loads(data)
    if "error" in response:
        raise PermissionError(response["error"])
    return response["value"]


def configure_tools(runtime: Path, proxy: str, env: dict[str, str]) -> None:
    binary = runtime / "bin"
    binary.mkdir(exist_ok=True)
    source = Path(__file__).resolve()
    for name in ("gh", "entire"):
        original = shutil.which(name)
        if original:
            command = [sys.executable, "-B", str(source), "tool", name, original]
            path = binary / name
            privacy.private_file(path, "#!/bin/sh\nexec " + shlex.join(command) + ' "$@"\n')
            path.chmod(0o700)
    ssh, netcat = shutil.which("ssh"), shutil.which("nc")
    if not ssh or not netcat:
        raise ValueError("OpenSSH and OpenBSD netcat are required for contained development SSH")
    url = urlsplit(proxy)
    command = shlex.join([netcat, "-N", "-X", "connect", "-x", f"{url.hostname}:{url.port}"]) + " %h %p"
    path = binary / "ssh"
    privacy.private_file(path, "#!/bin/sh\nexec " + shlex.join([ssh, "-o", "ProxyCommand=" + command]) + ' "$@"\n')
    path.chmod(0o700)
    # Append rather than replace existing helpers or caller-provided config.
    count = int(env.get("GIT_CONFIG_COUNT", "0"))
    env[f"GIT_CONFIG_KEY_{count}"] = "credential.helper"
    env[f"GIT_CONFIG_VALUE_{count}"] = "!" + shlex.join([sys.executable, "-B", str(source), "credential"])
    env["GIT_CONFIG_COUNT"] = str(count + 1)
    env["PATH"] = str(binary) + os.pathsep + env.get("PATH", os.defpath)


def main() -> int:
    operation, *args = sys.argv[1:]
    if operation == "credential":
        if args != ["get"]:
            # Standard read-only credential helpers ignore store/erase.
            return 0
        fields = {}
        for line in sys.stdin:
            if not line.strip():
                break
            key, separator, value = line.rstrip("\n").partition("=")
            if separator and key in ("protocol", "host", "path", "username"):
                fields[key] = value
        sys.stdout.write(request({"kind": "git", "fields": fields}))
        return 0
    if operation != "tool" or len(args) < 2:
        raise ValueError("Expected developer tool invocation")
    name, executable, *arguments = args
    env = dict(os.environ)
    if name == "gh" and not (env.get("GH_TOKEN") or env.get("GITHUB_TOKEN")):
        value = request({"kind": "github", "host": env.get("GH_HOST", "github.com")}).strip()
        if value:
            env["GH_TOKEN"] = value
    elif name == "entire" and not env.get("ENTIRE_TOKEN"):
        context = None
        command = list(arguments)
        if command[:1] == ["--context"] and len(command) >= 2:
            _, context, *command = command
        elif command and command[0].startswith("--context="):
            context = command.pop(0).split("=", 1)[1]
        local = {"status", "session", "checkpoint", "version", "help", "agent-help", "hooks", "--help", "-h", "--version"}
        if command and command[0] not in local:
            value = request({"kind": "entire", "context": context}).strip()
            if value:
                env["ENTIRE_TOKEN"] = value
    os.execve(executable, [executable, *arguments], env)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, KeyError, json.JSONDecodeError):
        print("Developer credential bridge unavailable; no host-network fallback", file=sys.stderr)
        raise SystemExit(2)
