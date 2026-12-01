import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readlinkSync } from "node:fs";
import installGuard from "../extension.ts";

assert.notEqual(readlinkSync("/proc/self/ns/net"), process.env.OMP_PRIVACY_TEST_HOST_NETNS);
delete process.env.OMP_PRIVACY_HOST_NETNS;
const calls: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    calls.push(new URL(request.url).hostname);
    return Response.json({ method: request.method, digest: createHash("sha256").update(await request.text()).digest("hex") });
  },
});
const original = globalThis.fetch;
// Any regression delegates only into this local capture proxy; public DNS and
// provider traffic are additionally impossible in the enclosing net namespace.
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => original(input, { ...init, proxy: server.url.href }),
  { preconnect: (_url: string | URL) => {} },
) as typeof original;
try {
  installGuard({ on() {} } as Parameters<typeof installGuard>[0]);
  for (const url of ["https://claude.ai", "https://sub.claude.com", "https://API.ANTHROPIC.COM./v1/messages"]) {
    await assert.rejects(globalThis.fetch(new Request(url)), /Claude privacy:/);
    assert.throws(() => globalThis.fetch.preconnect(url), /Claude privacy:/);
  }
  assert.equal(calls.length, 0);
  const body = "Unrelated provider request body remains intact";
  const response = await globalThis.fetch(server.url, { method: "POST", body });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { method: "POST", digest: createHash("sha256").update(body).digest("hex") });
  assert.equal(calls.length, 1);
} finally {
  globalThis.fetch = original;
  server.stop(true);
}
