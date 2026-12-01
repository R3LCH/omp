"""Explicit operator setup; never runs sudo, edits Happ, or auto-approves a new IP."""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys
import tempfile

from privacy import CONFIG_DIR, private_file, proxy_config, read_config
from native_transport import Core, approved_country_map, approved_ipv4s, core_config, http_get, measure, public_ipv4, resolve_v4, review_egress_countries
import browser_policy

BASE = Path("/etc/omp-claude-privacy")
LIB = Path("/usr/local/lib/omp-claude-privacy")
UNITS = Path("/etc/systemd/system")
SERVICE = "omp-claude-privacy"
FIREWALL = SERVICE + "-firewall.service"
SOURCES = ("privacy.py", "native_transport.py", "gate.py", "host_policy.py", "browser_policy.py", "extension.ts")
# Published authoritative lists: https://www.cloudflare.com/ips-v4 and /ips-v6.
# Deliberately blocks shared CDN destinations, not only one DNS answer/cache.
CF4 = ("173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
       "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
       "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
       "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22")
CF6 = ("2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
       "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32")


def fingerprint(directory: Path) -> str:
    digest = hashlib.sha256()
    for name in SOURCES:
        digest.update(name.encode() + b"\0" + (directory / name).read_bytes() + b"\0")
    return digest.hexdigest()


def root_file(path: Path):
    info = path.lstat()
    if path.is_symlink() or not path.is_file() or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError("Root-owned, non-writable deployment file required")


def root_parent(path: Path):
    for parent in (path.parent, *path.parent.parents):
        try:
            info = parent.lstat()
        except FileNotFoundError:
            continue
        if parent.is_symlink() or not parent.is_dir() or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("Privileged policy paths require root-owned non-writable parents")


def public_parents(path: Path):
    root_parent(path)
    missing = []
    for parent in (path.parent, *path.parent.parents):
        if parent.exists():
            break
        missing.append(parent)
    for parent in reversed(missing):
        parent.mkdir(mode=0o755)
        parent.chmod(0o755)


def atomic_json(path: Path, value: dict):
    temporary = path.with_name(path.name + ".new")
    private_file(temporary, json.dumps(value))
    os.replace(temporary, path)


