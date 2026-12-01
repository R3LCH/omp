"""Independent native Xray transport; only the controller can reach its raw UDS."""
from __future__ import annotations

import asyncio
import contextlib
import copy
import http.client
import ipaddress
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import struct
from urllib.parse import quote, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

from privacy import LIMIT, close_writer, private_file, proxy_config
from privacy import upstream_connection as http_upstream_connection


def public_ipv4(value: str) -> str:
    address = ipaddress.IPv4Address(value)
    if not address.is_global or address.is_multicast:
        raise ValueError("Public IPv4 required")
    return str(address)


def core_config(profile: dict, peer: str, endpoint: str) -> dict:
    peer = public_ipv4(peer)
    outbounds = profile.get("outbounds", [])
    if len(outbounds) != 1:
        raise ValueError("Export only the selected outbound, not a full routing profile")
    outbound = copy.deepcopy(outbounds[0])
    if outbound.get("protocol") not in {"vless", "vmess", "trojan"}:
        raise ValueError("A native TLS/REALITY Xray outbound is required")
    stream = outbound.get("streamSettings", {})
    if stream.get("security") not in {"tls", "reality"}:
        raise ValueError("Transport encryption is required")
    if stream.get("network", "tcp") not in {"tcp", "raw", "ws", "grpc", "httpupgrade"}:
        raise ValueError("A transport with extra dialers requires selected-profile review")
    if outbound.get("proxySettings") or stream.get("sockopt") or outbound.get("sendThrough"):
        raise ValueError("Chained transports and custom socket routing require review")
    tls, reality = stream.get("tlsSettings", {}), stream.get("realitySettings", {})
    if tls.get("allowInsecure") or tls.get("disableSystemRoot"):
        raise ValueError("Keep transport certificate verification enabled")
    settings = outbound.get("settings", {})
    servers = settings.get("vnext") if outbound["protocol"] in {"vless", "vmess"} else settings.get("servers")
    if not isinstance(servers, list) or len(servers) != 1:
        raise ValueError("Exactly one fixed server is required")
    original = servers[0].get("address", "")
    if not isinstance(original, str) or not original or not isinstance(servers[0].get("port"), int) or not 1 <= servers[0]["port"] <= 65535:
        raise ValueError("Valid native transport address and port required")
    if stream["security"] == "tls" and not tls.get("serverName"):
        try:
            ipaddress.ip_address(original)
        except ValueError:
            tls["serverName"] = original
            stream["tlsSettings"] = tls
    if stream["security"] == "reality" and not reality.get("serverName"):
        raise ValueError("Preserve the original REALITY server name")
    servers[0]["address"] = peer
    outbound.update(tag="fixed-egress", streamSettings=stream)
    outbound.pop("mux", None)
    return {"log": {"loglevel": "none"}, "inbounds": [{"listen": endpoint,
        "protocol": "http", "settings": {"allowTransparent": False}}], "outbounds": [outbound]}


