"""Never run on the host namespace: synthetic addresses and real nft hooks."""
from __future__ import annotations

import asyncio
import ctypes
import ipaddress
import os
from pathlib import Path
import socket
import struct
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import host_policy
from scenarios import laboratory, exchange, eof

PROVIDER4 = "104.16.0.1"
PROVIDER6 = "2606:4700::1234"
PEER = "8.8.8.8"
OTHER = "9.9.9.9"
PEER_PORT = 10443


def contained():
    parent = os.environ.get("OMP_PRIVACY_TEST_HOST_NETNS")
    assert parent and os.readlink("/proc/self/ns/net") != parent, "Refusing host network changes"
    assert [name for _, name in socket.if_nameindex()] == ["lo"], "Unexpected routable interface"


def address(value):
    family = "-6" if ":" in value else "-4"
    prefix = "/128" if family == "-6" else "/32"
    command = ["ip", family, "address", "add", value + prefix, "dev", "lo"]
    if family == "-6":
        command.append("nodad")
    host_policy.native(command)


def listener(address, port):
    family = socket.AF_INET6 if ":" in address else socket.AF_INET
    server = socket.socket(family, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((address, port))
    server.listen(8)
    server.settimeout(1)
    return server


def connects(address, port):
    family = socket.AF_INET6 if ":" in address else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as connection:
        connection.settimeout(0.3)
        try:
            return connection.connect_ex((address, port)) == 0
        except OSError:
            return False


def accept_once(server):
    connection, _ = server.accept()
    connection.close()


class Capture:
    def __init__(self, targets):
        self.targets = {(ipaddress.ip_address(address).packed, port) for address, port in targets}
        self.socket = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3))
        self.socket.bind(("lo", 0))
        self.socket.setblocking(False)

    def outgoing(self):
        matched = 0
        while True:
            try:
                packet, metadata = self.socket.recvfrom(65536)
            except BlockingIOError:
                break
            if metadata[2] != socket.PACKET_OUTGOING or len(packet) < 54:
                continue
            if packet[12:14] == b"\x08\x00":
                protocol, destination = packet[23], packet[30:34]
                offset = 14 + (packet[14] & 15) * 4
            elif packet[12:14] == b"\x86\xdd":
                protocol, destination, offset = packet[20], packet[38:54], 54
            else:
                continue
            if protocol not in (6, 17) or len(packet) < offset + 4:
                continue
            port = struct.unpack_from("!H", packet, offset + 2)[0]
            if (destination, port) in self.targets:
                matched += 1
        return matched

    def close(self):
        self.socket.close()


def packets(worker):
    contained()
    assert os.getuid() == (1 if worker else 0)
    host_policy.native(["ip", "link", "set", "dev", "lo", "up"])
    for value in (PROVIDER4, PROVIDER6, PEER, OTHER):
        address(value)
    endpoints = ((PROVIDER4, 18080), (PROVIDER6, 18081), (PEER, PEER_PORT), (OTHER, 18082))
    servers = {endpoint: listener(*endpoint) for endpoint in endpoints}
    capture = Capture([(PROVIDER4, 18080), (PROVIDER6, 18081), (OTHER, 5353)])
    try:
        # Prove each route/listener actually works before installing the deny.
        for endpoint, server in servers.items():
            assert connects(*endpoint)
            accept_once(server)
        assert capture.outgoing() > 0, "Packet tap did not observe the working pre-policy path"
        with tempfile.TemporaryDirectory() as directory:
            policy = Path(directory) / "policy.nft"
            policy.write_text(host_policy.nft_policy(1 if worker else 1000, PEER, PEER_PORT))
            host_policy.native(["nft", "--check", "-f", str(policy)])
            host_policy.native(["nft", "-f", str(policy)])
        if worker:
            # unshare --keep-caps retains setup authority across non-root exec;
            # erase it before actual UID1 egress, as in the deployed service.
            class Header(ctypes.Structure):
                _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]
            class Data(ctypes.Structure):
                _fields_ = [("effective", ctypes.c_uint32), ("permitted", ctypes.c_uint32), ("inheritable", ctypes.c_uint32)]
            libc = ctypes.CDLL(None, use_errno=True)
            assert libc.prctl(47, 4, 0, 0, 0) == 0  # PR_CAP_AMBIENT_CLEAR_ALL
            assert libc.capset(ctypes.byref(Header(0x20080522, 0)), ctypes.byref((Data * 2)())) == 0
            assert os.getuid() == 1
        assert not connects(PROVIDER4, 18080)
        assert not connects(PROVIDER6, 18081)
        assert capture.outgoing() == 0, "A provider TCP packet escaped the output boundary"
        assert connects(PEER, PEER_PORT)
        accept_once(servers[(PEER, PEER_PORT)])
        if worker:
            assert not connects(OTHER, 18082)
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as dns:
                try:
                    dns.sendto(b"synthetic isolated DNS-route probe", (OTHER, 5353))
                except OSError:
                    pass
            assert capture.outgoing() == 0, "Dedicated worker emitted unapproved TCP/DNS traffic"
        else:
            assert connects(OTHER, 18082), "Unrelated non-CDN destination was blocked"
            accept_once(servers[(OTHER, 18082)])
    finally:
        capture.close()
        for server in servers.values():
            server.close()


async def network_event():
    contained()
    async with laboratory() as (controller, state, connect, closed):
        await controller.arm()
        reader, writer, header = await connect()
        assert header.startswith(b"HTTP/1.1 200")
        await exchange(reader, writer)
        watcher = asyncio.create_task(controller.network_events())
        await asyncio.sleep(0)  # The watcher binds before its first receive await.
        try:
            host_policy.native(["ip", "address", "add", "127.0.0.2/8", "dev", "lo"])
            await eof(reader)
            await asyncio.wait_for(closed.get(), 2)
            assert state["ip"] in controller.approved and controller.phase == "TRIPPED"
            assert controller.reason == "host-network-changed"
            _, rejected, header = await connect()
            assert header.startswith(b"HTTP/1.1 503") and state["requests"] == 1
            rejected.close()
            await rejected.wait_closed()
        finally:
            writer.close()
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)


if __name__ == "__main__":
    contained()
    if sys.argv[1] == "network-event":
        asyncio.run(network_event())
    else:
        packets(sys.argv[1] == "worker")
