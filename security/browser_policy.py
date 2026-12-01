"""Mandatory PAC: protected Claude HTTPS uses only the explicitly armed gateway."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile

from privacy import CONFIG_DIR, private_file, proxy_config, read_config

BLOCK_PORT = 47690
DOMAINS = ("anthropic.com", "claude.ai", "claude.com")


def pac_script(proxy: str) -> str:
    parsed, port = proxy_config(proxy)
    if parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost"} or parsed.username is not None or parsed.password is not None:
        raise ValueError("Ordinary-browser fallback requires the current credential-free local HTTP proxy")
    # No DNS, public-IP probe or mutable remote PAC service. ES5 for both engines.
    return """function FindProxyForURL(url, host) {
  host = host.toLowerCase().replace(/\\.+$/, "");
  var protectedHosts = ["anthropic.com", "claude.ai", "claude.com"];
  for (var i = 0; i < protectedHosts.length; i++) {
    var name = protectedHosts[i];
    if (host === name || host.slice(-(name.length + 1)) === "." + name) {
      return "PROXY 127.0.0.1:47690";
    }
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return "DIRECT";
  return "PROXY 127.0.0.1:""" + str(port) + """";
}
"""


def policies(proxy: str) -> tuple[str, str]:
    script = pac_script(proxy)
    data = "data:application/x-ns-proxy-autoconfig;base64," + base64.b64encode(script.encode("ascii")).decode("ascii")
    firefox = {"policies": {
        "Proxy": {"Mode": "autoConfig", "AutoConfigURL": data, "Locked": True},
        "Preferences": {
            "network.proxy.failover_direct": {"Value": False, "Status": "locked"},
            "media.peerconnection.enabled": {"Value": False, "Status": "locked"},
            "geo.enabled": {"Value": False, "Status": "locked"},
        },
        # Admission is owned by the protected CONNECT listener, not a static deny.
    }}
    chrome = {"ProxySettings": {"ProxyMode": "pac_script", "ProxyPacUrl": data, "ProxyPacMandatory": True}}
    return json.dumps(firefox, indent=2) + "\n", json.dumps(chrome, indent=2) + "\n"


def firefox_locations() -> set[Path]:
    result = {Path("/etc/firefox/policies/policies.json")}
    executable = shutil.which("firefox")
    if executable:
        result.add(Path(executable).resolve().parent / "distribution/policies.json")
    for process in Path("/proc").iterdir():
        if not process.name.isdecimal():
            continue
        try:
            binary = Path(os.readlink(process / "exe"))
            if binary.name in {"firefox", "firefox-bin", "zen", "zen-bin"}:
                result.add(binary.parent / "distribution/policies.json")
        except OSError:
            continue
    return result


def user_locations(uid: int) -> set[Path]:
    result = set()
    for target in firefox_locations():
        parent = target.parent
        while not parent.exists() and parent != parent.parent:
            parent = parent.parent
        if parent.stat().st_uid == uid:
            result.add(target)
    return result


def save_journal(path: Path, journal: dict):
    temporary = path.with_name(path.name + ".new")
    private_file(temporary, json.dumps(journal))
    os.replace(temporary, path)


def merge_policy(original: str | None, managed: str) -> str:
    value = json.loads(original) if original is not None else {"policies": {}}
    additions = json.loads(managed)["policies"]
    if not isinstance(value, dict) or not isinstance(value.get("policies"), dict) or set(value["policies"]) & set(additions):
        raise ValueError("Existing proxy or managed-policy keys require explicit operator review")
    return json.dumps({**value, "policies": {**value["policies"], **additions}}, indent=2) + "\n"


def owned_entry(target: Path, entry: dict, uid: int) -> dict:
    info = target.lstat()
    if target.is_symlink() or not stat.S_ISREG(info.st_mode) or info.st_uid != uid:
        raise ValueError("Owned regular policy/deployment file required")
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    for candidate in (entry, entry.get("pending", {})):
        if ((info.st_dev, info.st_ino) == (candidate.get("device"), candidate.get("inode"))
                and candidate.get("sha256") and digest == candidate["sha256"]
                and not info.st_mode & 0o022):
            return candidate
    raise ValueError("Owned file changed or was replaced")


def replace_owned(target: Path, content: bytes, entry: dict, uid: int, mode: int, save):
    """Journal both inodes before atomic replacement; interrupted upgrades can resume."""
    actual = owned_entry(target, entry, uid)
    for key in ("device", "inode", "sha256"):
        entry[key] = actual[key]
    entry.pop("pending", None)
    fd, name = tempfile.mkstemp(prefix=".omp-policy-", dir=target.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fchmod(stream.fileno(), mode)
            os.fsync(stream.fileno())
            info = os.fstat(stream.fileno())
        pending = {"device": info.st_dev, "inode": info.st_ino,
                   "sha256": hashlib.sha256(content).hexdigest()}
        entry["pending"] = pending
        save()
        owned_entry(target, entry, uid)
        os.replace(temporary, target)
        entry.update(pending)
        entry.pop("pending")
        save()
    finally:
        temporary.unlink(missing_ok=True)


def upgrade(proxy: str):
    if os.geteuid() == 0:
        raise ValueError("Portable policy upgrade requires the actual non-root operator")
    path = CONFIG_DIR / "browser-install.json"
    info = path.lstat()
    if path.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Private owned browser journal required")
    journal = json.loads(path.read_text())
    content, _ = policies(proxy)
    replacements = {}
    for name, entry in journal["files"].items():
        target = Path(name)
        owned_entry(target, entry, os.getuid())
        # Original text/mode stay untouched; never merge the previously managed keys.
        replacements[target] = merge_policy(entry.get("original"), content).encode()
    for target, data in replacements.items():
        replace_owned(target, data, journal["files"][str(target)], os.getuid(), 0o600,
                      lambda: save_journal(path, journal))
    print("Owned portable browser policies upgraded; restart browsers after the host upgrade")


def install(proxy: str):
    if os.geteuid() == 0:
        raise ValueError("User-owned Zen setup must run as the actual non-root operator")
    content, _ = policies(proxy)
    path = CONFIG_DIR / "browser-install.json"
    journal = json.loads(path.read_text()) if path.exists() else {"files": {}}
    for target in user_locations(os.getuid()):
        if str(target) in journal["files"]:
            entry = journal["files"][str(target)]
            info = target.lstat()
            if target.is_symlink() or (info.st_dev, info.st_ino) != (entry["device"], entry["inode"]) or not entry["sha256"] or hashlib.sha256(target.read_bytes()).hexdigest() != entry["sha256"]:
                raise ValueError("Previously owned portable browser policy changed")
            if target.read_text() != merge_policy(entry.get("original"), content):
                raise ValueError("Changing existing browser proxy policy requires explicit uninstall")
            continue
        parent = target.parent
        while not parent.exists() and parent != parent.parent:
            parent = parent.parent
        parent_info = parent.stat()
        if (parent.is_symlink() or parent_info.st_uid != os.getuid() or parent_info.st_mode & 0o002 or
                (parent_info.st_mode & 0o020 and parent_info.st_gid != os.getgid())):
            raise ValueError("Expected operator-owned non-public browser directory")
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        existing = target.exists() or target.is_symlink()
        fd = os.open(target, (os.O_RDWR if existing else os.O_WRONLY | os.O_CREAT | os.O_EXCL) | os.O_NOFOLLOW, 0o600)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            os.close(fd)
            raise ValueError("Operator-owned regular policy required")
        original = None
        try:
            if existing:
                with os.fdopen(os.dup(fd), "r") as source:
                    original = source.read()
                os.lseek(fd, 0, os.SEEK_SET)
            merged = merge_policy(original, content)
        except BaseException:
            os.close(fd)
            if not existing:
                target.unlink()
            raise
        entry = {"device": info.st_dev, "inode": info.st_ino, "sha256": None,
                 "original": original, "mode": stat.S_IMODE(info.st_mode)}
        journal["files"][str(target)] = entry
        recorded = False
        try:
            save_journal(path, journal)
            recorded = True
            with os.fdopen(fd, "w") as stream:
                fd = -1
                stream.truncate(0)
                stream.write(merged)
                stream.flush()
                os.fchmod(stream.fileno(), 0o600)
            entry["sha256"] = hashlib.sha256(merged.encode()).hexdigest()
            save_journal(path, journal)
        except BaseException:
            if not recorded and not existing and target.lstat().st_ino == info.st_ino:
                target.unlink()
            raise
        finally:
            if fd >= 0:
                os.close(fd)
    print("User-owned Firefox/Zen policy installed; restart those browsers before use")


def uninstall():
    path = CONFIG_DIR / "browser-install.json"
    if not path.exists():
        return
    journal = json.loads(path.read_text())
    for name, entry in journal["files"].items():
        target = Path(name)
        if not target.exists() and not target.is_symlink():
            continue
        if entry.get("sha256"):
            owned_entry(target, entry, os.getuid())
        else:
            info = target.lstat()
            if target.is_symlink() or info.st_uid != os.getuid() or (info.st_dev, info.st_ino) != (entry["device"], entry["inode"]):
                raise ValueError("Refusing to remove a foreign partial policy")
    for name, entry in journal["files"].items():
        target = Path(name)
        if entry.get("original") is None:
            target.unlink(missing_ok=True)
        else:
            fd = os.open(target, os.O_WRONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, "w") as stream:
                info = os.fstat(stream.fileno())
                expected = entry.get("pending", entry)
                if (info.st_dev, info.st_ino) not in ((entry["device"], entry["inode"]), (expected["device"], expected["inode"])):
                    raise ValueError("Policy replaced during restoration")
                stream.truncate(0)
                stream.write(entry["original"])
                stream.flush()
                os.fchmod(stream.fileno(), entry["mode"])
    path.unlink()
    print("Owned user-browser policy removed; original policy restored where present; restart those browsers")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("install", "upgrade", "uninstall"))
    options = parser.parse_args()
    try:
        if options.action == "install":
            install(read_config()["proxy"])
        elif options.action == "upgrade":
            upgrade(read_config()["proxy"])
        else:
            uninstall()
    except (ValueError, OSError, KeyError):
        print("Browser policy setup refused or incomplete; existing settings require owner review")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
