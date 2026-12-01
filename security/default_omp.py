#!/usr/bin/env python3
"""Protected ordinary OMP entry; composes unchanged production isolation."""
from __future__ import annotations
import asyncio
import ctypes
import ctypes.util
import errno
import hashlib
import json
import os
from pathlib import Path
import shlex
import socket
import stat
import sys
import tempfile
import privacy
import client_session
import development_access

SOURCE = Path(__file__).resolve()
BASE_SANDBOX = privacy.sandbox_args
MARKER = "# Managed protected ordinary OMP entry\n"


def locations() -> tuple[Path, Path, Path]:
    return (privacy.HOME / ".local/bin/omp", privacy.CONFIG_DIR / "default-entry.json",
            privacy.CONFIG_DIR / "native/omp")


def script(action: str = "run") -> bytes:
    return ("#!/bin/sh\n" + MARKER + "exec " + shlex.quote(sys.executable) + " "
            + shlex.quote(str(SOURCE)) + " " + action + ' -- "$@"\n').encode()


def journal() -> dict:
    info = locations()[1].lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Entry journal must be a private owner-controlled regular file")
    value = json.loads(locations()[1].read_text())
    if value.get("version") != 1 or value.get("scriptSha256") != hashlib.sha256(script()).hexdigest():
        raise ValueError("Entry belongs to another launcher; explicit migration required")
    native = Path(value["native"])
    if not native.is_absolute() or native == locations()[0] or not native.is_file():
        raise ValueError("Original native executable is missing")
    with native.open("rb") as stream:
        if stream.read(4) != b"\x7fELF":
            raise ValueError("Expected the genuine compiled native executable")
    return value


def managed(path: Path) -> bool:
    return (not path.is_symlink() and path.is_file() and path.stat().st_uid == os.getuid()
            and path.read_bytes() == script())


def companion_original() -> bytes:
    return ("#!/bin/sh\n" + privacy.MARKER + "exec " + shlex.quote(sys.executable) + " "
            + shlex.quote(str(Path(privacy.__file__).resolve())) + ' "$@"\n').encode()


def companion_check(value: dict) -> Path | None:
    if "companion" not in value:
        return None
    path = privacy.HOME / ".local/bin/omp-claude-privacy"
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or path.read_bytes() not in (
            value["companion"]["text"].encode(), script("compat")):
        raise ValueError("Foreign or edited companion entry retained")
    return path


def replace_companion(path: Path, content: bytes, mode: int, value: dict) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        stream.write(content)
    try:
        temporary.chmod(mode)
        companion_check(value)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)




