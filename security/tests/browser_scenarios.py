"""Actual browser/PAC behavior; never uses personal profiles or public routing."""
from __future__ import annotations

import argparse
import asyncio
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import browser_policy
from gate import Gate
from privacy import close_writer, tunnel

HTML = b'''<!doctype html><html lang="en"><meta charset="utf-8"><title>Protected browser route proof</title>
<h1>Managed-browser protected route</h1><p id="result" role="status">Checking admission and transport cutoff...</p>
<img src="/hold" alt=""><script>
(async function () {
  var results = {}, stage = 'blocked';
  var strictPolicy = false;
  async function action(name) {
    var response = await fetch('/'+name, {cache:'no-store'});
    if (!response.ok) throw new Error('fixture action failed');
  }
  async function protectedFetch(host) {
    var abort = new AbortController(), timer = setTimeout(function(){abort.abort();}, 2500);
    try { return await (await fetch('https://'+host+'/proof?n='+Math.random(), {cache:'no-store',signal:abort.signal})).text(); }
    finally { clearTimeout(timer); }
  }
  async function denied(host) {
    try { await protectedFetch(host || 'claude.ai'); return false; } catch (_) { return true; }
  }
  try {
    if (strictPolicy) {
      results.webRtcDisabled = !window.RTCPeerConnection && !window.webkitRTCPeerConnection && !window.mozRTCPeerConnection;
      results.geolocationDisabled = !navigator.geolocation;
    }
    results.blockedDenied = await denied();
    results.unrelatedProxyWorks = (await (await fetch('http://unrelated.example.org/proof')).text()) === 'local proxy proof';
    await action('arm');
    results.armedAccess = true;
    for (var host of ['claude.ai','sub.claude.com','API.ANTHROPIC.COM']) {
      stage = host;
      if (await protectedFetch(host) !== 'protected TLS proof') results.armedAccess = false;
    }
    results.trailingDotDenied = await denied('API.ANTHROPIC.COM.');
    try {
      var insecure = await fetch('http://claude.ai/insecure', {signal:AbortSignal.timeout(2500)});
      results.insecureDenied = !insecure.ok;
    } catch (_) { results.insecureDenied = true; }
    stage = 'websocket';
    var socket = new WebSocket('wss://api.anthropic.com/socket');
    await new Promise(function(resolve,reject){
      var timer=setTimeout(function(){reject(new Error('WebSocket did not open'));},3000);
      socket.onopen=function(){clearTimeout(timer);resolve();};socket.onerror=reject;
    });
    var closed = new Promise(function(resolve,reject){
      var timer=setTimeout(function(){reject(new Error('trip retained WebSocket'));},3000);
      socket.onclose=function(){clearTimeout(timer);resolve();};
    });
    await action('trip'); await closed; results.liveTunnelCut = true;
    results.trippedDenied = await denied();
    await action('arm');
    results.explicitRecovery = await protectedFetch('claude.ai') === 'protected TLS proof';
    await action('loss');
    results.transportLossDenied = await denied();
    await action('arm');
    results.lossRecovery = await protectedFetch('claude.ai') === 'protected TLS proof';
    await action('stop');
    results.listenerLossDenied = await denied();
  } catch (error) { results.failure = stage+': '+String(error); }
  document.getElementById('result').textContent=Object.values(results).every(function(value){return value === true;})
    ? 'PASS: protected TLS access, live cutoff, explicit recovery; no direct fallback.'
    : 'FAIL: '+JSON.stringify(results);
  await fetch('/result',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(results)});
})();
</script></html>'''
PIXEL = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT1kAAAAASUVORK5CYII=")


def executable(kind):
    if kind != "zen":
        path = shutil.which("firefox" if kind == "firefox" else "google-chrome")
        if not path:
            raise FileNotFoundError("Requested actual browser is not installed")
        return Path(path).resolve()
    for process in Path("/proc").iterdir():
        if process.name.isdecimal():
            try:
                path = Path(os.readlink(process / "exe"))
                if path.name in {"zen", "zen-bin"}:
                    return path
            except OSError:
                continue
    raise ValueError("No actual running Zen installation found; do not substitute another browser")


