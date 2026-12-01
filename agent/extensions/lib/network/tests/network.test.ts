import { describe, expect, it } from "bun:test";
import { createServer as createH2Server, type ServerHttp2Stream } from "node:http2";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { RotatingFetch, isFreeLimit } from "../rotating-fetch.ts";
import { quotaPrefix, type Egress } from "../warp-egress.ts";
import { RegionalFetch, adaptEligibility } from "../regional-fetch.ts";
import { dnsAnswers, query as queryRegionalDns } from "../regional-relay.ts";

function route(ip: string, label: string, closed: string[]): Egress {
  return { ip, prefix: quotaPrefix(ip), country: "DE", proxy: `http://${label}:8000`, async close() { closed.push(label); } };
}
function pool(initial: Egress, fresh: (signal: AbortSignal) => Promise<Egress>) {
  const spent = new Set<string>();
  return new RotatingFetch({ initial: async () => initial, fresh, spent: async () => spent, async markSpent(prefix) { spent.add(prefix); } });
}
const wall = () => new Response('{"name":"FreeUsageLimitError","message":"free limit reached"}', { status: 429 });
const options = { method: "POST", body: '{"messages":[{"role":"user","content":"keep chat"}]}', headers: { Authorization: "Bearer public" } };
const endpoint = "https://opencode.ai/inference/openai/v1/chat/completions";

it("keys quota by public IPv6 /64 and normalizes only actual IPv4-mapped addresses", () => {
  expect(quotaPrefix("2606:4700:0100:0001::1")).toBe(quotaPrefix("2606:4700:100:1:abcd::2"));
  expect(quotaPrefix("2606:4700:100:2::1")).not.toBe(quotaPrefix("2606:4700:100:1::1"));
  expect(quotaPrefix("192.0.2.4")).toBe("192.0.2.4/32");
  expect(quotaPrefix("::ffff:192.0.2.4")).toBe("192.0.2.4/32");
  expect(quotaPrefix("::ffff:c000:204")).toBe("192.0.2.4/32");
  expect(quotaPrefix("64:ff9b::192.0.2.4")).toBe("64:ff9b:0:0::/64");
  expect(() => quotaPrefix("not-an-ip")).toThrow("valid public IP");
});