def install() -> None:
    entry, record, alias = locations()
    entry.parent.mkdir(parents=True, exist_ok=True)
    if record.exists() or record.is_symlink():
        value = journal()
        if not managed(entry) and not (entry.is_symlink() and os.readlink(entry) == value["originalLink"]):
            raise ValueError("Native entry changed; refusing replacement")
    else:
        if not entry.is_symlink() or entry.lstat().st_uid != os.getuid():
            raise ValueError("Install requires the existing owner-controlled native OMP symlink")
        native = entry.resolve(strict=True)
        with native.open("rb") as stream:
            if stream.read(4) != b"\x7fELF":
                raise ValueError("Refusing a non-native or recursive entry")
        if alias.exists() or alias.is_symlink():
            raise ValueError("Foreign native alias retained")
        value = {"version": 1, "originalLink": os.readlink(entry), "native": str(native),
                 "scriptSha256": hashlib.sha256(script()).hexdigest()}
        companion = privacy.HOME / ".local/bin/omp-claude-privacy"
        if companion.exists() or companion.is_symlink():
            info = companion.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or companion.read_bytes() != companion_original():
                raise ValueError("Foreign or edited companion entry retained")
            value["companion"] = {"text": companion.read_text(), "mode": stat.S_IMODE(info.st_mode)}
        privacy.private_file(record, json.dumps(value) + "\n")
    companion = companion_check(value)
    alias.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if alias.exists() or alias.is_symlink():
        if not alias.is_symlink() or os.readlink(alias) != value["native"]:
            raise ValueError("Private native alias changed")
    else:
        alias.symlink_to(value["native"])
    if not managed(entry):
        with tempfile.NamedTemporaryFile(dir=entry.parent, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(script())
        try:
            temporary.chmod(0o700)
            if not entry.is_symlink() or os.readlink(entry) != value["originalLink"]:
                raise ValueError("Entry changed during installation")
            os.replace(temporary, entry)
        finally:
            temporary.unlink(missing_ok=True)
    if companion and companion.read_bytes() != script("compat"):
        replace_companion(companion, script("compat"), 0o700, value)
    print("Ordinary omp now requires production containment; native binary/auth retained; no automatic arm")


def uninstall() -> None:
    entry, record, alias = locations()
    value = journal()
    original = entry.is_symlink() and os.readlink(entry) == value["originalLink"]
    if not original and not managed(entry):
        raise ValueError("Edited or foreign omp entry retained")
    companion = companion_check(value)
    if alias.exists() or alias.is_symlink():
        if not alias.is_symlink() or os.readlink(alias) != value["native"]:
            raise ValueError("Edited native alias retained")
    elif not original:
        raise ValueError("Missing native alias before entry restoration")
    if not original:
        with tempfile.NamedTemporaryFile(dir=entry.parent, delete=False) as stream:
            temporary = Path(stream.name)
        temporary.unlink()
        try:
            temporary.symlink_to(value["originalLink"])
            os.replace(temporary, entry)
        finally:
            temporary.unlink(missing_ok=True)
    if companion and companion.read_bytes() != value["companion"]["text"].encode():
        replace_companion(companion, value["companion"]["text"].encode(), value["companion"]["mode"], value)
    alias.unlink(missing_ok=True)
    record.unlink()
    print("Original native omp symlink restored; auth/settings and host deny retained")


def in_containment() -> bool:
    try:
        parent = os.environ.get("OMP_PRIVACY_HOST_NETNS")
        return bool(parent and parent != os.readlink("/proc/self/ns/net")
                    and not any(Path("/sys").iterdir())
                    and [name for _, name in socket.if_nameindex()] == ["lo"]
                    and not Path("/run/dbus/system_bus_socket").exists())
    except OSError:
        return False


def workspaces(arguments: list[str]) -> tuple[list[str], list[Path]]:
    args, paths = list(arguments), [Path.cwd().resolve()]
    index = 0
    owns_flags = bool(args and args[0] in ("bash", "sh", "zsh", "shell", "acp"))
    while index < len(args) and not owns_flags:
        item = args[index]
        if item == "--":
            break
        if item in ("--cwd", "--add-dir"):
            index += 1
            if index == len(args):
                raise ValueError("Workspace option needs a directory")
            path = Path(args[index]).expanduser().resolve(strict=True)
            args[index] = str(path)
            paths.append(path)
        elif item.startswith(("--cwd=", "--add-dir=")):
            key, value = item.split("=", 1)
            path = Path(value).expanduser().resolve(strict=True)
            args[index] = key + "=" + str(path)
            paths.append(path)
        index += 1
    result, home = [], privacy.HOME.resolve()
    for path in dict.fromkeys(paths):
        if path in (home, home / ".omp"):
            continue
        if not path.is_dir() or path == Path("/tmp") or not (path.is_relative_to(home) or path.is_relative_to("/tmp")):
            raise ValueError("Start omp in a project beneath HOME or /tmp, not a system root")
        if any(path.is_relative_to(home / name) for name in (".config", ".cache", ".local", ".ssh", ".gnupg", ".mozilla", ".pki")):
            raise ValueError("Private application directories are not workspaces")
        result.append(path)
    return args, result


def filesystem_sandbox(projects: list[Path]):
    def build(runtime: Path, command: list[str], manifest: dict | None) -> list[str]:
        base = BASE_SANDBOX(runtime, command, manifest)
        args = base[:-len(command)] if command else base
        for name in ("/home", "/root", "/var", "/mnt", "/media", "/srv"):
            if Path(name).is_dir():
                args += ["--tmpfs", name]
        home = privacy.HOME
        args += ["--dir", str(home)]
        def bind(path: Path, *, writable=False):
            if path.exists():
                args.extend(["--bind" if writable else "--ro-bind", str(path), str(path)])
        # Even callers with GUI environment inherited must not expose host GUI IPC.
        args += ["--tmpfs", "/run/user", "--tmpfs", "/tmp/.X11-unix"]
        # Native auth, identity and all approval/publication extensions remain native.
        bind(home / ".omp", writable=True)
        for name in (".local/bin", ".local/lib", ".local/share/omp-chat", ".local/share/omp-network",
                     ".local/share/language-servers", ".local/share/uv/tools", ".cargo/bin",
                     ".rustup/toolchains", ".bun/bin", ".dotnet/tools"):
            bind(home / name)
        bind(SOURCE.parent)
        bind(runtime, writable=True)
        bind(runtime / "operator")  # Connect is allowed; replacing the broker inode is not.
        for name in ("config.json", "install.json", "default-entry.json", "native", "shims"):
            bind(privacy.CONFIG_DIR / name)
        browser = runtime / "browser"
        browser.mkdir(mode=0o700)
        args += ["--bind", str(browser), str(privacy.CONFIG_DIR / "firefox")]
        args += development_access.mounts(home, runtime)
        for path in projects:
            bind(path, writable=True)
        for path in (home / ".omp/run", home / ".omp/agent/cache"):
            if path.is_dir():
                args += ["--tmpfs", str(path)]
        for name in ("/etc/NetworkManager", "/etc/netplan", "/etc/iwd", "/etc/connman",
                     "/etc/wpa_supplicant", "/etc/hostapd", "/etc/wireguard", "/etc/openvpn",
                     "/etc/ppp", "/etc/systemd/network", "/etc/sysconfig/network-scripts"):
            if Path(name).is_dir():
                args += ["--tmpfs", name]
        empty = runtime / "empty-network-settings"
        privacy.private_file(empty, "")
        for name in ("/etc/wpa_supplicant.conf", "/etc/hostapd.conf", "/etc/network/interfaces"):
            if Path(name).is_file():
                args += ["--ro-bind", str(empty), str(Path(name).resolve())]
        hosts = runtime / "hosts"
        privacy.private_file(hosts, "127.0.0.1 localhost\n::1 localhost\n")
        args += ["--ro-bind", str(hosts), "/etc/hosts"]
        return args + command
    return build


def install_socket_filter() -> None:
    """Native-ABI filter inherited by genuine OMP, its threads and child tools."""
    name = ctypes.util.find_library("seccomp")
    if not name:
        raise ValueError("libseccomp is required; no unfiltered fallback")
    library = ctypes.CDLL(name)

    class Comparison(ctypes.Structure):
        _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_int),
                    ("datum_a", ctypes.c_uint64), ("datum_b", ctypes.c_uint64)]

    library.seccomp_init.argtypes = [ctypes.c_uint32]
    library.seccomp_init.restype = ctypes.c_void_p
    library.seccomp_release.argtypes = [ctypes.c_void_p]
    library.seccomp_release.restype = None
    library.seccomp_load.argtypes = [ctypes.c_void_p]
    library.seccomp_load.restype = ctypes.c_int
    library.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    library.seccomp_syscall_resolve_name.restype = ctypes.c_int
    library.seccomp_rule_add_array.argtypes = [
        ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint,
        ctypes.POINTER(Comparison)]
    library.seccomp_rule_add_array.restype = ctypes.c_int
    context = library.seccomp_init(0x7fff0000)  # SCMP_ACT_ALLOW for unrelated syscalls.
    if not context:
        raise OSError(errno.ENOMEM, "Socket filter initialization failed")
    try:
        def deny(syscall: str, *comparisons):
            number = library.seccomp_syscall_resolve_name(syscall.encode("ascii"))
            if number < 0:
                raise ValueError("Required syscall filter is unavailable")
            values = (Comparison * len(comparisons))(*comparisons)
            result = library.seccomp_rule_add_array(
                context, 0x00050000 | errno.EPERM, number, len(comparisons), values)
            if result < 0:
                raise OSError(-result, "Socket filter rule failed")

        # Linux AF_UNIX=1, AF_INET=2, AF_INET6=10, AF_NETLINK=16.
        # Deny other current and future families, including packet/radio/vsock.
        for syscall in ("socket", "socketpair"):
            for family in (0, *range(3, 10), *range(11, 16)):
                deny(syscall, Comparison(0, 4, family, 0))  # SCMP_CMP_EQ.
            deny(syscall, Comparison(0, 5, 17, 0))  # SCMP_CMP_GE.
            # Only private NETLINK_ROUTE=0 is needed for interface inspection.
            deny(syscall, Comparison(0, 4, 16, 0), Comparison(2, 1, 0, 0))
        # io_uring socket operations do not traverse the socket syscall filter.
        for syscall in ("io_uring_setup", "io_uring_enter", "io_uring_register"):
            deny(syscall)
        result = library.seccomp_load(context)
        if result < 0:
            raise OSError(-result, "Socket filter load failed")
    finally:
        library.seccomp_release(context)
    os.environ["OMP_SOCKET_POLICY"] = "restricted-v1"