def inside(kind, binary, directory):
    original = os.environ.get("OMP_PRIVACY_TEST_HOST_NETNS")
    assert original and os.readlink("/proc/self/ns/net") != original
    assert [name for _, name in socket.if_nameindex()] == ["lo"]
    seen, result, protected_targets, page_steps = [], {}, [], []
    completed = threading.Event()
    loop = asyncio.new_event_loop()
    threading.Thread(target=loop.run_forever, daemon=True).start()
    transport_available = True
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(directory / "certificate.pem", directory / "key.pem")

    def witness(_proxy):
        if not transport_available:
            raise OSError("Synthetic transport loss")
        return frozenset({"8.8.8.8"})

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, format, *args):
            pass
        def respond(self, data, content_type="text/plain"):
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        def do_GET(self):
            page_steps.append(self.path.split("?", 1)[0])
            nonlocal transport_available
            if self.headers.get("Upgrade", "").lower() == "websocket":
                accept = base64.b64encode(hashlib.sha1((self.headers["Sec-WebSocket-Key"] +
                    "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
                self.send_response(101)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", accept)
                self.end_headers()
                self.connection.settimeout(15)
                self.rfile.read(1)
            elif self.path.startswith("http"):
                seen.append(urlsplit(self.path).hostname)
                self.respond(b"local proxy proof")
            elif self.path.startswith("/proof"):
                self.respond(b"protected TLS proof")
            elif self.path == "/hold":
                completed.wait(35)
                self.respond(PIXEL, "image/png")
            elif self.path in ("/arm", "/trip", "/loss", "/stop"):
                async def action():
                    nonlocal transport_available
                    if self.path == "/arm":
                        transport_available = True
                        await controller.arm()
                    elif self.path == "/loss":
                        transport_available = False
                        async with asyncio.timeout(3):
                            while controller.phase == "ARMED":
                                await asyncio.sleep(0.01)
                    else:
                        controller.trip("manual-cutoff")
                        if self.path == "/stop":
                            browser.close()
                            await browser.wait_closed()
                asyncio.run_coroutine_threadsafe(action(), loop).result(10)
                self.respond(b"done")
            else:
                page = HTML.replace(b"var strictPolicy = false;", b"var strictPolicy = true;") if os.environ.get("OMP_PRIVACY_TEST_STRICT_POLICY") == "1" else HTML
                self.respond(page, "text/html; charset=utf-8")
        def do_CONNECT(self):
            seen.append(self.path.rsplit(":", 1)[0].lower().rstrip("."))
            self.send_error(502)
        def do_POST(self):
            result.update(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            completed.set()
            self.respond(b"recorded")

    async def transport(reader, writer):
        remote = None
        try:
            header = await reader.readuntil(b"\r\n\r\n")
            assert header.split(b"\r\n", 1)[0] == b"CONNECT 8.8.4.4:443 HTTP/1.1"
            protected_targets.append("approved-numeric-transport")
            upstream, remote = await asyncio.open_connection("127.0.0.1", secure.server_port)
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()
            await tunnel(reader, writer, upstream, remote)
        finally:
            if remote is not None:
                await close_writer(remote)
            await close_writer(writer)

    async def start():
        upstream = await asyncio.start_server(transport, "127.0.0.1", 0)
        controller = Gate(frozenset({"8.8.8.8"}), directory / "state.json",
            f"http://127.0.0.1:{upstream.sockets[0].getsockname()[1]}",
            witness=witness, resolver=lambda _proxy, _host: "8.8.4.4")
        browser = await asyncio.start_server(controller.browser_connect, "127.0.0.1", browser_policy.BLOCK_PORT)
        return controller, browser, upstream, asyncio.create_task(controller.monitor())

    with ThreadingHTTPServer(("127.0.0.1", 18080), Handler) as origin, ThreadingHTTPServer(("127.0.0.1", 18089), Handler) as proxy, ThreadingHTTPServer(("127.0.0.1", 0), Handler) as secure:
        secure.socket = tls.wrap_socket(secure.socket, server_side=True)
        for server in (origin, proxy, secure):
            threading.Thread(target=server.serve_forever, daemon=True).start()
        controller, browser, upstream, monitor = asyncio.run_coroutine_threadsafe(start(), loop).result(5)
        profile = directory / "profile"
        profile.mkdir()
        screenshot = directory / (kind + ".png")
        url = "http://127.0.0.1:18080/"
        if kind == "chrome":
            public = subprocess.check_output(["openssl", "x509", "-in", str(directory / "certificate.pem"), "-pubkey", "-noout"])
            der = subprocess.run(["openssl", "pkey", "-pubin", "-outform", "DER"], input=public, capture_output=True, check=True).stdout
            pin = base64.b64encode(hashlib.sha256(der).digest()).decode()
            args = [str(binary), "--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
                "--disable-background-networking", "--no-first-run", "--no-default-browser-check",
                "--ignore-certificate-errors-spki-list="+pin, "--user-data-dir="+str(profile),
                "--screenshot="+str(screenshot), "--window-size=1000,700", url]
        else:
            (profile / "user.js").write_text('user_pref("browser.shell.checkDefaultBrowser", false);\nuser_pref("browser.startup.homepage_override.mstone", "ignore");\n')
            args = [str(binary), "--headless", "--no-remote", "--profile", str(profile), "--screenshot", str(screenshot), "--window-size=1000,700", url]
        env = {key: value for key, value in os.environ.items() if key not in {"DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"} and not key.upper().endswith("_PROXY")}
        for key, name in (("XDG_CACHE_HOME", "cache"), ("XDG_CONFIG_HOME", "config"), ("HOME", "home")):
            target = directory / name
            target.mkdir()
            env[key] = str(target)
        child = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            if not completed.wait(40):
                child.terminate()
                _, errors = child.communicate(timeout=5)
                raise AssertionError("Browser did not complete the real page; observed: " + json.dumps({
                    "steps": page_steps, "ordinary": seen, "protectedTunnels": len(protected_targets),
                    "state": controller.phase}) + "; stderr: " + errors.decode("utf-8", "replace")[-2000:])
            _, errors = child.communicate(timeout=10)
            for name in ("blockedDenied", "unrelatedProxyWorks", "armedAccess", "trailingDotDenied", "insecureDenied",
                         "liveTunnelCut", "trippedDenied", "explicitRecovery", "transportLossDenied",
                         "lossRecovery", "listenerLossDenied"):
                assert result.get(name) is True, "Browser behavioral failure: " + json.dumps({
                    "result": result, "steps": page_steps, "ordinary": seen, "tunnels": len(protected_targets),
                    "stderr": errors.decode("utf-8", "replace")[-1200:]})
            if os.environ.get("OMP_PRIVACY_TEST_STRICT_POLICY") == "1":
                for name in ("webRtcDisabled", "geolocationDisabled"):
                    assert result.get(name) is True, "Strict native browser API policy missing: " + json.dumps(result)
            assert controller.phase == "TRIPPED"
            assert len(protected_targets) >= 6
            assert "unrelated.example.org" in seen
            assert not any(host == domain or host.endswith("." + domain) for host in seen for domain in browser_policy.DOMAINS), "Protected request reached ordinary proxy"
            assert screenshot.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
            print("[[ATTACHMENT|" + str(screenshot) + "]]")
            print(json.dumps({"browser": kind, "actualPolicyChecks": result, "protectedRequestsAtOrdinaryProxy": 0}))
        finally:
            if child.poll() is None:
                child.kill()
                child.communicate()
            async def close():
                controller.trip("fixture-finished")
                monitor.cancel()
                await asyncio.gather(monitor, return_exceptions=True)
                browser.close()
                upstream.close()
                await browser.wait_closed()
                await upstream.wait_closed()
            asyncio.run_coroutine_threadsafe(close(), loop).result(5)
            loop.call_soon_threadsafe(loop.stop)
            for server in (origin, proxy, secure):
                server.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("browser", choices=("firefox", "zen", "chrome"))
    parser.add_argument("--inside", action="store_true")
    parser.add_argument("--directory", type=Path)
    parser.add_argument("--binary", type=Path)
    args = parser.parse_args()
    if args.inside:
        inside(args.browser, args.binary, args.directory)
        return
    binary = executable(args.browser)
    cache = Path.home() / ".cache/omp-claude-privacy-browser-proof"
    cache.mkdir(parents=True, exist_ok=True, mode=0o700)
    directory = Path(tempfile.mkdtemp(prefix=args.browser + "-", dir=cache))
    def openssl(*arguments):
        subprocess.run(["openssl", *arguments], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        "-subj", "/CN=Disposable browser fixture CA", "-addext", "basicConstraints=critical,CA:TRUE",
        "-keyout", str(directory / "ca-key.pem"), "-out", str(directory / "ca.pem"))
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=claude.ai",
        "-keyout", str(directory / "key.pem"), "-out", str(directory / "request.pem"))
    (directory / "extensions").write_text(
        "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:claude.ai,DNS:sub.claude.com,DNS:api.anthropic.com,DNS:api.anthropic.com.\n")
    openssl("x509", "-req", "-in", str(directory / "request.pem"), "-CA", str(directory / "ca.pem"),
        "-CAkey", str(directory / "ca-key.pem"), "-CAcreateserial", "-days", "1",
        "-extfile", str(directory / "extensions"), "-out", str(directory / "certificate.pem"))
    distribution = directory / "distribution"
    distribution.mkdir()
    firefox, chrome = browser_policy.policies("http://127.0.0.1:18089")
    firefox_value = json.loads(firefox)
    firefox_value["policies"]["Certificates"] = {"Install": [str(directory / "ca.pem")]}
    firefox = json.dumps(firefox_value)
    (distribution / "policies.json").write_text(firefox)
    global_firefox = directory / "firefox-root/policies"
    global_firefox.mkdir(parents=True)
    (global_firefox / "policies.json").write_text(firefox)
    mock_chrome = directory / "chrome-root/policies/managed"
    mock_chrome.mkdir(parents=True)
    (mock_chrome / "omp-claude-privacy.json").write_text(chrome)
    mounts = ["--ro-bind", str(mock_chrome.parent.parent), "/etc/opt/chrome"] if args.browser == "chrome" else ["--ro-bind", str(distribution), str(binary.parent / "distribution")]
    if args.browser != "chrome" and Path("/etc/firefox").exists():
        mounts += ["--ro-bind", str(global_firefox.parent), "/etc/firefox"]
    # Replace policy roots only inside a disposable mount namespace.
    command = ["bwrap", "--die-with-parent", "--unshare-user", "--unshare-net", "--uid", str(os.getuid()), "--gid", str(os.getgid()),
        "--ro-bind", "/", "/", "--bind", str(directory), str(directory), "--tmpfs", "/sys", "--tmpfs", "/tmp", "--tmpfs", "/run", "--proc", "/proc", "--dev", "/dev", *mounts,
        sys.executable, "-B", str(Path(__file__).resolve()), args.browser, "--inside", "--directory", str(directory), "--binary", str(binary)]
    env = dict(os.environ, OMP_PRIVACY_TEST_HOST_NETNS=os.readlink("/proc/self/ns/net"))
    result = subprocess.run(command, env=env, timeout=60)
    if result.returncode:
        raise SystemExit(result.returncode)


if __name__ == "__main__":
    main()
