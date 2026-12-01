"""Split ordinary configured-proxy traffic from the protected Claude gateway."""
from __future__ import annotations

import asyncio
import base64
import contextlib
import hmac
import pwd
import ssl
from urllib.parse import unquote, urlsplit

import browser_policy
import privacy
from native_transport import upstream_connection

# Native Antigravity inference/discovery and its existing OAuth transport only.
ANTIGRAVITY_HOSTS = frozenset({
    "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com",
    "daily-cloudcode-pa.sandbox.googleapis.com", "aicode.googleapis.com",
    "accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com",
    "openidconnect.googleapis.com",
})


def claude_host(host: str) -> bool:
    host = host.lower().rstrip(".")
    return any(host == domain or host.endswith("." + domain) for domain in browser_policy.DOMAINS)




class SessionRelay:
    def __init__(self, ordinary_proxy: str, native_token: str,
                 protected_proxy: str = "/run/omp-claude-privacy/gateway.sock", *,
                 allowed_hosts: frozenset[str] | None = None):
        self.ordinary_proxy = ordinary_proxy
        self.protected_proxy = protected_proxy
        self.allowed_hosts = allowed_hosts
        self.authorization = "Basic " + base64.b64encode((native_token + ":native").encode()).decode()
        self.protected_authorization = "Basic " + base64.b64encode((native_token + ":protected").encode()).decode()

    async def serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        remote = None
        established = False
        try:
            async with asyncio.timeout(30):
                header = await reader.readuntil(b"\r\n\r\n")
                if len(header) > privacy.LIMIT:
                    raise ValueError("Oversize proxy request")
                lines = header[:-4].decode("iso-8859-1").split("\r\n")
                method, target, version = lines[0].split(" ")
                if version not in ("HTTP/1.0", "HTTP/1.1"):
                    raise ValueError("Unsupported HTTP version")
                connect = method == "CONNECT"
                if connect:
                    host, port = privacy.destination(target)
                else:
                    url = urlsplit(target)
                    if url.scheme != "http" or url.username or url.password or url.fragment or not url.hostname:
                        raise ValueError("Absolute HTTP URL required")
                    host = url.hostname.lower()
                    port = 80 if url.port is None else url.port
                    privacy.destination(("[" + host + "]" if ":" in host else host) + ":" + str(port))
                if self.allowed_hosts is not None and (
                        not connect or port != 443 or host.lower().rstrip(".") not in self.allowed_hosts):
                    raise PermissionError("Scoped provider proxy accepts only its HTTPS hosts")
                supplied = [line.partition(":")[2].strip() for line in lines[1:]
                            if line.partition(":")[0].lower() == "proxy-authorization"]
                if self.allowed_hosts is not None and supplied:
                    raise PermissionError("Scoped provider proxy rejects client routing capabilities")
                if len(supplied) > 1:
                    raise ValueError("Ambiguous proxy authorization")
                native = bool(supplied and hmac.compare_digest(supplied[0], self.authorization))
                forced = bool(supplied and hmac.compare_digest(supplied[0], self.protected_authorization))
                if supplied and not (native or forced):
                    raise PermissionError("Native routing capability refused")
                authority = ("[" + host + "]" if ":" in host else host) + ":" + str(port)
                protected = forced or (claude_host(host) and not native)
                if protected and (not connect or port != 443):
                    raise PermissionError("Protected traffic requires HTTPS")
                if connect:
                    proxy = self.protected_proxy if protected else self.ordinary_proxy
                    expected_uid = pwd.getpwnam("omp-claude-privacy").pw_uid if proxy.startswith("/") else None
                    upstream, remote = await upstream_connection(proxy, authority, expected_uid=expected_uid)
                    writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    await writer.drain()
                else:
                    proxy_url, proxy_port = privacy.proxy_config(self.ordinary_proxy)
                    upstream, remote = await asyncio.open_connection(proxy_url.hostname, proxy_port,
                        ssl=ssl.create_default_context() if proxy_url.scheme == "https" else None)
                    # Session capability is hop-local; configured proxy auth replaces it.
                    clean = [line for line in lines[1:] if line.partition(":")[0].lower()
                             not in ("proxy-authorization", "proxy-connection", "connection")]
                    if proxy_url.username is not None:
                        credentials = f"{unquote(proxy_url.username)}:{unquote(proxy_url.password or '')}".encode()
                        clean.append("Proxy-Authorization: Basic " + base64.b64encode(credentials).decode())
                    remote.write((f"{method} {target} {version}\r\n" + "\r\n".join(clean)
                                  + "\r\nConnection: close\r\n\r\n").encode("iso-8859-1"))
                    await remote.drain()
                established = True
            await privacy.tunnel(reader, writer, upstream, remote)
        except asyncio.CancelledError:
            raise
        except Exception:
            if not established and not writer.is_closing():
                with contextlib.suppress(OSError):
                    writer.write(b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                    await writer.drain()
        finally:
            if remote is not None:
                await privacy.close_writer(remote)
            await privacy.close_writer(writer)