def _native_arguments(arguments: list[str], overlay: Path) -> list[str]:
    args = list(arguments)
    first = args[0] if args else ""
    # Native resolveCliArgv hoists utilities and strips launch-only globals.
    # Shells/help and management hints must reach that dispatcher unchanged.
    raw = first in {"bash", "sh", "zsh", "shell", "help", "--help", "-h", "--version", "-v"}
    reserved = first in {"extensions", "list", "remove", "uninstall", "marketplace",
                         "discover", "upgrade", "enable", "disable"}
    management_hint = reserved and (len(args) == 1 or (
        first == "marketplace" and args[1] in {"add", "remove", "rm", "update", "list"}) or
        any(not item.startswith("-") and "@" in item for item in args[1:]))
    if raw or management_hint:
        return args
    return ["--offline", "--config", str(overlay),
            "--extension", str(SOURCE.with_name("control_extension.ts")), *args]


def exec_native(arguments: list[str]) -> None:
    if not in_containment() or os.environ.get("OMP_DEFAULT_BOUNDARY") != "v1" or (
            os.environ.get("OMP_SOCKET_POLICY") != "restricted-v1") or not os.environ.get(client_session.CONTROL_ENV):
        raise ValueError("Restart ordinary omp; older or unfiltered sessions are not accepted")
    value = journal()
    alias = locations()[2]
    if not alias.is_symlink() or alias.resolve(strict=True) != Path(value["native"]):
        raise ValueError("Native alias changed")
    args = _native_arguments(arguments, Path(os.environ["XDG_STATE_HOME"]).parent / "omp-config.json")
    os.execv(str(alias), [str(alias), *args])