describe("OMP rotating inference transport", () => {
  it("replays the same chat only after an actual free-limit response and a distinct quota block", async () => {
    const closed: string[] = [], sent: { proxy: unknown; body: unknown; authorization: string | null }[] = [];
    const manager = pool(route("2606:4700:100:1::1", "old", closed), async () => route("2606:4700:100:2::1", "fresh", closed));
    const transport: FetchImpl = async (_url, init) => {
      sent.push({ proxy: (init as RequestInit & { proxy: string }).proxy, body: init?.body, authorization: new Headers(init?.headers).get("Authorization") });
      return sent.length === 1 ? wall() : new Response("data: streamed-answer\n\n", { headers: { "Content-Type": "text/event-stream" } });
    };
    try {
      expect(await (await manager.wrap(transport)(endpoint, options)).text()).toBe("data: streamed-answer\n\n");
      expect(sent.map(item => item.proxy)).toEqual(["http://old:8000", "http://fresh:8000"]);
      expect(sent.map(item => item.body)).toEqual([options.body, options.body]);
      expect(sent.map(item => item.authorization)).toEqual(["Bearer public", "Bearer public"]);
      expect(manager.status().generation).toBe(1);
    } finally { await manager.close(); }
  });

  it("retains a retired tunnel until its already-streaming response finishes", async () => {
    const closed: string[] = [];
    const manager = pool(route("2606:4700:100:1::1", "old", closed), async () => route("2606:4700:100:2::1", "fresh", closed));
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; } });
    const response = await manager.wrap(async () => new Response(stream))(endpoint, options);
    try {
      await manager.rotate();
      expect(closed).not.toContain("old");
      writer.enqueue(new TextEncoder().encode("unbroken continuation")); writer.close();
      expect(await response.text()).toBe("unbroken continuation");
      expect(closed).toContain("old");
    } finally { await manager.close(); }
  });

  it("coalesces concurrent quota failures into one measured hop", async () => {
    const closed: string[] = [], started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let registrations = 0, oldRequests = 0;
    const bothOld = Promise.withResolvers<void>();
    const manager = pool(route("2606:4700:100:1::1", "old", closed), async () => {
      registrations++; started.resolve(); await release.promise;
      return route("2606:4700:100:2::1", "fresh", closed);
    });
    const transport: FetchImpl = async (_url, init) => {
      if ((init as RequestInit & { proxy: string }).proxy.includes("old")) { if (++oldRequests === 2) bothOld.resolve(); return wall(); }
      return new Response("continued");
    };
    const request = manager.wrap(transport);
    try {
      const a = request(endpoint, options), b = request(endpoint, options);
      await bothOld.promise; await started.promise; release.resolve();
      expect(await (await a).text()).toBe("continued");
      expect(await (await b).text()).toBe("continued");
      expect(registrations).toBe(1);
    } finally { release.resolve(); await manager.close(); }
  });

  it("rejects three same-prefix exits instead of claiming address rotation", async () => {
    const closed: string[] = [];
    const manager = pool(route("2606:4700:100:1::1", "old", closed), async () => route("2606:4700:100:1::abcd", "duplicate", closed));
    try {
      await expect(manager.rotate()).rejects.toThrow("new unspent public");
      expect(manager.status().generation).toBe(0);
      expect(closed.filter(label => label === "duplicate")).toHaveLength(3);
      expect(closed).not.toContain("old");
    } finally { await manager.close(); }
  });

  it("does not rotate paid/auth limits or unrelated provider requests", async () => {
    const closed: string[] = []; let registrations = 0;
    const manager = pool(route("192.0.2.1", "old", closed), async () => { registrations++; return route("192.0.2.2", "fresh", closed); });
    const request = manager.wrap(async (_url, init) => new Response(JSON.stringify({ proxy: (init as RequestInit & { proxy?: string })?.proxy }), { status: 429 }));
    try {
      const google = await request("https://oauth2.googleapis.com/token", options);
      expect(await google.json()).toEqual({});
      expect((await request(endpoint, options)).status).toBe(429);
      expect(registrations).toBe(0);
      expect(isFreeLimit(403, "free limit reached")).toBe(false);
      expect(isFreeLimit(429, "account verification required")).toBe(false);
    } finally { await manager.close(); }
  });

  it("never retries a cut stream after output has started", async () => {
    const closed: string[] = []; let registrations = 0;
    const manager = pool(route("192.0.2.1", "old", closed), async () => { registrations++; return route("192.0.2.2", "fresh", closed); });
    let pull = 0;
    try {
      const response = await manager.wrap(async () => new Response(new ReadableStream({ pull(controller) {
        if (pull++ === 0) controller.enqueue(new TextEncoder().encode("partial output")); else controller.error(new Error("connection cut"));
      } })))(endpoint, options);
      await expect(response.text()).rejects.toThrow("connection cut");
      expect(registrations).toBe(0);
      expect(manager.status().activeStreams).toBe(0);
    } finally { await manager.close(); }
  });

  it("caller cancellation does not abort another caller's shared rotation", async () => {
    const closed: string[] = [], started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const manager = pool(route("192.0.2.1", "old", closed), async signal => { started.resolve(); await release.promise; signal.throwIfAborted(); return route("192.0.2.2", "fresh", closed); });
    const cancellation = new AbortController();
    const a = manager.rotate(cancellation.signal);
    const rejection = a.then(() => undefined, error => error);
    try {
      await started.promise;
      const b = manager.rotate(); cancellation.abort();
      const error = await rejection;
      expect(error).toBeInstanceOf(DOMException);
      expect(error.name).toBe("AbortError");
      release.resolve();
      expect((await b).prefix).toBe("192.0.2.2/32");
    } finally { release.resolve(); await manager.close(); }
  });
});

