/// <reference path="../../../../tooling/node_modules/bun-types/index.d.ts" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import { containedSessionProxy, providerErrorStatus } from "../../opencode-free-route.ts";
import { checkContainedRoute } from "./check-opencode-route.ts";

test("Protected free requests preserve auth payload streaming and abort without quota replay", checkContainedRoute, 10_000);

test("Native provider status reporting distinguishes HTTP refusals from connection failures", () => {
  assert.equal(providerErrorStatus("429 Free usage limit reached. (type=FreeUsageLimitError)"), 429);
  assert.equal(providerErrorStatus('Cloud Code Assist API error (403): {"error":{"code":403}}'), 403);
  assert.equal(providerErrorStatus("Couldn't connect to opencode.ai (connection refused)."), undefined);
  assert.equal(providerErrorStatus("Connection refused on local port 403"), undefined);
});

test("Protected Google selects only its dedicated session proxy without ordinary fallback", () => {
  const environment = {
    OMP_DEFAULT_BOUNDARY: "v1", PI_PROXY: "http://127.0.0.1:8001",
    PI_PROXY_GOOGLE_ANTIGRAVITY: "http://127.0.0.1:8002",
  };
  assert.equal(containedSessionProxy(environment, "PI_PROXY_GOOGLE_ANTIGRAVITY"), "http://127.0.0.1:8002/");
  assert.throws(() => containedSessionProxy({
    OMP_DEFAULT_BOUNDARY: "v1", PI_PROXY: environment.PI_PROXY,
  }, "PI_PROXY_GOOGLE_ANTIGRAVITY"));
  assert.throws(() => containedSessionProxy({
    ...environment, PI_PROXY_GOOGLE_ANTIGRAVITY: "http://host.example.test:53129",
  }, "PI_PROXY_GOOGLE_ANTIGRAVITY"));
});