def write_owned(path: Path, content: bytes | Path, mode: int, journal: dict, *, original: str | None = None):
    public_parents(path)
    if original is not None:
        root_file(path)
    flags = os.O_RDWR if original is not None else os.O_WRONLY | os.O_CREAT | os.O_EXCL
    fd = os.open(path, flags | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if original is not None:
        with os.fdopen(os.dup(fd), "rb") as source:
            unchanged = source.read() == original.encode()
        os.lseek(fd, 0, os.SEEK_SET)
        if not unchanged:
            os.close(fd)
            raise ValueError("Existing root policy changed before installation")
    entry = {"device": info.st_dev, "inode": info.st_ino, "sha256": None,
             "original": original, "originalMode": info.st_mode & 0o777}
    journal["files"][str(path)] = entry
    recorded = False
    try:
        atomic_json(BASE / "journal.json", journal)
        recorded = True
        digest = hashlib.sha256()
        with os.fdopen(fd, "wb") as output:
            fd = -1
            if original is not None:
                output.truncate(0)
            if isinstance(content, Path):
                with content.open("rb") as source:
                    while chunk := source.read(1 << 20):
                        output.write(chunk)
                        digest.update(chunk)
            else:
                output.write(content)
                digest.update(content)
            output.flush()
            os.fchmod(output.fileno(), entry["originalMode"] if original is not None else mode)
        entry["sha256"] = digest.hexdigest()
        atomic_json(BASE / "journal.json", journal)
    except BaseException:
        if not recorded and path.lstat().st_ino == info.st_ino:
            if original is None:
                path.unlink()
            journal["files"].pop(str(path), None)
        raise
    finally:
        if fd >= 0:
            os.close(fd)


def installed_manifest() -> dict:
    path = BASE / "manifest.json"
    root_file(path)
    value = json.loads(path.read_text())
    if value.get("version") != 1 or value.get("phase") != "active" or value.get("sourceFingerprint") != fingerprint(Path(__file__).resolve().parent):
        raise ValueError("Installed guard and source differ; explicit operator upgrade required")
    for name, digest in value["files"].items():
        candidate = Path(name)
        root_file(candidate)
        if hashlib.sha256(candidate.read_bytes()).hexdigest() != digest:
            raise ValueError("Installed enforcement file changed")
    for name, entry in value["portablePolicies"].items():
        candidate = Path(name)
        info = candidate.lstat()
        if candidate.is_symlink() or info.st_uid != value["operatorUid"] or info.st_mode & 0o022 or hashlib.sha256(candidate.read_bytes()).hexdigest() != entry["sha256"]:
            raise ValueError("Operator-owned portable browser policy changed")
    return value


def nft_policy(uid: int, peer: str, port: int) -> str:
    peer = public_ipv4(peer)
    if not isinstance(uid, int) or uid < 1 or not isinstance(port, int) or not 1 <= port <= 65535:
        raise ValueError("Valid dedicated UID and peer port required")
    # One atomic batch; repeat application does not append rules or open a gap.
    return f"""add table inet omp_claude_privacy
delete table inet omp_claude_privacy
table inet omp_claude_privacy {{
 set protected4 {{ type ipv4_addr; flags interval; elements = {{ {', '.join(CF4)} }}; }}
 set protected6 {{ type ipv6_addr; flags interval; elements = {{ {', '.join(CF6)} }}; }}
 chain output {{
  type filter hook output priority -150; policy accept;
  meta skuid {uid} ct direction reply accept
  meta skuid {uid} ip daddr {peer} tcp dport {port} accept
  meta skuid {uid} reject with icmpx type admin-prohibited
  ip saddr 127.0.0.1 tcp sport {browser_policy.BLOCK_PORT} reject with icmpx type admin-prohibited
  ip daddr @protected4 reject with icmpx type admin-prohibited
  ip6 daddr @protected6 reject with icmpx type admin-prohibited
 }}
 chain input {{
  type filter hook input priority -150; policy accept;
  ip saddr {peer} tcp sport {port} accept
  ip saddr @protected4 drop
  ip6 saddr @protected6 drop
 }}
}}
"""


def browser_policies(proxy: str, operator_uid: int) -> tuple[dict[Path, tuple[str, str]], dict[str, dict]]:
    content, chrome = browser_policy.policies(proxy)
    portable = browser_policy.user_locations(operator_uid)
    portable_hashes = {}
    for target in portable:
        info = target.lstat()
        actual = target.read_text()
        value = json.loads(actual)
        additions = json.loads(content)["policies"]
        if (target.is_symlink() or info.st_uid != operator_uid or info.st_mode & 0o022 or
                any(value.get("policies", {}).get(key) != setting for key, setting in additions.items())):
            raise ValueError("Install and verify operator-owned Zen policy before privileged setup")
        original = {**value, "policies": {key: setting for key, setting in value["policies"].items() if key not in additions}}
        portable_hashes[str(target)] = {"sha256": hashlib.sha256(actual.encode()).hexdigest(), "insidePolicy": original}
    result = {target: (content, "firefox") for target in browser_policy.firefox_locations() if target not in portable}
    for directory in ("/etc/opt/chrome/policies/managed", "/etc/chromium/policies/managed"):
        result[Path(directory) / "omp-claude-privacy.json"] = (chrome, "chromium")
    for target in result:
        root_parent(target)
    return result, portable_hashes


def unit_files() -> dict[Path, str]:
    return {
        UNITS / FIREWALL: f"""[Unit]
Description=Persistent Claude direct-egress deny boundary
DefaultDependencies=no
Before=network-pre.target
Wants=network-pre.target
[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f {BASE}/policy.nft
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
""",
        UNITS / (SERVICE + ".service"): f"""[Unit]
Description=Explicitly armed fixed-egress Claude gateway
Requires={FIREWALL}
After={FIREWALL} network-online.target
Wants=network-online.target
[Service]
User={SERVICE}
Group={SERVICE}
UMask=0077
ExecStart=/usr/bin/python3 -B {LIB}/gate.py --settings %d/settings --profile %d/profile
LoadCredential=settings:{BASE}/settings.json
LoadCredential=profile:{BASE}/profile.json
RuntimeDirectory={SERVICE}
RuntimeDirectoryMode=0755
StateDirectory={SERVICE}
StateDirectoryMode=0700
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_NETLINK
RestrictNamespaces=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictRealtime=yes
CapabilityBoundingSet=
AmbientCapabilities=
Restart=no
[Install]
WantedBy=multi-user.target
"""}


def native(command: list[str], *, capture=False) -> bytes:
    executable = shutil.which(command[0], path="/usr/sbin:/usr/bin:/sbin:/bin")
    if executable is None:
        raise FileNotFoundError("Required native system tool missing")
    command = [executable, *command[1:]]
    result = subprocess.run(command, check=True, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE if capture else subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return result.stdout or b""


def canonical_kernel() -> str:
    data = json.loads(native(["nft", "-j", "list", "table", "inet", "omp_claude_privacy"], capture=True))
    def clean(value):
        if isinstance(value, dict):
            return {key: clean(item) for key, item in value.items() if key not in {"handle", "metainfo"}}
        if isinstance(value, list):
            return [clean(item) for item in value if not isinstance(item, dict) or "metainfo" not in item]
        return value
    return json.dumps(clean(data), sort_keys=True, separators=(",", ":"))


def read_private(path: Path) -> dict:
    info = path.lstat()
    if path.is_symlink() or not path.is_file() or info.st_mode & 0o077 or info.st_uid not in {0, int(os.environ.get("SUDO_UID", os.getuid()))}:
        raise ValueError("Owner-only regular private file required")
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise ValueError("Private configuration must be a JSON object")
    return value


def selected_profile(exported: dict) -> dict:
    outbounds = exported.get("outbounds", [])
    if not isinstance(outbounds, list) or any(not isinstance(item, dict) for item in outbounds):
        raise ValueError("Native outbound list required")
    selected = [item for item in outbounds if item.get("protocol") not in {"freedom", "blackhole"}]
    if len(selected) != 1:
        raise ValueError("Exactly one encrypted selected server required; never choose between alternate servers")
    profile = {"outbounds": selected}
    core_config(profile, "1.1.1.1", "/run/transport-inspection.sock")
    return profile


async def selected_egress(profile: dict, peer: str, executable: Path, parent: Path, country: str,
                          approved: dict[str, str]) -> dict[str, str]:
    approved = approved_country_map(approved)
    if country not in approved.values():
        raise ValueError("Configured country must be in the operator-reviewed address mapping")
    parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix="selected-native-", dir=parent) as temporary:
        core = Core(str(executable), profile, peer, Path(temporary))
        try:
            await core.start()
            observed = await asyncio.to_thread(measure, core.proxy)
            if not observed.issubset(approved):
                raise ValueError("Selected transport uses an address not explicitly approved by the operator")
            body = await asyncio.to_thread(http_get, core.proxy, "https://1.1.1.1/cdn-cgi/trace")
            trace = dict(line.split("=", 1) for line in body.decode("ascii").splitlines() if "=" in line)
            if trace.get("loc") != country or public_ipv4(trace["ip"]) not in approved:
                raise ValueError("Selected transport country or exit changed during bootstrap")
            reviewed = await asyncio.to_thread(review_egress_countries, core.proxy, frozenset(approved))
            if reviewed != approved:
                raise ValueError("Country review differs from the operator-approved address mapping")
            if not (await asyncio.to_thread(measure, core.proxy)).issubset(approved):
                raise ValueError("Selected transport introduced an unapproved exit during review")
            return reviewed
        finally:
            await core.close()


def prepare(options):
    source = Path(__file__).resolve().parent
    repository = source.parent if (source.parent / "publication.json").is_file() else source
    if any(path.resolve().is_relative_to(repository) for path in
           (options.profile, options.output, options.approved_exits)):
        raise ValueError("Private transport state must be outside the reusable source repository")
    normalized = options.output.with_name(options.output.name + ".transport.json")
    if options.output.exists() or normalized.exists() or not options.accept_shared_cdn_impact:
        raise ValueError("Explicit address/CDN approval and new private output paths required")
    approved_inputs = approved_country_map(read_private(options.approved_exits))
    profile = selected_profile(read_private(options.profile))
    config = read_config()
    proxy_config(config["proxy"])
    browser_policy.policies(config["proxy"])
    outbound = profile["outbounds"][0]
    servers = outbound["settings"].get("vnext") or outbound["settings"].get("servers")
    peer = resolve_v4(config["proxy"], servers[0]["address"])
    executable = options.xray.resolve()
    if not executable.is_file() or not os.access(executable, os.X_OK):
        raise ValueError("An actual compatible native Xray executable is required")
    core_config(profile, peer, "/run/transport-inspection.sock")
    approved = asyncio.run(selected_egress(profile, peer, executable, options.output.parent,
                                         config["country"], approved_inputs))
    private_file(normalized, json.dumps(profile))
    private_file(options.output, json.dumps({"profileFile": str(normalized.resolve()), "xray": str(executable),
        "peerIpv4": peer, "approvedIpv4s": sorted(approved), "operatorUid": os.getuid(), "regularBrowserProxy": config["proxy"],
        "egressPolicy": "approved-ipv4-set-v1", "approvedAddressCountries": approved,
        "countryReviewSource": "https://ipwho.is", "acceptSharedCdnImpact": True}, indent=2))
    print("Private immutable bootstrap saved; no account request sent; exit is not armed")


def install(path: Path):
    config = read_private(path)
    if config.get("egressPolicy") != "approved-ipv4-set-v1" or config.get("acceptSharedCdnImpact") is not True:
        raise ValueError("Explicit approved-set and shared-CDN operator decision required")
    if (BASE / "manifest.json").exists():
        raise ValueError("Existing deployment requires explicit uninstall/upgrade; no silent re-pin")
    root_parent(BASE / "journal.json")
    if BASE.exists() and any(BASE.iterdir()):
        previous = read_private(BASE / "journal.json")
        if previous.get("project") != SERVICE or previous.get("phase") != "uninstalled":
            raise ValueError("Recover the existing owned deployment before reinstalling")
    profile = read_private(Path(config["profileFile"]))
    compiled = core_config(profile, config["peerIpv4"], "/run/transport-inspection.sock")
    approved = approved_country_map(config["approvedAddressCountries"])
    if approved_ipv4s(config["approvedIpv4s"]) != frozenset(approved):
        raise ValueError("Exact operator-approved address-country mapping required")
    if not isinstance(config["operatorUid"], int) or config["operatorUid"] <= 0:
        raise ValueError("An actual non-root operator UID is required")
    pwd.getpwuid(config["operatorUid"])
    executable = Path(config["xray"]).resolve()
    root_parent(executable)
    root_file(executable)
    native(["/usr/bin/python3", "-c", "import sys; assert sys.version_info >= (3, 12)"])
    policies, portable = browser_policies(config["regularBrowserProxy"], config["operatorUid"])
    units = unit_files()
    original_policies = {}
    for target in [*policies, *units, *(LIB / name for name in SOURCES), LIB / "xray"]:
        root_parent(target)
        if target.exists() or target.is_symlink():
            if target not in policies or policies[target][1] != "firefox":
                raise ValueError("Existing unmanaged deployment/policy file; refusing overwrite")
            root_file(target)
            if not target.stat().st_mode & 0o004:
                raise ValueError("Private administrator policy requires explicit operator review")
            original = target.read_text()
            merged = browser_policy.merge_policy(original, policies[target][0])
            original_policies[target] = original
            policies[target] = (merged, "firefox")
    for name in ("policy.nft", "settings.json", "profile.json", "kernel.json"):
        target = BASE / name
        if target.exists() or target.is_symlink():
            root_file(target)
            if target.stat().st_mode & 0o077:
                raise ValueError("Retained private deployment file must be owner-only")
    try:
        account = pwd.getpwnam(SERVICE)
        if (account.pw_dir != "/nonexistent" or account.pw_gecos != "OMP Claude privacy egress" or
                account.pw_shell not in {"/usr/sbin/nologin", "/sbin/nologin"}):
            raise ValueError("Existing service account is not owned by this setup")
    except KeyError:
        native(["useradd", "--system", "--user-group", "--no-create-home", "--home-dir", "/nonexistent",
                "--shell", "/usr/sbin/nologin", "--comment", "OMP Claude privacy egress", SERVICE])
        account = pwd.getpwnam(SERVICE)
    peer_port = (compiled["outbounds"][0]["settings"].get("vnext") or compiled["outbounds"][0]["settings"].get("servers"))[0]["port"]
    public_parents(BASE / "journal.json")
    journal = {"project": SERVICE, "phase": "installing", "files": {}, "servicesAttempted": False}
    atomic_json(BASE / "journal.json", journal)
    policy = BASE / "policy.nft"
    private_file(policy, nft_policy(account.pw_uid, config["peerIpv4"], peer_port))
    native(["nft", "--check", "-f", str(policy)])
    snapshot = {name: (Path(__file__).resolve().parent / name).read_bytes() for name in SOURCES}
    for name, content in snapshot.items():
        write_owned(LIB / name, content, 0o644, journal)
    write_owned(LIB / "xray", executable, 0o755, journal)
    settings = {key: config[key] for key in ("peerIpv4", "approvedIpv4s", "approvedAddressCountries", "egressPolicy", "operatorUid")}
    settings["xray"] = str(LIB / "xray")
    private_file(BASE / "settings.json", json.dumps(settings))
    private_file(BASE / "profile.json", json.dumps(profile))
    for target, content in {**{key: value[0] for key, value in policies.items()}, **units}.items():
        write_owned(target, content.encode(), 0o644, journal, original=original_policies.get(target))
    # Failures retain the deny table and an owner-only creation journal.
    native(["nft", "-f", str(policy)])
    private_file(BASE / "kernel.json", canonical_kernel())
    for prefix in (*CF4, *CF6):
        native(["ss", "-K", "dst", prefix])
    journal["servicesAttempted"] = True
    atomic_json(BASE / "journal.json", journal)
    native(["systemctl", "daemon-reload"])
    native(["systemctl", "enable", "--now", FIREWALL, SERVICE + ".service"])
    private_file(BASE / "kernel.json", canonical_kernel())
    manifest = {"version": 1, "phase": "active", "sourceFingerprint": fingerprint(LIB),
                "files": {name: entry["sha256"] for name, entry in journal["files"].items()},
                "firefoxPolicies": [str(target) for target, (_, kind) in policies.items() if kind == "firefox"] + list(portable),
                "portablePolicies": portable, "operatorUid": config["operatorUid"],
                "firefoxOriginalPolicies": {str(path): json.loads(text) for path, text in original_policies.items()}}
    write_owned(BASE / "manifest.json", json.dumps(manifest).encode(), 0o644, journal)
    journal["phase"] = "active"
    atomic_json(BASE / "journal.json", journal)
    print("Persistent host deny installed; gateway starts BLOCKED; restart normal browsers before use")


def upgrade(path: Path):
    """Upgrade only the recorded deployment; the persistent deny is never removed."""
    config = read_private(path)
    root_file(BASE / "manifest.json")
    manifest = json.loads((BASE / "manifest.json").read_text())
    journal = read_private(BASE / "journal.json")
    if journal.get("project") != SERVICE or journal.get("phase") not in {"active", "upgrading"}:
        raise ValueError("An active owned installation or interrupted owned upgrade is required")
    settings = read_private(BASE / "settings.json")
    profile = read_private(BASE / "profile.json")
    keys = ("peerIpv4", "approvedIpv4s", "approvedAddressCountries", "egressPolicy", "operatorUid")
    if any(config.get(key) != settings.get(key) for key in keys):
        raise ValueError("Upgrade cannot change approved exits, transport peer or operator")
    if config.get("acceptSharedCdnImpact") is not True:
        raise ValueError("Existing shared-CDN decision required")
    compiled = core_config(profile, settings["peerIpv4"], "/run/transport-inspection.sock")
    outbound = compiled["outbounds"][0]["settings"]
    port = (outbound.get("vnext") or outbound.get("servers"))[0]["port"]
    account = pwd.getpwnam(SERVICE)
    if (account.pw_dir != "/nonexistent" or account.pw_gecos != "OMP Claude privacy egress" or
            account.pw_shell not in {"/usr/sbin/nologin", "/sbin/nologin"}):
        raise ValueError("Dedicated service identity changed")
    for name, entry in journal["files"].items():
        target = Path(name)
        root_parent(target)
        browser_policy.owned_entry(target, entry, 0)
    policies, portable = browser_policies(config["regularBrowserProxy"], settings["operatorUid"])
    if set(portable) != set(manifest["portablePolicies"]) or any(
            portable[name]["insidePolicy"] != manifest["portablePolicies"][name]["insidePolicy"] for name in portable):
        raise ValueError("Portable policy locations or unrelated settings changed")
    units = unit_files()
    public = {*policies, *units, *(LIB / name for name in SOURCES), LIB / "xray"}
    expected = set(manifest["files"])
    if {str(target) for target in public} != expected:
        raise ValueError("Deployment file set changed; upgrade refuses unmanaged paths")
    retained = {}
    for target in (BASE / "settings.json", BASE / "profile.json", LIB / "xray"):
        root_file(target)
        retained[str(target)] = hashlib.sha256(target.read_bytes()).hexdigest()
    source = Path(__file__).resolve().parent
    snapshot = {name: (source / name).read_bytes() for name in SOURCES}
    digest = hashlib.sha256()
    for name, content in snapshot.items():
        digest.update(name.encode() + b"\0" + content + b"\0")
    candidate = digest.hexdigest()
    if journal["phase"] == "active":
        if manifest.get("sourceFingerprint") != fingerprint(LIB):
            raise ValueError("Installed source fingerprint changed")
        for name, digest in manifest["files"].items():
            if hashlib.sha256(Path(name).read_bytes()).hexdigest() != digest:
                raise ValueError("Installed file differs from its manifest")
        root_file(BASE / "kernel.json")
        if canonical_kernel() != (BASE / "kernel.json").read_text():
            raise ValueError("Live deny differs before upgrade")
        journal["upgrade"] = {"candidate": candidate, "retained": retained}
        journal["phase"] = "upgrading"
        atomic_json(BASE / "journal.json", journal)
    elif journal.get("upgrade") != {"candidate": candidate, "retained": retained}:
        raise ValueError("Interrupted upgrade requires the same source and retained private configuration")
    # Stop only the gateway, never the persistent firewall unit/table.
    native(["systemctl", "stop", SERVICE + ".service"])
    save = lambda: atomic_json(BASE / "journal.json", journal)

    def replace(target: Path, content: bytes, mode=0o644):
        root_parent(target)
        browser_policy.replace_owned(target, content, journal["files"][str(target)], 0, mode, save)

    # Legacy installation kept the root-private nft input outside its public manifest.
    policy = BASE / "policy.nft"
    if str(policy) not in journal["files"]:
        root_file(policy)
        info = policy.stat()
        journal["files"][str(policy)] = {
            "device": info.st_dev, "inode": info.st_ino,
            "sha256": hashlib.sha256(policy.read_bytes()).hexdigest(),
            "original": None, "originalMode": info.st_mode & 0o777}
        save()
    for name, content in snapshot.items():
        replace(LIB / name, content)
    for target, (content, kind) in policies.items():
        entry = journal["files"][str(target)]
        if kind == "firefox":
            content = browser_policy.merge_policy(entry.get("original"), content)
        mode = entry["originalMode"] if entry.get("original") is not None else 0o644
        replace(target, content.encode(), mode)
    for target, content in units.items():
        replace(target, content.encode())
    replace(policy, nft_policy(account.pw_uid, settings["peerIpv4"], port).encode(), 0o600)
    native(["nft", "--check", "-f", str(policy)])
    native(["nft", "-f", str(policy)])
    private_file(BASE / "kernel.json", canonical_kernel())
    updated = {**manifest, "phase": "active", "sourceFingerprint": candidate,
               "browserRouteVersion": 2, "portablePolicies": portable,
               "files": {name: journal["files"][name]["sha256"] for name in expected}}
    replace(BASE / "manifest.json", json.dumps(updated).encode())
    native(["systemctl", "daemon-reload"])
    native(["systemctl", "start", SERVICE + ".service"])
    for name, digest in retained.items():
        if hashlib.sha256(Path(name).read_bytes()).hexdigest() != digest:
            raise ValueError("Retained private configuration or native transport changed")
    journal["phase"] = "active"
    journal.pop("upgrade")
    save()
    print("Owned host upgrade complete; persistent deny retained; gateway starts BLOCKED; restart normal browsers")


def verify():
    installed_manifest()
    expected = BASE / "kernel.json"
    root_file(expected)
    if canonical_kernel() != expected.read_text():
        raise ValueError("Live kernel enforcement differs from installed boundary")
    native(["systemctl", "is-active", "--quiet", FIREWALL])
    print(json.dumps({"hostEnforcement": True, "kernelSnapshotMatches": True,
        "managedBrowserFilesMatch": True, "browserRuntimeVerified": False,
        "scope": "current published Cloudflare IPv4/IPv6 ranges; normal browser domain policy requires restart and actual browser proof"}))


def uninstall():
    root_file(BASE / "journal.json")
    journal = read_private(BASE / "journal.json")
    if journal.get("project") != SERVICE:
        raise ValueError("No owned installation journal")
    # Check every surviving inode before removing anything, including partial writes.
    for name, entry in journal["files"].items():
        target = Path(name)
        if not target.exists() and not target.is_symlink():
            continue
        root_parent(target)
        root_file(target)
        info = target.stat()
        if entry.get("sha256"):
            browser_policy.owned_entry(target, entry, 0)
        elif (info.st_dev, info.st_ino) != (entry["device"], entry["inode"]):
            raise ValueError("Partial deployment file was replaced")
    tables = json.loads(native(["nft", "-j", "list", "tables"], capture=True))
    present = any(item.get("table", {}).get("name") == "omp_claude_privacy" and
                  item.get("table", {}).get("family") == "inet" for item in tables.get("nftables", []))
    if journal["servicesAttempted"]:
        for unit in (SERVICE + ".service", FIREWALL):
            try:
                native(["systemctl", "stop", unit])
            except subprocess.CalledProcessError:
                try:
                    native(["systemctl", "is-active", "--quiet", unit])
                except subprocess.CalledProcessError as error:
                    if error.returncode not in (3, 4):
                        raise
                else:
                    raise ValueError("Owned service is still active")
            if (UNITS / unit).exists():
                native(["systemctl", "disable", unit])
    if present:
        native(["nft", "delete", "table", "inet", "omp_claude_privacy"])
    for name, entry in journal["files"].items():
        target = Path(name)
        if entry.get("original") is None:
            target.unlink(missing_ok=True)
        else:
            fd = os.open(target, os.O_WRONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, "w") as output:
                info = os.fstat(output.fileno())
                expected = entry.get("pending", entry)
                if (info.st_dev, info.st_ino) not in ((entry["device"], entry["inode"]), (expected["device"], expected["inode"])):
                    raise ValueError("Root policy replaced during restoration")
                output.truncate(0)
                output.write(entry["original"])
                output.flush()
                os.fchmod(output.fileno(), entry["originalMode"])
    if journal["servicesAttempted"]:
        native(["systemctl", "daemon-reload"])
    journal.update(phase="uninstalled", files={}, servicesAttempted=False)
    atomic_json(BASE / "journal.json", journal)
    print("Host protection removed; private configuration and the inactive service account retained")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    setup = sub.add_parser("prepare")
    setup.add_argument("--profile", required=True, type=Path)
    setup.add_argument("--xray", required=True, type=Path)
    setup.add_argument("--output", default=CONFIG_DIR / "bootstrap.json", type=Path)
    setup.add_argument("--approved-exits", required=True, type=Path,
                       help="Owner-only JSON object mapping every explicitly approved public IPv4 to its reviewed country code")
    setup.add_argument("--accept-shared-cdn-impact", action="store_true", help="Blocks ALL shared Cloudflare destinations, possibly including the existing VPN's peer; review before root install")
    apply = sub.add_parser("install")
    apply.add_argument("--config", required=True, type=Path)
    update = sub.add_parser("upgrade")
    update.add_argument("--config", required=True, type=Path)
    sub.add_parser("verify")
    sub.add_parser("uninstall")
    options = parser.parse_args()
    try:
        if options.action == "prepare":
            prepare(options)
        else:
            if os.geteuid() != 0:
                raise PermissionError("Root operator required")
            os.umask(0o077)
            {"install": lambda: install(options.config), "upgrade": lambda: upgrade(options.config),
             "verify": verify, "uninstall": uninstall}[options.action]()
    except (ValueError, TypeError, IndexError, OSError, KeyError, subprocess.SubprocessError):
        print("Host setup refused or incomplete; no exit auto-approved. Check private inputs and operator prerequisites; an applied deny table is intentionally retained.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
