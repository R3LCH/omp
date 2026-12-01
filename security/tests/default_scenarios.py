"""Real files, inherited child namespaces and reversible normal-entry contracts."""
from __future__ import annotations
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import default_omp
import privacy


def socket_policy():
    """Exercise denied kernel APIs and allowed IPC, not identifiers or RF scans."""
    import ctypes
    import ctypes.util
    import errno
    for family, protocol in ((socket.AF_NETLINK, 16), (31, 0), (40, 0), (17, 0), (255, 0)):
        for create in (socket.socket, socket.socketpair):
            try:
                result = create(family, socket.SOCK_RAW, protocol)
            except OSError as error:
                assert error.errno == errno.EPERM, "Kernel API was not refused by the policy"
            else:
                if isinstance(result, tuple):
                    for item in result:
                        item.close()
                else:
                    result.close()
                raise AssertionError("Restricted socket family/protocol opened")
    for family in (socket.AF_INET, socket.AF_INET6):
        with socket.socket(family, socket.SOCK_STREAM):
            pass
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0):
        assert [name for _, name in socket.if_nameindex()] == ["lo"]
    left, right = socket.socketpair()
    with left, right:
        left.sendall(b"opaque local IPC")
        assert right.recv(64) == b"opaque local IPC"
    library = ctypes.CDLL(ctypes.util.find_library("seccomp"))
    library.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    library.seccomp_syscall_resolve_name.restype = ctypes.c_int
    number = library.seccomp_syscall_resolve_name(b"io_uring_setup")
    assert number >= 0
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    assert libc.syscall(ctypes.c_long(number), ctypes.c_uint(0), ctypes.c_void_p()) == -1
    assert ctypes.get_errno() == errno.EPERM


def installer():
    with tempfile.TemporaryDirectory() as directory:
        home = Path(directory)
        entry = home / ".local/bin/omp"
        entry.parent.mkdir(parents=True)
        native = shutil.which("true")
        assert native
        entry.symlink_to(native)
        original = os.readlink(entry)
        companion = entry.with_name("omp-claude-privacy")
        original_companion = default_omp.companion_original()
        companion.write_bytes(original_companion)
        companion.chmod(0o700)
        auth = home / ".omp/agent/agent.db"
        auth.parent.mkdir(parents=True)
        auth.write_bytes(b"synthetic native auth; never migrate or replace")
        env = dict(os.environ, HOME=str(home), XDG_CONFIG_HOME=str(home / ".config"), PYTHONDONTWRITEBYTECODE="1")
        def call(action):
            return subprocess.run([sys.executable, str(default_omp.SOURCE), action], env=env, text=True, capture_output=True)
        assert call("install").returncode == 0
        assert not entry.is_symlink()
        assert call("install").returncode == 0
        assert auth.read_bytes() == b"synthetic native auth; never migrate or replace"
        # The real ordinary script must refuse without production config/admission,
        # rather than executing the valid native ELF alias as a host fallback.
        denied = subprocess.run([str(entry), "--help"], env=env, capture_output=True)
        assert denied.returncode == 2
        original_script = entry.read_bytes()
        entry.write_bytes(b"#!/bin/sh\nexit 47\n")
        assert call("uninstall").returncode == 2
        assert entry.read_bytes() == b"#!/bin/sh\nexit 47\n"
        entry.write_bytes(original_script)
        protected_companion = companion.read_bytes()
        companion.write_bytes(b"#!/bin/sh\nexit 48\n")
        assert call("uninstall").returncode == 2
        assert entry.read_bytes() == original_script
        assert companion.read_bytes() == b"#!/bin/sh\nexit 48\n"
        companion.write_bytes(protected_companion)
        assert call("uninstall").returncode == 0
        assert entry.is_symlink() and os.readlink(entry) == original
        assert auth.read_bytes() == b"synthetic native auth; never migrate or replace"
        assert companion.read_bytes() == original_companion
        assert companion.stat().st_mode & 0o777 == 0o700
        alias = home / ".config/omp-claude-privacy/native/omp"
        alias.write_text("foreign alias must survive")
        assert call("install").returncode == 2
        assert alias.read_text() == "foreign alias must survive"
        assert entry.is_symlink() and os.readlink(entry) == original