describe("Antigravity regional compatibility", () => {
  it("preserves real paid tier and verification failures while omitting only regional client gates", () => {
    const paidTier = { id: "g1-pro-tier" };
    const original = { paidTier, cloudaicompanionProject: "actual-project", ineligibleTiers: [{ tierId: "free-tier", reasonMessage: "User location is not supported" }, { tierId: "free-tier", reasonMessage: "Account verification required", validationUrl: "https://accounts.google.com/verify" }] };
    const adapted = adaptEligibility(original) as typeof original & { currentTier: object };
    expect(adapted.currentTier).toEqual(paidTier);
    expect(adapted.cloudaicompanionProject).toBe("actual-project");
    expect(adapted.ineligibleTiers).toEqual([original.ineligibleTiers[1]]);
    expect(original.ineligibleTiers).toHaveLength(2);
  });

  it("routes OAuth without sending another provider through Google's proxy", async () => {
    const requests: { url: string; proxy: unknown; authorization: string | null }[] = [];
    const regional = new RegionalFetch("http://127.0.0.1:10809", async (input, init) => {
      requests.push({ url: String(input), proxy: (init as RequestInit & { proxy?: string })?.proxy, authorization: new Headers(init?.headers).get("Authorization") });
      return new Response("ok");
    });
    try {
      await regional.transport("https://oauth2.googleapis.com/token", { headers: { Authorization: "private-test-token" } });
      await regional.transport("https://api.anthropic.com/v1/messages", { headers: { Authorization: "unrelated-test-key" } });
      await regional.transport("http://127.0.0.1:51121/oauth-callback");
      expect(requests.map(request => request.proxy)).toEqual(["http://127.0.0.1:10809", undefined, undefined]);
      expect(requests.map(request => request.authorization)).toEqual(["private-test-token", "unrelated-test-key", null]);
    } finally { await regional.close(); }
  });

  it("routes built-in Antigravity OAuth by client identity without routing unrelated Google grants", async () => {
    const requests: { proxy: unknown; authorization: string | null }[] = [];
    const clientId = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
    const regional = new RegionalFetch("http://127.0.0.1:10809", async (input, init) => {
      const authorization = new Headers(init?.headers).get("Authorization");
      requests.push({ proxy: (init as RequestInit & { proxy?: string })?.proxy, authorization });
      if (String(input) === "https://oauth2.googleapis.com/token") {
        const body = new URLSearchParams(String(init?.body));
        return Response.json({ access_token: body.get("client_id") === clientId ? "native-antigravity-test-token" : "other-google-test-token", expires_in: 3600 });
      }
      return Response.json({ email: authorization === "Bearer native-antigravity-test-token" ? "subscribed@example.invalid" : "other@example.invalid" });
    });
    try {
      const grant = await regional.nativeTransport("https://oauth2.googleapis.com/token", {
        method: "POST", body: new URLSearchParams({ client_id: clientId, grant_type: "authorization_code", code: "local-unit-code" }).toString(),
      });
      const token = (await grant.json()).access_token;
      const profile = await regional.nativeTransport("https://www.googleapis.com/oauth2/v1/userinfo?alt=json", { headers: { Authorization: `Bearer ${token}` } });
      expect((await profile.json()).email).toBe("subscribed@example.invalid");
      const otherGrant = await regional.nativeTransport("https://oauth2.googleapis.com/token", {
        method: "POST", body: new URLSearchParams({ client_id: "another-google-client", grant_type: "authorization_code", code: "different-local-unit-code" }).toString(),
      });
      const otherToken = (await otherGrant.json()).access_token;
      const otherProfile = await regional.nativeTransport("https://www.googleapis.com/oauth2/v1/userinfo?alt=json", { headers: { Authorization: `Bearer ${otherToken}` } });
      expect((await otherProfile.json()).email).toBe("other@example.invalid");
      await regional.nativeTransport("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels", { headers: { "User-Agent": "antigravity/hub/unit-test" } });
      await regional.nativeTransport("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels", { headers: { "User-Agent": "GeminiCLI/unit-test" } });
      expect(requests.map(request => request.proxy)).toEqual(["http://127.0.0.1:10809", "http://127.0.0.1:10809", undefined, undefined, "http://127.0.0.1:10809", undefined]);
      expect(requests[1].authorization).toBe("Bearer native-antigravity-test-token");
      expect(requests[3].authorization).toBe("Bearer other-google-test-token");
    } finally { await regional.close(); }
  });

  it("uses a separate TLS byte relay only for a regional HTTP refusal", async () => {
    const proxies: unknown[] = [];
    const regional = new RegionalFetch("http://127.0.0.1:10809", async (_input, init) => {
      proxies.push((init as RequestInit & { proxy?: string })?.proxy);
      return proxies.length === 1 ? new Response("User location is not supported for the API use", { status: 400 }) : new Response('{"currentTier":{"id":"paid"},"cloudaicompanionProject":"actual"}');
    });
    try {
      expect((await regional.transport("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", options)).status).toBe(200);
      expect(proxies[1]).not.toBe(proxies[0]);
      expect(String(proxies[1])).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(regional.status().route).toBe("public-dns-sni-relay");
    } finally { await regional.close(); }
  });

  it("does not retry or suppress a non-regional Google verification refusal", async () => {
    let attempts = 0;
    const regional = new RegionalFetch("http://127.0.0.1:10809", async () => { attempts++; return new Response("Account verification required", { status: 403 }); });
    try {
      const response = await regional.transport("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", options);
      expect(response.status).toBe(403); expect(await response.text()).toBe("Account verification required"); expect(attempts).toBe(1);
    } finally { await regional.close(); }
  });

  it("decodes an address from the upstream HTTP2 GET DNS wire contract", async () => {
    const server = createH2Server();
    const hostname = "daily-cloudcode-pa.googleapis.com";
    const name = Buffer.concat(hostname.split(".").flatMap(label => [Buffer.from([label.length]), Buffer.from(label)]).concat([Buffer.from([0, 0, 1, 0, 1])]));
    server.on("stream", (stream: ServerHttp2Stream, headers) => {
      stream.on("error", () => {});
      const encoded = new URL(String(headers[":path"]), "http://localhost").searchParams.get("dns");
      if (headers[":method"] !== "GET" || !encoded) { stream.respond({ ":status": 405 }); stream.end(); return; }
      const question = Buffer.from(encoded, "base64url");
      if (question.length < 12 || question.readUInt16BE(4) !== 1 || !question.subarray(12).equals(name)) {
        stream.respond({ ":status": 400 }); stream.end(); return;
      }
      const response = Buffer.from(question);
      response.writeUInt16BE(0x8180, 2);
      response.writeUInt16BE(1, 6);
      stream.respond({ ":status": 200, "content-type": "application/dns-message" });
      stream.end(Buffer.concat([response, Buffer.from("c00c000100010000003c0004c6336408", "hex")]));
    });
    const ready = Promise.withResolvers<void>();
    server.once("error", ready.reject);
    server.listen(0, "127.0.0.1", ready.resolve);
    await ready.promise;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Loopback DNS fixture did not bind");
    try {
      const answer = await queryRegionalDns(hostname, AbortSignal.timeout(2000), `http://127.0.0.1:${address.port}`);
      expect(answer).toEqual({ addresses: ["198.51.100.8"], ttl: 60 });
    } finally {
      const stopped = Promise.withResolvers<void>();
      server.close(error => error ? stopped.reject(error) : stopped.resolve());
      await stopped.promise;
    }
  });

  it("rejects mismatched and truncated DNS answers rather than trusting an arbitrary IP", () => {
    const packet = Buffer.from("12348180000000010000000000000100010000003c0004c0000201", "hex");
    expect(dnsAnswers(packet, 0x1234)).toEqual({ addresses: ["192.0.2.1"], ttl: 60 });
    expect(() => dnsAnswers(packet, 0x9999)).toThrow("Invalid DNS");
    expect(() => dnsAnswers(packet.subarray(0, -1), 0x1234)).toThrow("Truncated");
  });
});
