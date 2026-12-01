"""Opaque CONNECT gate: fixed approved exits and bounded technical recovery."""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
from pathlib import Path
import socket
import struct
import time

from privacy import LIMIT, close_writer, destination, private_file, tunnel
from native_transport import Core, approved_ipv4s, measure, public_ipv4, resolve_v4, upstream_connection
from browser_policy import BLOCK_PORT, DOMAINS

RECOVERY_DELAY = 5.0
RECOVERY_MAX_DELAY = 60.0

class Gate:
    def __init__(self, approved: frozenset[str], state: Path, proxy="", *, core: Core | None = None,
                 witness=measure, resolver=resolve_v4):
        self.approved = approved_ipv4s(approved)
        self.state_path, self.proxy, self.core = state, proxy, core
        self.witness, self.resolver = witness, resolver
        self.phase, self.reason, self.generation = "BLOCKED", "manual-arm-required", 0
        self.clock_offset = time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic()
        self.writers: set[asyncio.StreamWriter] = set()
        self.probes = asyncio.Lock()
        self.recovery_at: float | None = None
        self.recovery_delay = RECOVERY_DELAY
        self.save()

    def save(self):
        # No IPs, URLs, account data or transport credentials in public status.
        private_file(self.state_path, json.dumps({"state": self.phase, "reason": self.reason}))

    def trip(self, reason: str):
        self.recovery_at = None
        self.recovery_delay = RECOVERY_DELAY
        self.phase, self.reason = "TRIPPED", reason
        self.generation += 1
        for writer in tuple(self.writers):
            writer.transport.abort()
        if self.core:
            self.core.stop()
        self.save()

    def _technical_trip(self, reason: str):
        self.trip(reason)
        self.recovery_at = time.monotonic() + RECOVERY_DELAY

    async def check(self, generation: int):
        if generation != self.generation or self.phase != "ARMED":
            return False
        async with self.probes:
            if generation != self.generation or self.phase != "ARMED":
                return False
            try:
                observed = await asyncio.to_thread(self.witness, self.proxy)
            except Exception:
                if generation == self.generation and self.phase == "ARMED":
                    self._technical_trip("egress-unavailable")
                return False
            if generation != self.generation or self.phase != "ARMED":
                return False
            if abs(time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic() - self.clock_offset) > 0.05:
                self._technical_trip("system-resumed")
                return False
            if not observed or not observed.issubset(self.approved):
                self._technical_trip("egress-drift")
                return False
            return True

    async def arm(self):
        generation = self.generation
        async with self.probes:
            if generation != self.generation:
                raise ValueError("Cannot arm: control state changed")
            if self.phase == "ARMED":
                return
            self.recovery_at = None
            await self._arm(generation)

    async def _arm(self, generation: int):
        clock_offset = time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic()
        try:
            if self.core:
                await self.core.start()
                self.proxy = self.core.proxy
            if generation != self.generation:
                raise ValueError("Control state changed during transport startup")
            observed = await asyncio.to_thread(self.witness, self.proxy)
        except Exception:
            if generation != self.generation:
                if self.core:
                    self.core.stop()
                raise ValueError("Cannot arm: control state changed") from None
            self._technical_trip("egress-unavailable")
            raise ValueError("Cannot arm: fixed transport unavailable") from None
        if generation != self.generation:
            if self.core:
                self.core.stop()
            raise ValueError("Cannot arm: control state changed")
        if (not observed or not observed.issubset(self.approved) or
                abs(time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic() - clock_offset) > 0.05):
            self._technical_trip("egress-drift")
            raise ValueError("Cannot arm: approved exit mismatch")
        self.clock_offset = clock_offset
        self.phase, self.reason = "ARMED", "approved-set-matched"
        self.recovery_at, self.recovery_delay = None, RECOVERY_DELAY
        try:
            self.save()
        except OSError:
            self.trip("state-store-unavailable")
            raise

    async def _recover(self):
        async with self.probes:
            if (self.phase != "TRIPPED" or self.recovery_at is None or
                    time.monotonic() < self.recovery_at):
                return
            generation, delay = self.generation, self.recovery_delay
            try:
                await self._arm(generation)
            except ValueError:
                # A stale result must never undo an intervening operator trip.
                if self.recovery_at is not None:
                    self.recovery_delay = min(delay * 2, RECOVERY_MAX_DELAY)
                    self.recovery_at = time.monotonic() + self.recovery_delay
            except asyncio.CancelledError:
                if generation == self.generation:
                    self.trip("recovery-cancelled")
                raise

    async def connect(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, *, browser=False):
        remote_writer, established = None, False
        generation = self.generation
        self.writers.add(writer)
        try:
            async with asyncio.timeout(30):
                head = await reader.readuntil(b"\r\n\r\n")
                if len(head) > LIMIT:
                    raise ValueError("Oversize request")
                first = head.split(b"\r\n", 1)[0].decode("ascii").split(" ")
                if len(first) != 3 or first[0] != "CONNECT" or first[2] not in {"HTTP/1.0", "HTTP/1.1"}:
                    raise ValueError("CONNECT required")
                host, port = destination(first[1])
                if browser and not any(host.lower().rstrip(".") == domain or
                                       host.lower().rstrip(".").endswith("." + domain) for domain in DOMAINS):
                    raise ValueError("Browser proxy accepts only protected Claude hosts")
                if port != 443 or not await self.check(generation):
                    raise ValueError("Protected HTTPS is blocked")
                address = await asyncio.to_thread(self.resolver, self.proxy, host)
                if generation != self.generation or self.phase != "ARMED":
                    raise ValueError("Egress changed during DNS")
                # Numeric IPv4 prevents remote DNS rebinding and IPv6 exit selection.
                # Client TLS still uses its original SNI and validates its real certificate.
                remote_reader, remote_writer = await upstream_connection(self.proxy, public_ipv4(address) + ":443")
                self.writers.add(remote_writer)
                if generation != self.generation or self.phase != "ARMED":
                    raise ValueError("Egress changed during CONNECT")
                writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await writer.drain()
                established = True
            await tunnel(reader, writer, remote_reader, remote_writer)
        except asyncio.CancelledError:
            raise
        except Exception:
            if not established and not writer.is_closing():
                with contextlib.suppress(Exception):
                    writer.write(b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                    await writer.drain()
        finally:
            self.writers.discard(writer)
            if remote_writer:
                self.writers.discard(remote_writer)
                await close_writer(remote_writer)
            await close_writer(writer)

    async def browser_connect(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        await self.connect(reader, writer, browser=True)

    async def monitor(self, interval=1.0):
        while True:
            started = time.monotonic()
            await asyncio.sleep(interval)
            if self.phase == "ARMED":
                if (time.monotonic() - started > interval + 2 or
                        abs(time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic() - self.clock_offset) > 0.05):
                    self._technical_trip("suspend-or-controller-stall")
                else:
                    await self.check(self.generation)
            elif self.phase == "TRIPPED":
                await self._recover()

    async def network_events(self):
        with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE) as events:
            events.bind((0, 1 | 0x10 | 0x40 | 0x100 | 0x400))
            events.setblocking(False)
            while True:
                await asyncio.get_running_loop().sock_recv(events, 65536)
                if self.phase == "ARMED" or self.recovery_at is not None:
                    self._technical_trip("host-network-changed")


async def serve(settings: dict, profile: dict, runtime: Path, state: Path):
    if (settings.get("egressPolicy") != "approved-ipv4-set-v1" or
            set(settings["approvedAddressCountries"]) != set(settings["approvedIpv4s"]) or
            set(settings["approvedAddressCountries"].values()) != {"DE", "PL"} or len(settings["approvedIpv4s"]) != 2):
        raise ValueError("Explicit exact DE/PL approved-set settings required")
    for name in list(os.environ):
        if name.upper().endswith("_PROXY") or name.startswith("PI_PROXY"):
            os.environ.pop(name, None)
    core = Core(settings["xray"], profile, settings["peerIpv4"], runtime)
    gate = Gate(approved_ipv4s(settings["approvedIpv4s"]), state, core=core)
    control = runtime / "control.sock"
    control.unlink(missing_ok=True)
    gateway = runtime / "gateway.sock"
    gateway.unlink(missing_ok=True)

    async def command(reader, writer):
        try:
            peer = writer.get_extra_info("socket").getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
            _, uid, _ = struct.unpack("3i", peer)
            message = await asyncio.wait_for(reader.readline(), 2)
            if message != b"status\n" and uid not in {0, settings["operatorUid"]}:
                raise PermissionError("Operator required")
            if message == b"arm\n":
                await gate.arm()
            elif message == b"trip\n":
                gate.trip("operator-blocked")
            elif message != b"status\n":
                raise ValueError("Unknown command")
            writer.write(json.dumps({"state": gate.phase, "reason": gate.reason}).encode() + b"\n")
            await writer.drain()
        except Exception:
            with contextlib.suppress(Exception):
                writer.write(b'{"state":"BLOCKED","reason":"command-failed"}\n')
                await writer.drain()
        finally:
            await close_writer(writer)

    async with await asyncio.start_unix_server(command, path=str(control), limit=128) as controller:
        # Parent directory is service-owned, not writable by other users.
        # SO_PEERCRED, not an HTTP flag or a public endpoint, authorizes arming.
        os.chmod(control, 0o666)
        async with await asyncio.start_unix_server(gate.connect, path=str(gateway), limit=LIMIT) as proxy:
            os.chmod(gateway, 0o666)
            try:
                async with await asyncio.start_server(gate.browser_connect, "127.0.0.1", BLOCK_PORT, limit=LIMIT) as browser, asyncio.TaskGroup() as group:
                    group.create_task(controller.serve_forever())
                    group.create_task(proxy.serve_forever())
                    group.create_task(browser.serve_forever())
                    group.create_task(gate.monitor())
                    group.create_task(gate.network_events())
            finally:
                gate.trip("controller-stopped")
                await core.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--settings", required=True, type=Path)
    parser.add_argument("--profile", required=True, type=Path)
    parser.add_argument("--runtime", default=Path("/run/omp-claude-privacy"), type=Path)
    parser.add_argument("--state", default=Path("/var/lib/omp-claude-privacy/status.json"), type=Path)
    args = parser.parse_args()
    try:
        settings, profile = json.loads(args.settings.read_text()), json.loads(args.profile.read_text())
        asyncio.run(serve(settings, profile, args.runtime, args.state))
    except (Exception, KeyboardInterrupt):
        print("Claude egress controller stopped; protected access remains blocked.")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
