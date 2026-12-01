import { randomBytes } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { createServer } from "node:http";
import { connect as connectH2 } from "node:http2";
import { connect as connectTcp, isIP } from "node:net";
import type { Duplex } from "node:stream";

export const GATE_HOSTS = new Set(["cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com", "daily-cloudcode-pa.sandbox.googleapis.com", "aicode.googleapis.com"]);
// Public route from confeden/Antigravity src/resolvers.rs; no private group exits or stale pinned IPs.
const RESOLVER = process.env.OMP_ANTIGRAVITY_RESOLVER || "https://dns.dns-ai.ru";
export interface RegionalRelay { proxy: string; close(): Promise<void> }

function skipName(packet: Buffer, start: number): number {
  let offset = start;
  for (let labels = 0; labels < 128; labels++) {
    if (offset >= packet.length) throw new Error("Truncated DNS name");
    const length = packet[offset++];
    if (length === 0) return offset;
    if ((length & 0xc0) === 0xc0) {
      if (offset >= packet.length) throw new Error("Truncated DNS pointer");
      return offset + 1;
    }
    if (length > 63 || offset + length > packet.length) throw new Error("Invalid DNS label");
    offset += length;
  }
  throw new Error("DNS name exceeded the label limit");
}

export function dnsAnswers(packet: Buffer, id: number): { addresses: string[]; ttl: number } {
  if (packet.length < 12 || packet.readUInt16BE(0) !== id || (packet[2] & 0x80) === 0 || (packet[3] & 15) !== 0 || (packet[2] & 2) !== 0) throw new Error("Invalid DNS response");
  let offset = 12;
  for (let n = 0; n < packet.readUInt16BE(4); n++) { offset = skipName(packet, offset) + 4; if (offset > packet.length) throw new Error("Truncated DNS question"); }
  const addresses: string[] = [];
  let ttl = 300;
  for (let n = 0; n < packet.readUInt16BE(6); n++) {
    offset = skipName(packet, offset);
    if (offset + 10 > packet.length) throw new Error("Truncated DNS answer");
    const type = packet.readUInt16BE(offset), klass = packet.readUInt16BE(offset + 2), life = packet.readUInt32BE(offset + 4), length = packet.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + length > packet.length) throw new Error("Truncated DNS RDATA");
    if (type === 1 && klass === 1 && length === 4) { addresses.push([...packet.subarray(offset, offset + 4)].join(".")); ttl = Math.min(ttl, life); }
    offset += length;
  }
  return { addresses: [...new Set(addresses)], ttl: Math.max(1, ttl) };
}

/** Uses the upstream RFC8484 GET form; origin can be a loopback protocol fixture. */
export async function query(host: string, signal?: AbortSignal, origin = RESOLVER) {
  const id = randomBytes(2).readUInt16BE();
  const labels = host.split(".").map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]));
  const header = Buffer.alloc(12); header.writeUInt16BE(id, 0); header.writeUInt16BE(0x0100, 2); header.writeUInt16BE(1, 4);
  const question = Buffer.concat([header, ...labels, Buffer.from([0, 0, 1, 0, 1])]);
  signal?.throwIfAborted();
  const url = new URL("/dns-query", origin);
  url.searchParams.set("dns", question.toString("base64url"));
  const session = connectH2(url.origin);
  const result = Promise.withResolvers<Buffer>();
  const chunks: Buffer[] = [];
  let bytes = 0;
  const timer = setTimeout(() => result.reject(new Error("Regional DNS query timed out")), 8_000);
  const abort = () => result.reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
  signal?.addEventListener("abort", abort, { once: true });
  session.on("error", result.reject);
  const request = session.request({ ":method": "GET", ":path": url.pathname + url.search, accept: "application/dns-message" });
  request.on("response", headers => { if (headers[":status"] !== 200) result.reject(new Error(`Regional DNS returned HTTP ${headers[":status"]}`)); });
  request.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 65_536) result.reject(new Error("Regional DNS response exceeded 64 KiB")); else chunks.push(chunk); });
  request.on("error", result.reject);
  request.on("end", () => result.resolve(Buffer.concat(chunks)));
  request.end();
  try { return dnsAnswers(await result.promise, id); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); request.close(); session.destroy(); }
}

function publicV4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const [a, b] = ip.split(".").map(Number);
  return a !== 0 && a !== 10 && a !== 127 && a < 224 && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168) && !(a === 100 && b >= 64 && b <= 127);
}

/** Byte tunnel: Google TLS/SNI stays end-to-end; no CA, hosts entry or global DNS edit. */
export async function startRegionalRelay(): Promise<RegionalRelay> {
  const sockets = new Set<Duplex>();
  const cache = new Map<string, { addresses: string[]; until: number }>();
  const shutdown = new AbortController();
  const server = createServer((_req, response) => { response.writeHead(405).end(); });
  server.headersTimeout = 5_000;
  server.on("connect", (request, client, head) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    client.on("error", () => {});
    void (async () => {
      const [host, port, extra] = (request.url ?? "").toLowerCase().split(":");
      if (extra !== undefined || port !== "443" || !GATE_HOSTS.has(host)) { client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
      let known = cache.get(host);
      if (!known || known.until <= Date.now()) {
        const [answer, reference] = await Promise.all([query(host, shutdown.signal), resolve4(host)]);
        const addresses = answer.addresses.filter(address => publicV4(address) && !reference.includes(address));
        if (addresses.length === 0) throw new Error("Public unblock resolver did not provide a substituted regional route");
        known = { addresses, until: Date.now() + answer.ttl * 1000 };
        cache.set(host, known);
      }
      for (const address of known.addresses) {
        if (client.destroyed || shutdown.signal.aborted) return;
        const upstream = connectTcp({ host: address, port: 443 });
        sockets.add(upstream);
        upstream.once("close", () => sockets.delete(upstream));
        const connected = await new Promise<boolean>(resolve => {
          const timer = setTimeout(() => { upstream.destroy(); resolve(false); }, 3_000);
          upstream.once("connect", () => { clearTimeout(timer); resolve(true); });
          upstream.once("error", () => { clearTimeout(timer); resolve(false); });
          upstream.once("close", () => { clearTimeout(timer); resolve(false); });
        });
        if (!connected) continue;
        if (client.destroyed || shutdown.signal.aborted) { upstream.destroy(); return; }
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream); upstream.pipe(client);
        client.once("close", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
        upstream.once("close", () => client.destroy());
        return;
      }
      cache.delete(host);
      throw new Error("No substituted Antigravity relay address accepted a TLS tunnel");
    })().catch(() => { if (!client.destroyed) client.end("HTTP/1.1 502 Regional Route Unavailable\r\n\r\n"); });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Regional relay did not bind a loopback port");
  return {
    proxy: `http://127.0.0.1:${address.port}`,
    async close() {
      shutdown.abort();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
