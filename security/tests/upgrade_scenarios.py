"""Real owned files and interrupted atomic replacement; never mutates host policies."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import browser_policy


def files():
    assert os.getuid() != 0
    with tempfile.TemporaryDirectory(prefix="owned-upgrade-") as temporary:
        base = Path(temporary)
        previous = browser_policy.CONFIG_DIR
        browser_policy.CONFIG_DIR = base
        journal_path = base / "browser-install.json"
        original = '{\n  "policies": {"DisableAppUpdate": true}\n}\n'
        legacy = json.loads(browser_policy.policies("http://127.0.0.1:10809")[0])
        legacy["policies"]["WebsiteFilter"] = {"Block": ["*://*.claude.ai/*"]}
        journal = {"files": {}}
        for name in ("first.json", "second.json"):
            target = base / name
            target.write_text(browser_policy.merge_policy(original, json.dumps(legacy)))
            target.chmod(0o600)
            info = target.stat()
            journal["files"][str(target)] = {"device": info.st_dev, "inode": info.st_ino,
                "sha256": hashlib.sha256(target.read_bytes()).hexdigest(), "original": original, "mode": 0o644}
        browser_policy.save_journal(journal_path, journal)
        try:
            second = base / "second.json"
            before = (base / "first.json").read_bytes()
            good = second.read_bytes()
            second.write_text("foreign edit")
            try:
                browser_policy.upgrade("http://127.0.0.1:10809")
            except ValueError:
                pass
            else:
                raise AssertionError("Upgrade overwrote an operator-edited policy")
            assert (base / "first.json").read_bytes() == before and second.read_text() == "foreign edit"
            second.write_bytes(good)
            browser_policy.upgrade("http://127.0.0.1:10809")
            browser_policy.upgrade("http://127.0.0.1:10809")
            saved = json.loads(journal_path.read_text())
            for name, entry in saved["files"].items():
                value = json.loads(Path(name).read_text())["policies"]
                assert value["DisableAppUpdate"] is True and "WebsiteFilter" not in value
                assert value["Proxy"]["Locked"] and value["Preferences"]["network.proxy.failover_direct"]["Value"] is False
                assert entry["original"] == original and entry["mode"] == 0o644
            # Cause a real journal rename failure after the policy was atomically replaced.
            target = base / "first.json"
            entry = saved["files"][str(target)]
            calls = 0
            backup = base / "interrupted-journal.json"

            def save():
                nonlocal calls
                calls += 1
                if calls == 2:
                    journal_path.rename(backup)
                    journal_path.mkdir()
                browser_policy.save_journal(journal_path, saved)

            try:
                browser_policy.replace_owned(target, target.read_bytes(), entry, os.getuid(), 0o600, save)
            except OSError:
                pass
            else:
                raise AssertionError("Interrupted journal commit unexpectedly succeeded")
            journal_path.rmdir()
            backup.rename(journal_path)
            interrupted = json.loads(journal_path.read_text())["files"][str(target)]
            assert "pending" in interrupted
            browser_policy.owned_entry(target, interrupted, os.getuid())
            browser_policy.upgrade("http://127.0.0.1:10809")
            browser_policy.uninstall()
            for name in ("first.json", "second.json"):
                target = base / name
                assert target.read_text() == original and target.stat().st_mode & 0o777 == 0o644
        finally:
            browser_policy.CONFIG_DIR = previous


if __name__ == "__main__":
    files()