async def upstream_connection(proxy: str, authority: str, *, expected_uid: int | None = None):
    if not proxy.startswith("/"):
        # Public HTTP(S) transport is also used by isolated local regression fixtures.
        return await http_upstream_connection(proxy, authority)
    reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(proxy), 8)
    try:
        if expected_uid is not None:
            _, uid, _ = struct.unpack("3i", writer.get_extra_info("socket").getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != expected_uid:
                raise ValueError("Unexpected protected gateway owner")
        writer.write(f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n".encode("ascii"))
        await writer.drain()
        header = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 8)
        if len(header) > LIMIT or header.split(b"\r\n", 1)[0].split(b" ")[1:2] != [b"200"]:
            raise ConnectionError("Fixed transport refused CONNECT")
        return reader, writer
    except BaseException:
        await close_writer(writer)
        raise


def http_get(proxy: str, url: str, headers: dict | None = None) -> bytes:
    if not proxy.startswith("/"):
        proxy_config(proxy)
        with build_opener(ProxyHandler({"http": proxy, "https": proxy})).open(Request(url, headers=headers or {}), timeout=8) as response:
            if response.status != 200:
                raise ValueError("Witness refused request")
            return response.read(65536)
    target = urlsplit(url)
    if target.scheme != "https" or not target.hostname or target.port not in (None, 443):
        raise ValueError("Witness must use verified HTTPS")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as raw:
        raw.settimeout(8)
        raw.connect(proxy)
        authority = target.hostname + ":443"
        raw.sendall(f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n".encode("ascii"))
        response = http.client.HTTPResponse(raw)
        response.begin()
        if response.status != 200:
            raise ConnectionError("Fixed transport refused probe")
        response.close()
        with ssl.create_default_context().wrap_socket(raw, server_hostname=target.hostname) as tls:
            connection = http.client.HTTPConnection(target.hostname, 443, timeout=8)
            connection.sock = tls
            try:
                connection.request("GET", (target.path or "/") + ("?" + target.query if target.query else ""), headers=headers or {})
                response = connection.getresponse()
                if response.status != 200:
                    raise ValueError("Witness refused request")
                return response.read(65536)
            finally:
                connection.close()


def approved_ipv4s(values) -> frozenset[str]:
    if not isinstance(values, (list, tuple, set, frozenset)) or not values:
        raise ValueError("A nonempty explicitly approved IPv4 set is required")
    return frozenset(public_ipv4(value) for value in values)


def approved_country_map(value) -> dict[str, str]:
    if not isinstance(value, dict) or not value:
        raise ValueError("An explicitly reviewed address-country mapping is required")
    approved_ipv4s(list(value))
    if any(not isinstance(country, str) or len(country) != 2 or not country.isascii() or
           not country.isalpha() or not country.isupper() for country in value.values()):
        raise ValueError("Each approved address requires a two-letter uppercase country code")
    return dict(value)


def review_egress_countries(proxy: str, addresses: frozenset[str], *, lookup=http_get) -> dict[str, str]:
    reviewed = {}
    for address in approved_ipv4s(addresses):
        result = json.loads(lookup(proxy, "https://ipwho.is/" + address,
            {"Cache-Control": "no-cache, no-store", "Pragma": "no-cache"}))
        country = result.get("country_code")
        if (result.get("success") is not True or not isinstance(country, str) or
                len(country) != 2 or not country.isascii() or not country.isalpha() or not country.isupper() or
                public_ipv4(result.get("ip", "")) != address):
            raise ValueError("Every candidate requires an exact approved-country review")
        reviewed[address] = country
    return reviewed


def measure(proxy: str) -> frozenset[str]:
    nonce = secrets.token_hex(12)
    headers = {"Cache-Control": "no-cache, no-store", "Pragma": "no-cache"}
    values = dict(line.split("=", 1) for line in http_get(proxy,
        "https://1.1.1.1/cdn-cgi/trace?omp_probe=" + nonce, headers).decode("ascii").splitlines() if "=" in line)
    second = json.loads(http_get(proxy, "https://api.ipify.org?format=json&omp_probe=" + nonce, headers))["ip"]
    return approved_ipv4s([values["ip"], second])


def resolve_v4(proxy: str, host: str) -> str:
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        result = json.loads(http_get(proxy, "https://cloudflare-dns.com/dns-query?name=" + quote(host, safe="") + "&type=A", {"Accept": "application/dns-json"}))
        if result.get("Status") != 0:
            raise ValueError("Protected DNS failed")
        addresses = [public_ipv4(record["data"]) for record in result.get("Answer", []) if record.get("type") == 1]
        if not addresses:
            raise ValueError("A public IPv4 destination is required")
        return addresses[0]
    else:
        return public_ipv4(str(address))


class Core:
    def __init__(self, executable: str, profile: dict, peer: str, runtime: Path):
        self.executable, self.profile, self.peer = executable, profile, peer
        self.runtime = runtime / "transport"
        self.runtime.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.runtime.chmod(0o700)
        self.process: asyncio.subprocess.Process | None = None
        self.proxy = str(self.runtime / "upstream.sock")

    async def start(self):
        if self.process and self.process.returncode is None:
            return
        if self.process:
            await self.process.wait()
        Path(self.proxy).unlink(missing_ok=True)
        path = self.runtime / "core.json"
        private_file(path, json.dumps(core_config(self.profile, self.peer, self.proxy)))
        self.process = await asyncio.create_subprocess_exec(self.executable, "run", "-c", str(path),
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        deadline = asyncio.get_running_loop().time() + 3
        while asyncio.get_running_loop().time() < deadline:
            if self.process.returncode is not None:
                raise ValueError("Fixed transport exited during startup")
            try:
                _, ready = await asyncio.open_unix_connection(self.proxy)
            except (FileNotFoundError, ConnectionRefusedError):
                await asyncio.sleep(0.025)
            else:
                credentials = ready.get_extra_info("socket").getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
                pid, uid, _ = struct.unpack("3i", credentials)
                await close_writer(ready)
                if pid != self.process.pid or uid != os.getuid():
                    self.stop()
                    raise ValueError("Unexpected raw transport owner")
                return
        self.stop()
        raise ValueError("Fixed transport did not become ready")

    def stop(self):
        if self.process and self.process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                self.process.kill()

    async def close(self):
        self.stop()
        if self.process:
            await self.process.wait()
