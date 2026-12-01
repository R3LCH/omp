"""Offline bootstrap policy regression; no host files or real transport are changed."""
from __future__ import annotations
import asyncio
from pathlib import Path
import tempfile
from unittest.mock import patch
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import host_policy
import native_transport

APPROVED = {"8.8.8.8": "US", "9.9.9.9": "CA"}


async def selected(observed, reviewed=APPROVED):
    instances = []

    class Core:
        proxy = "offline-transport-fixture"
        closed = False

        def __init__(self, *_args):
            instances.append(self)

        async def start(self):
            pass

        async def close(self):
            self.closed = True

    with tempfile.TemporaryDirectory() as temporary, patch.object(host_policy, "Core", Core), \
            patch.object(host_policy, "measure", lambda _proxy: frozenset(observed)), \
            patch.object(host_policy, "http_get", lambda *_args: b"ip=8.8.8.8\nloc=US\n"), \
            patch.object(host_policy, "review_egress_countries", lambda *_args: dict(reviewed)):
        try:
            return await host_policy.selected_egress({}, "1.1.1.1", Path("/fixture/xray"),
                                                     Path(temporary), "US", APPROVED)
        finally:
            assert instances and instances[0].closed, "Temporary transport was not closed"


async def main():
    assert await selected({"8.8.8.8"}) == APPROVED
    for observed, reviewed in [({"1.0.0.1"}, APPROVED), ({"8.8.8.8"}, {"8.8.8.8": "DE", "9.9.9.9": "CA"})]:
        try:
            await selected(observed, reviewed)
        except ValueError:
            pass
        else:
            raise AssertionError("An unapproved address or changed country was accepted")
    for value in ({}, {"127.0.0.1": "US"}, {"8.8.8.8": "us"}, {"8.8.8.8": None}):
        try:
            native_transport.approved_country_map(value)
        except ValueError:
            pass
        else:
            raise AssertionError("Invalid approval mapping accepted")
    print("Explicit colleague exit mapping accepted; unknown exits and changed countries denied; transport cleaned up")


if __name__ == "__main__":
    asyncio.run(main())