def view():
    cache = Path.home() / ".cache/omp-default-boundary-tests"
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache) as directory:
        home = Path(directory)
        privacy.HOME, privacy.CONFIG_DIR = home, home / ".config/omp-claude-privacy"
        runtime = home / ".local/state/omp-claude-privacy/session"
        runtime.mkdir(parents=True)
        project = home / "Projects/selected"
        project.mkdir(parents=True)
        (project / "keep.txt").write_text("deliberate project content")
        hidden = [home / ".config/NetworkManager/synthetic.nmconnection", home / ".cache/wifi-scan",
                  home / ".local/share/Happ/logs/private", home / "other-private.txt"]
        for path in hidden:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("synthetic network metadata; not real SSID or IP")
        auth = home / ".omp/agent/agent.db"
        auth.parent.mkdir(parents=True)
        auth.write_bytes(b"retained native auth fixture")
        daemon = home / ".omp/run/host.sock"
        daemon.parent.mkdir(parents=True)
        ipc = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        ipc.bind(str(daemon))
        ipc.listen()
        probe = runtime / "probe.py"
        probe.write_text("import sys\nsys.path.insert(0, " + repr(str(default_omp.SOURCE.parent))
                         + ")\nsys.path.insert(0, " + repr(str(Path(__file__).resolve().parent))
                         + ")\n" + """import os, socket, subprocess, sys
from pathlib import Path
import default_omp
from default_scenarios import socket_policy
default_omp.install_socket_filter()
socket_policy()
assert [name for _, name in socket.if_nameindex()] == ['lo']
assert not any(Path('/sys').iterdir())
assert not Path('/run/dbus/system_bus_socket').exists()
assert not list(Path('/run/user').iterdir())
assert not list(Path('/tmp/.X11-unix').iterdir())
for path in sys.argv[1:5]:
    assert not Path(path).exists(), 'private host file became visible'
assert Path(sys.argv[5]).read_bytes() == b'retained native auth fixture'
assert Path(sys.argv[6]).read_text() == 'deliberate project content'
assert not Path(sys.argv[7]).exists()
assert Path('/etc/hosts').read_text() == '127.0.0.1 localhost\\n::1 localhost\\n'
parent = os.readlink('/proc/self/ns/net')
subprocess.run([sys.executable, '-c', 'import os,sys;sys.path.insert(0,sys.argv[2]);from default_scenarios import socket_policy;socket_policy();assert os.readlink(\"/proc/self/ns/net\")==sys.argv[1]', parent, str(default_omp.SOURCE.parent / 'tests')], check=True)
Path(sys.argv[6]).write_text('project edit succeeds')
""")
        # CWD is a real selected project: native --chdir and inherited tools must work.
        previous = Path.cwd()
        try:
            os.chdir(project)
            command = [sys.executable, "-B", str(probe), *map(str, hidden), str(auth), str(project / "keep.txt"), str(daemon)]
            args = default_omp.filesystem_sandbox([project])(runtime, command, None)
            env = dict(os.environ, HOME=str(home), XDG_CONFIG_HOME=str(home / ".config"), OMP_PRIVACY_HOST_NETNS=os.readlink("/proc/self/ns/net"))
            subprocess.run(args, env=env, check=True, timeout=15)
        finally:
            os.chdir(previous)
            ipc.close()
        assert (project / "keep.txt").read_text() == "project edit succeeds"
        assert all(path.read_text() == "synthetic network metadata; not real SSID or IP" for path in hidden)
        assert auth.read_bytes() == b"retained native auth fixture"


if __name__ == "__main__":
    {"installer": installer, "view": view}[sys.argv[1]]()