def run(arguments: list[str]) -> int:
    value = journal()
    args, projects = workspaces(arguments)
    external_mode = any(item == "--mode=rpc-ui" or (
        item == "--mode" and index + 1 < len(args) and args[index + 1] == "rpc-ui")
        for index, item in enumerate(args))
    if args[:1] in (["acp"], ["browser-relay"]) or external_mode:
        raise ValueError("External terminal/desktop bridges are not supported")
    alias = locations()[2]
    if not alias.is_symlink() or alias.resolve(strict=True) != Path(value["native"]):
        raise ValueError("Native alias changed")
    if in_containment():
        exec_native(args)
    os.environ["OMP_DEFAULT_BOUNDARY"] = "v1"
    os.environ.pop("OMP_SOCKET_POLICY", None)
    privacy.read_config()
    return asyncio.run(client_session.launch(
        args, filesystem_sandbox(projects), SOURCE, Path(value["native"])))


def main() -> int:
    try:
        action, *arguments = sys.argv[1:]
        if action == "install" and not arguments:
            install()
            return 0
        if action == "uninstall" and not arguments:
            uninstall()
            return 0
        if action == "__session":
            if not in_containment() or len(arguments) < 2 or arguments[1] != "--":
                raise ValueError("Session helper requires the production private boundary")
            return asyncio.run(client_session.inside(Path(arguments[0]), arguments[2:], SOURCE))
        if action == "__native":
            if not in_containment() or os.environ.get("OMP_DEFAULT_BOUNDARY") != "v1":
                raise ValueError("Native helper requires the production private boundary")
            install_socket_filter()
            token = os.environ.pop(client_session.REGISTER_ENV)
            client_session.control_request("register", token)
            exec_native(arguments)
            raise AssertionError("Native exec unexpectedly returned")
        if action == "compat":
            arguments = arguments[1:] if arguments[:1] == ["--"] else arguments
            if arguments[:1] == ["run"]:
                args = arguments[1:]
                return run(args[1:] if args[:1] == ["--"] else args)
            if arguments[:1] in (["install"], ["uninstall"]):
                raise ValueError("Restore the ordinary entry before changing the optional launcher")
            sys.argv = [str(Path(privacy.__file__).resolve()), *arguments]
            return privacy.main()
        if action == "run":
            return run(arguments[1:] if arguments[:1] == ["--"] else arguments)
        raise ValueError("Expected install, uninstall, or run")
    except (ValueError, OSError, TypeError, KeyError, json.JSONDecodeError) as error:
        # Report only trusted source locations/type, never exception text, URLs or arguments.
        frame = error.__traceback__
        location = "entry"
        while frame:
            if Path(frame.tb_frame.f_code.co_filename).parent == SOURCE.parent:
                location = f"{frame.tb_frame.f_code.co_name}:{frame.tb_lineno}"
            frame = frame.tb_next
        print(f"Protected omp refused ({location}, {type(error).__name__}); no host fallback. Check the owned installation and production gate. Inside a new ordinary omp session use /privacy status or /privacy arm.", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
