/// <reference path="../../../../tooling/node_modules/bun-types/index.d.ts" />
import assert from "node:assert/strict";
import { containedSessionProxy, throughSessionProxy } from "../../opencode-free-route.ts";

export async function checkContainedRoute() {
  const received: { url: string; authorization: string | null; body: string }[] = [];
  const encoder = new TextEncoder();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    received.push({ url: request.url, authorization: request.headers.get("authorization"), body: await request.text() });
    const path = new URL(request.url).pathname;
    if (path.endsWith("/quota")) return new Response("free usage limit reached", { status: 429, headers: { "x-fixture": "unchanged" } });
    if (path.endsWith("/cancel")) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode("first")); },
    }));
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode("data: first\n\n"));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    const proxy = containedSessionProxy({ OMP_DEFAULT_BOUNDARY: "v1", PI_PROXY: `http://127.0.0.1:${server.port}` });
    assert.ok(proxy);
    const transport = throughSessionProxy(fetch, proxy);
    const payload = JSON.stringify({ model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "synthetic local fixture" }] });
    const request: RequestInit & { proxy: string } = {
      method: "POST", headers: { authorization: "Bearer public", "content-type": "application/json" },
      body: payload, proxy: "http://127.0.0.1:1", signal: AbortSignal.timeout(3000),
    };
    const response = await transport("http://opencode.ai/inference/openai/v1/ok", request);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "data: first\n\ndata: [DONE]\n\n");
    assert.deepEqual(received[0], { url: "http://opencode.ai/inference/openai/v1/ok", authorization: "Bearer public", body: payload });
    const before = received.length;
    const quota = await transport("http://opencode.ai/inference/openai/v1/quota", { signal: AbortSignal.timeout(3000) });
    assert.equal(quota.status, 429);
    assert.equal(quota.headers.get("x-fixture"), "unchanged");
    assert.equal(await quota.text(), "free usage limit reached");
    assert.equal(received.length, before + 1, "A quota response replayed the request");
    const controller = new AbortController();
    const pending = await transport("http://opencode.ai/inference/openai/v1/cancel", { signal: controller.signal });
    const reader = pending.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "first");
    const next = reader.read();
    controller.abort();
    await assert.rejects(next);
    for (const value of [undefined, "http://host.example.test:10809", "http://127.0.0.1:0", "http://127.0.0.1:8080/path", "http://user:pass@127.0.0.1:8080"]) {
      assert.throws(() => containedSessionProxy({ OMP_DEFAULT_BOUNDARY: "v1", PI_PROXY: value }));
    }
  } finally { server.stop(true); }
  console.log(JSON.stringify({ containedProxyProof: true, quotaReplayed: false, callerCancellationPreserved: true }));
}

if (import.meta.main) await checkContainedRoute();
