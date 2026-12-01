import type { Subprocess } from "bun";
import { generateKeyPairSync } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = join(homedir(), ".local/share/omp-network");
export const wireproxyExecutable = process.env.OMP_WIREPROXY_BIN || join(ROOT, "bin/wireproxy");
const STATE = join(homedir(), ".local/state/omp-network");
const API = "https://api.cloudflareclient.com/v0a2025/reg";
export interface Egress {
  proxy: string;
  ip: string;
  prefix: string;
  country: string;
  close(): Promise<void>;
}

/** Quota identity is an IPv4 /32 or IPv6 /64, never the tunnel's private address. */
export function quotaPrefix(ip: string): string {
  if (isIP(ip) === 4) return `${ip}/32`;
  if (isIP(ip) !== 6) throw new Error("Egress trace did not return a valid public IP");
  // Normalize embedded IPv4 before expanding IPv6, including NAT64 addresses.
  const embedded = ip.includes(".") ? ip.slice(ip.lastIndexOf(":") + 1).split(".").map(Number) : undefined;
  const text = embedded ? ip.slice(0, ip.lastIndexOf(":") + 1) + ((embedded[0] << 8) | embedded[1]).toString(16) + ":" + ((embedded[2] << 8) | embedded[3]).toString(16) : ip;
  const [left, right = ""] = text.toLowerCase().split("::");
  const head = left ? left.split(":") : [];
  const tail = right ? right.split(":") : [];
  const words = (text.includes("::") ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head).map(word => Number.parseInt(word, 16));
  if (words.slice(0, 5).every(word => word === 0) && words[5] === 65535) {
    return `${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}/32`;
  }
  return `${words.slice(0, 4).map(word => word.toString(16)).join(":")}::/64`;
}

export async function traceEgress(proxy: string, signal?: AbortSignal, requireWarp = true): Promise<Omit<Egress, "proxy" | "close">> {
  const response = await fetch("https://www.cloudflare.com/cdn-cgi/trace", { proxy, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`Egress verification failed: HTTP ${response.status}`);
  const values = Object.fromEntries((await response.text()).split("\n").map(line => line.split("=", 2)));
  if (requireWarp && values.warp !== "on" && values.warp !== "plus") throw new Error("Selected WARP tunnel is not carrying the probe; refusing direct fallback");
  return { ip: values.ip, prefix: quotaPrefix(values.ip), country: values.loc ?? "unknown" };
}

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.listen(0, "127.0.0.1", resolve); });
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve a local proxy port");
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return address.port;
}

/** Registration follows nkg/docker-warp-wireproxy's public WARP request contract. */
export async function openWarp(signal?: AbortSignal): Promise<Egress> {
  signal?.throwIfAborted();
  if (!(await Bun.file(wireproxyExecutable).exists())) {
    throw new Error("WARP rotation requires the checksum-verified user-local wireproxy dependency; installation has not completed");
  }
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const secret = Buffer.from(privateKey.export({ format: "der", type: "pkcs8" })).subarray(-32);
  secret[0] &= 248; secret[31] &= 127; secret[31] |= 64;
  const publicBytes = Buffer.from(publicKey.export({ format: "der", type: "spki" })).subarray(-32);
  const apiResponse = await fetch(API, {
    method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "okhttp/3.12.1" },
    body: JSON.stringify({ key: publicBytes.toString("base64"), tos: new Date().toISOString(), referrer: "" }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  });
  if (!apiResponse.ok) throw new Error(`Cloudflare WARP registration failed: HTTP ${apiResponse.status}`);
  const registration = await apiResponse.json() as { config?: { peers?: { public_key?: string }[]; interface?: { addresses?: { v4?: string; v6?: string } } } };
  const peer = registration.config?.peers?.[0]?.public_key;
  const v4 = registration.config?.interface?.addresses?.v4;
  const v6 = registration.config?.interface?.addresses?.v6;
  if (!peer || !/^[A-Za-z0-9+/]{43}=$/.test(peer) || !v4 || isIP(v4) !== 4 || !v6 || isIP(v6) !== 6) {
    throw new Error("WARP registration did not return a valid peer and dual-stack interface");
  }
  await mkdir(STATE, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(STATE, "warp-"));
  await chmod(directory, 0o700);
  let child: Subprocess<"ignore", "ignore", "ignore"> | undefined;
  let closed = false;
  const exit = () => { if (!closed) child?.kill(); };
  const close = async () => {
    if (closed) return;
    closed = true;
    process.removeListener("exit", exit);
    if (child) { child.kill(); await child.exited; }
    await rm(directory, { recursive: true, force: true });
  };
  try {
    const proxyPort = await freePort();
    const config = join(directory, "wireproxy.conf");
    await writeFile(config, `[Interface]\nPrivateKey = ${secret.toString("base64")}\nAddress = ${v6}/128\nDNS = 2606:4700:4700::1111\nMTU = 1280\n\n[Peer]\nPublicKey = ${peer}\nEndpoint = engage.cloudflareclient.com:2408\nPersistentKeepalive = 25\nAllowedIPs = ::/0\n\n[http]\nBindAddress = 127.0.0.1:${proxyPort}\n`, { mode: 0o600 });
    child = Bun.spawn([wireproxyExecutable, "-s", "-c", config], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    process.once("exit", exit);
    const proxy = `http://127.0.0.1:${proxyPort}`;
    // Retry only readiness probes, never registration or model output.
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      if (child.exitCode !== null) throw new Error(`wireproxy exited before becoming ready: ${child.exitCode}`);
      try { return { proxy, ...await traceEgress(proxy, signal), close }; }
      catch (error) { last = error; signal?.throwIfAborted(); }
      await Bun.sleep(500);
    }
    throw new Error(`WARP tunnel did not establish a verified public exit: ${last instanceof Error ? last.message : String(last)}`);
  } catch (error) {
    await close();
    throw error;
  } finally {
    secret.fill(0);
  }
}

export async function spentPrefixes(): Promise<Set<string>> {
  const today = new Date().toISOString().slice(0, 10);
  try {
    return new Set((await readFile(join(STATE, "spent.jsonl"), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.day === today).map(entry => entry.prefix));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}
export async function markSpent(prefix: string): Promise<void> {
  await mkdir(STATE, { recursive: true, mode: 0o700 });
  await appendFile(join(STATE, "spent.jsonl"), JSON.stringify({ day: new Date().toISOString().slice(0, 10), prefix }) + "\n", { mode: 0o600 });
}
