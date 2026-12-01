"""Owned-file recovery; callers must provide isolated PID/network/mount namespaces."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def isolated():
    parent = os.environ.get("OMP_PRIVACY_TEST_HOST_NETNS")
    assert parent and os.readlink("/proc/self/ns/net") != parent, "Refusing host mutation"


def browser():
    isolated()
    assert os.getuid() != 0
    with tempfile.TemporaryDirectory() as temporary:
        base = Path(temporary)
        os.environ["XDG_CONFIG_HOME"] = str(base / "config")
        import browser_policy
        sleeper = shutil.which("sleep")
        assert sleeper
        binary = base / "zen"
        shutil.copyfile(sleeper, binary)
        binary.chmod(0o700)
        child = subprocess.Popen([str(binary), "30"])
        try:
            browser_policy.install("http://127.0.0.1:10809")
            target = base / "distribution/policies.json"
            original = target.read_bytes()
            target.write_bytes(b"operator-edited unrelated policy")
            try:
                browser_policy.uninstall()
            except ValueError:
                pass
            else:
                raise AssertionError("Uninstall deleted operator-edited policy")
            assert target.read_bytes() == b"operator-edited unrelated policy"
            target.write_bytes(original)
            browser_policy.uninstall()
            assert not target.exists()
            # An actual recorded, partially written inode is recoverable; no hash
            # can legitimately describe a write interrupted before completion.
            target.write_bytes(b"partial")
            info = target.stat()
            journal = {"files": {str(target): {"device": info.st_dev, "inode": info.st_ino, "sha256": None}}}
            browser_policy.save_journal(browser_policy.CONFIG_DIR / "browser-install.json", journal)
            browser_policy.uninstall()
            assert not target.exists()
            # Preserve a real existing setting and its mode, including a normal
            # primary-group-writable portable distribution directory.
            original_policy = '{"policies":{"DisableAppUpdate":true}}\n'
            target.write_text(original_policy)
            target.chmod(0o644)
            target.parent.chmod(0o775)
            browser_policy.install("http://127.0.0.1:10809")
            merged = json.loads(target.read_text())["policies"]
            assert merged["DisableAppUpdate"] is True and "Proxy" in merged
            browser_policy.install("http://127.0.0.1:10809")  # Idempotent, no new backup.
            saved = json.loads((browser_policy.CONFIG_DIR / "browser-install.json").read_text())["files"][str(target)]
            assert saved["original"] == original_policy
            browser_policy.uninstall()
            assert target.read_text() == original_policy and target.stat().st_mode & 0o777 == 0o644
        finally:
            child.terminate()
            child.wait()


def root_journal():
    isolated()
    assert os.getuid() == 0 and Path("/").stat().st_uid == 0
    import host_policy
    host_policy.BASE = Path("/run/private-install")
    host_policy.BASE.mkdir(mode=0o700)
    journal = {"project": host_policy.SERVICE, "phase": "installing", "files": {}, "servicesAttempted": False}
    host_policy.atomic_json(host_policy.BASE / "journal.json", journal)
    target = Path("/run/owned/policy.json")
    try:
        host_policy.write_owned(target, Path("/run/absent-input"), 0o644, journal)
    except FileNotFoundError:
        pass
    else:
        raise AssertionError("Missing input unexpectedly copied")
    assert target.exists() and target.read_bytes() == b""
    owned = Path("/run/owned/complete.json")
    host_policy.write_owned(owned, b"original", 0o644, journal)
    administrator = Path("/run/owned/existing-firefox.json")
    original = '{\n  "policies": {"DisableAppUpdate": true}\n}\n'
    administrator.write_text(original)
    administrator.chmod(0o644)
    import browser_policy
    managed, _ = browser_policy.policies("http://127.0.0.1:10809")
    merged = browser_policy.merge_policy(original, managed)
    host_policy.write_owned(administrator, merged.encode(), 0o644, journal, original=original)
    assert json.loads(administrator.read_text())["policies"]["DisableAppUpdate"] is True
    assert "Proxy" in json.loads(administrator.read_text())["policies"]
    # Real production namespace construction must remove only our denial.
    import privacy
    runtime = Path("/run/sandbox-inputs")
    runtime.mkdir()
    proof = "import json;from pathlib import Path;assert json.loads(Path(" + repr(str(administrator)) + ").read_text())==" + repr(json.loads(original))
    args = privacy.sandbox_args(runtime, ["/usr/bin/python3", "-B", "-c", proof], {
        "firefoxPolicies": [str(administrator)], "portablePolicies": {},
        "firefoxOriginalPolicies": {str(administrator): json.loads(original)}})
    # Already inside the fixture's private user namespace. Linux disallows
    # another UID-map write here; reuse only that namespace, not host routing.
    # The independent launcher scenario covers fresh user-namespace creation.
    args.remove("--unshare-user")
    child = subprocess.run(args, capture_output=True, timeout=10)
    assert child.returncode == 0, "Merged administrator policy sandbox failure: " + child.stderr.decode()
    assert json.loads((runtime / "firefox-policy-0.json").read_text()) == json.loads(original)
    interrupted = Path("/run/owned/interrupted-firefox.json")
    interrupted.write_text(original)
    interrupted.chmod(0o644)
    try:
        host_policy.write_owned(interrupted, Path("/run/absent-input"), 0o644, journal, original=original)
    except FileNotFoundError:
        pass
    else:
        raise AssertionError("Missing replacement input unexpectedly copied")
    assert interrupted.read_bytes() == b""
    retained = host_policy.BASE / "private-credential.json"
    retained.write_text("synthetic private fixture")
    retained.chmod(0o600)
    owned.write_bytes(b"operator edit")
    try:
        host_policy.uninstall()
    except ValueError:
        pass
    else:
        raise AssertionError("Uninstall removed edited owned policy")
    assert target.exists() and owned.read_bytes() == b"operator edit"
    owned.write_bytes(b"original")
    # Actual owned nft table: cleanup must not merely edit a journal or emit JSON.
    policy = Path("/run/owned/kernel.nft")
    policy.write_text(host_policy.nft_policy(1000, "8.8.8.8", 443))
    host_policy.native(["nft", "-f", str(policy)])
    snapshot = host_policy.canonical_kernel()
    browser_policy.replace_owned(administrator, merged.encode(), journal["files"][str(administrator)],
                                 0, 0o644, lambda: host_policy.atomic_json(host_policy.BASE / "journal.json", journal))
    assert host_policy.canonical_kernel() == snapshot, "Owned policy upgrade changed or removed the persistent deny"
    assert json.loads(administrator.read_text())["policies"]["DisableAppUpdate"] is True
    with socket.socket() as impostor:
        impostor.bind(("127.0.0.1", browser_policy.BLOCK_PORT))
        impostor.listen()
        with socket.socket() as client:
            client.settimeout(0.3)
            try:
                client.connect(impostor.getsockname())
            except OSError:
                pass
            else:
                raise AssertionError("A foreign-UID browser proxy listener answered through the kernel deny")
    host_policy.uninstall()
    assert not target.exists() and not owned.exists() and retained.read_text() == "synthetic private fixture"
    assert administrator.read_text() == original and administrator.stat().st_mode & 0o777 == 0o644
    assert interrupted.read_text() == original and interrupted.stat().st_mode & 0o777 == 0o644
    tables = json.loads(host_policy.native(["nft", "-j", "list", "tables"], capture=True))
    assert not any(item.get("table", {}).get("name") == "omp_claude_privacy" for item in tables["nftables"])
    assert json.loads((host_policy.BASE / "journal.json").read_text())["phase"] == "uninstalled"
    # Initial journal-save failure must not strand a new root-owned policy.
    # A directory at the atomic rename destination is a real filesystem error.
    (host_policy.BASE / "journal.json").unlink()
    (host_policy.BASE / "journal.json").mkdir()
    stranded = Path("/run/owned/no-journal.json")
    try:
        host_policy.write_owned(stranded, b"owned", 0o644, journal)
    except OSError:
        pass
    else:
        raise AssertionError("Invalid journal destination accepted")
    assert not stranded.exists(), "Initial journal failure stranded a privileged file"


if __name__ == "__main__":
    {"browser": browser, "root": root_journal}[sys.argv[1]]()
