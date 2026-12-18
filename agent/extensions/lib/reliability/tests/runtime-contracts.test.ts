import { afterEach, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zod from "../../../../tooling/node_modules/@oh-my-pi/omptype/src/zod.ts";
import setup from "../../../harness-reliability.ts";
import { TaskStore } from "../store.ts";
import type { TaskRecord } from "../types.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { release } from "node:os";
import { service, type FixtureService } from "./test-environment-fixtures";

type Handler = (event: Record<string, unknown>, ctx: ExtensionContext) => Record<string, unknown> | void | Promise<Record<string, unknown> | void>;
const disposers: Array<() => Promise<void>> = [];
const directories: string[] = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "omp-contract-runtime-"));
  directories.push(base);
  const root = join(base, "repo"), state = join(base, "state");
  mkdirSync(root); mkdirSync(join(root, ".git")); mkdirSync(join(root, "src"));
  for (const name of ["A", "B"]) { mkdirSync(join(root, "src", name)); writeFileSync(join(root, "src", name, "file.ts"), `export const value = ${name === "A" ? 1 : 2};\n`); }
  const sessions = new Map<string, { session: unknown }>();
  function runtime(options: { id: string; agentId: string; parentId?: string; entries?: Record<string, unknown>[] }) {
    const entries = options.entries ?? [];
    const handlers = new Map<string, Handler[]>(), tools = new Map<string, ToolDefinition>();
    const manager = { getSessionId: () => options.id, getBranch: () => entries, getSessionFile: () => join(base, `${options.id}.jsonl`) };
    const context = { cwd: root, mode: "print", hasUI: false, agent: { id: options.agentId, name: options.agentId, kind: options.parentId ? "sub" : "main", depth: options.parentId ? 1 : 0, parentId: options.parentId }, sessionManager: manager, ui: { notify() {} } } as unknown as ExtensionContext;
    const session = { sessionManager: { getSessionId: manager.getSessionId, getSessionFile: manager.getSessionFile } };
    sessions.set(options.agentId, { session });
    let active = ["read", "write", "bash", "harness"];
    const api = {
      zod, pi: { AgentRegistry: { global: () => ({ get: (id: string) => sessions.get(id) }) } }, setLabel() {},
      getActiveTools: () => active, async setActiveTools(names: string[]) { active = names; },
      on(name: string, handler: Handler) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
      registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); }, registerCommand() {},
      appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
    } as unknown as ExtensionAPI;
    const old = process.env.OMP_HARNESS_STATE_DIR; process.env.OMP_HARNESS_STATE_DIR = state;
    try { setup(api); } finally { if (old === undefined) delete process.env.OMP_HARNESS_STATE_DIR; else process.env.OMP_HARNESS_STATE_DIR = old; }
    async function emit(name: string, event: Record<string, unknown> = {}) {
      if (name === "before_agent_start") event = { systemPrompt: [], prompt: "", reason: "prompt", ...event };
      const results = []; for (const handler of handlers.get(name) ?? []) results.push(await handler(event, context));
      return results.filter((result): result is Record<string, unknown> => !!result);
    }
    async function call(input: Record<string, unknown>) {
      const tool = tools.get("harness")!;
      const parsed = (tool.parameters as unknown as zod.ZodLikeSchema<Record<string, unknown>>).parse(input);
      const result = await tool.execute(randomUUID(), parsed, undefined, undefined, context);
      const text = result.content?.find(part => part.type === "text")?.text ?? "";
      let value = JSON.parse("{}"); try { value = JSON.parse(text); } catch { value = text; }
      return { result, value };
    }
    async function current(): Promise<TaskRecord> {
      const { value } = await call({ op: "status" });
      if (value.task) return value.task;
      const db = new TaskStore(join(state, "tasks.sqlite"));
      try {
        const stored = db.get(value.taskId);
        assert.ok(stored, "Compact status must refer to a real persisted task");
        return stored;
      } finally { db.close(); }
    }
    disposers.push(async () => { await emit("session_shutdown"); sessions.delete(options.agentId); });
    return { entries, emit, call, current, context, session };
  }
  return { root, state, runtime };
}

function message(id: string, content: string, attribution?: string) {
  return { type: "message", id, message: { role: "user", content, ...(attribution ? { attribution } : {}) } };
}
const requirements = ["A", "B"].map(id => ({ id, text: `Behavior ${id}`, paths: [`src/${id}`], verification: "test" }));
async function start(r: { call: (params: Record<string, unknown>) => Promise<{ result: { isError?: boolean } }>; current: () => Promise<TaskRecord> }, root: string) {
  const started = await r.call({ op: "start", root, intent: "Interpretation written by assistant", requirements });
  expect(started.result.isError).not.toBe(true);
  return r.current();
}

test("start captures the real latest user message, not agent attribution or the interpreted intent", async () => {
  const f = fixture();
  const r = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u1", "First request"), message("u2", "Actual request"), message("agent", "Agent instruction", "agent")] });
  const task = await start(r, f.root);
  const reference = task.contract!.sources[0];
  expect(reference.kind).toBe("user_message");
  const source = await r.call({ op: "source", sourceId: reference.id });
  expect(source.value.text).toBe("Actual request");
  expect(source.value.entryId).toBe("u2");
  expect(task.contract!.history.every(item => item.sourceIds.includes(reference.id))).toBe(true);
  expect(task.intent).toBe("Interpretation written by assistant");
});

test("an image-only latest user message is recorded without substituting older text or interpreted intent", async () => {
  const f = fixture();
  const entries = [message("u1", "Older request"), { type: "message", id: "u2", message: { role: "user", content: [{ type: "image", data: "fixture", mimeType: "image/png" }] } }];
  const r = f.runtime({ id: "owner-session", agentId: "Main", entries });
  const task = await start(r, f.root);
  const source = await r.call({ op: "source", sourceId: task.contract!.sources[0].id });
  expect(source.value.entryId).toBe("u2");
  expect(source.value.kind).toBe("user_message");
  expect(source.value.text).toBe("");
});

test("later user clarification is captured and stale contract revisions cannot amend", async () => {
  const f = fixture(), r = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u1", "Original")] });
  const initial = await start(r, f.root);
  r.entries.push(message("u2", "Clarify behavior A"));
  await r.emit("before_agent_start", {});
  const captured = await r.current();
  const latest = captured.contract!.sources.at(-1)!;
  expect((await r.call({ op: "source", sourceId: latest.id })).value.text).toBe("Clarify behavior A");
  const params = { op: "amend", reason: "User clarification", requirements: [{ ...requirements[0], text: "Revised behavior A" }] };
  expect((await r.call({ ...params, contractRevision: initial.contract!.revision + 100 })).result.isError).toBe(true);
  expect((await r.call({ ...params, contractRevision: captured.contract!.revision })).result.isError).not.toBe(true);
  const amended = await r.current();
  expect(amended.contract!.history.at(-1)?.sourceIds).toEqual([latest.id]);
  expect(amended.requirements[0].text).toBe("Revised behavior A");
});

test("worker edits and checks require assignment and acknowledgement from that session", async () => {
  const f = fixture(), owner = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u1", "Implement A and B")] });
  const initial = await start(owner, f.root);
  expect((await owner.call({ op: "baseline", contractRevision: initial.contract!.revision, reason: "The src/A and src/B fixture contains only source files; no pre-existing test surface exists for these isolated examples." })).result.isError).not.toBe(true);
  const assigned = await owner.call({ op: "assign", contractRevision: initial.contract!.revision, assignments: [{ id: "Worker", requirementIds: ["A"], ownedPaths: ["src/A"] }] });
  expect(assigned.result.isError).not.toBe(true);
  const revision = (await owner.current()).contract!.workers[0].revision;
  const worker = f.runtime({ id: "worker-session", agentId: "Worker", parentId: "Main" });
  const before = (await worker.emit("before_agent_start"))[0];
  const compacted = (await worker.emit("session.compacting"))[0];
  expect(JSON.stringify(before)).toContain("src/A");
  expect(JSON.stringify(before)).toContain(`contractRevision ${revision}`);
  expect(JSON.stringify(compacted)).toContain("src/A");
  expect(JSON.stringify(compacted)).toContain(`contractRevision ${revision}`);
  const edit = (path: string) => worker.emit("tool_call", { toolName: "write", input: { path } });
  expect((await edit("src/A/file.ts"))[0]?.block).toBe(true);
  expect((await worker.call({ op: "check", command: "printf ok", cwd: f.root, paths: ["src/A"] })).result.isError).toBe(true);
  expect((await worker.call({ op: "acknowledge", contractRevision: revision })).result.isError).not.toBe(true);
  expect(await edit("src/A/file.ts")).toEqual([]);
  expect((await edit("src/B/file.ts"))[0]?.block).toBe(true);
  const impersonator = f.runtime({ id: "other-session", agentId: "Worker", parentId: "Main" });
  expect((await impersonator.emit("tool_call", { toolName: "write", input: { path: "src/A/file.ts" } }))[0]?.block).toBe(true);
});

test("a check started before amendment retains its original acceptance revision", async () => {
  const f = fixture(), r = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u1", "Original")] });
  const initial = await start(r, f.root);
  const command = "printf 'actual check output\\n'";
  expect((await r.call({ op: "check", command, cwd: f.root, paths: ["src/A"], checkKind: "command" })).result.isError).not.toBe(true);
  const toolCallId = randomUUID(), input = { command, cwd: f.root };
  expect(await r.emit("tool_call", { toolName: "bash", toolCallId, input })).toEqual([]);
  const child = Bun.spawn(["/bin/bash", "-c", command], { cwd: f.root, stdout: "pipe", stderr: "pipe" });
  r.entries.push(message("u2", "Amend A while the check is in flight"));
  await r.emit("before_agent_start", {});
  expect((await r.call({ op: "amend", contractRevision: initial.contract!.revision, reason: "clarification", requirements: [{ ...requirements[0], text: "Revised A" }] })).result.isError).not.toBe(true);
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  await r.emit("tool_result", { toolName: "bash", toolCallId, input, content: [{ type: "text", text: stdout + stderr }], details: { exitCode }, isError: exitCode !== 0 });
  const task = await r.current(), receipt = task.receipts.at(-1)!;
  expect(receipt.outcome).toBe("passed");
  expect(task.contract!.receiptRevisions[receipt.id].A).toBe(1);
  expect(task.contract!.history.filter(item => item.id === "A").at(-1)?.revision).toBe(2);
  const updated = await r.call({ op: "update", requirementId: "A", state: "verified", evidence: [receipt.id],
    links: task.requirements[0].links.map(link => ({ ...link, state: "verified", evidence: [receipt.id] })) });
  expect(updated.result.isError).not.toBe(true);
  const finished = await r.call({ op: "finish" });
  expect(finished.result.isError).toBe(true);
  expect(finished.value.problems.some((problem: string) => problem.includes(receipt.id) && problem.includes("revision"))).toBe(true);
});

test("explicit migration labels old intent as legacy and resets previously verified proof", async () => {
  const f = fixture();
  const store = new TaskStore(join(f.state, "tasks.sqlite"));
  const legacy: TaskRecord = {
    version: 1, id: "legacy", revision: 0, root: f.root, ownerSessionId: "owner-session", status: "active",
    intent: "A past interpretation, not the original message", nonGoals: [], principles: [], decisions: [], findings: [], receipts: [], deadEnds: [], nextAction: "Recover",
    requirements: [{ id: "A", text: "Existing A", owner: "Main", state: "verified", verification: "test", paths: ["src/A"], evidence: ["old-receipt"], links: [{ id: "A-behavior", description: "Existing behavior", paths: ["src/A"], state: "verified", evidence: ["old-receipt"] }] }],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  store.create(legacy); store.close();
  const owner = f.runtime({ id: "owner-session", agentId: "Main" });
  expect((await owner.call({ op: "attach", taskId: "legacy" })).result.isError).not.toBe(true);
  expect((await owner.current()).contract).toBeUndefined();
  expect((await owner.call({ op: "migrate" })).result.isError).not.toBe(true);
  const migrated = await owner.current();
  expect(migrated.contract!.sources[0].kind).toBe("legacy_intent");
  expect(migrated.requirements[0].state).toBe("pending");
  expect(migrated.requirements[0].evidence).toEqual([]);
  expect(migrated.requirements[0].links[0].evidence).toEqual([]);
  const source = await owner.call({ op: "source", sourceId: migrated.contract!.sources[0].id });
  expect(source.value.text).toBe(legacy.intent);
});

test("an amendment after arming blocks the old native check until it is re-armed", async () => {
  const f = fixture(), r = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u1", "Original request")] });
  const task = await start(r, f.root);
  const command = "printf check";
  expect((await r.call({ op: "check", command, cwd: f.root, paths: ["src/A"] })).result.isError).not.toBe(true);
  expect((await r.call({ op: "amend", contractRevision: task.contract!.revision, reason: "Clarify scope", requirements: [{ ...requirements[0], text: "New behavior A" }] })).result.isError).not.toBe(true);
  const event = { toolName: "bash", toolCallId: randomUUID(), input: { command, cwd: f.root } };
  expect((await r.emit("tool_call", event))[0]?.block).toBe(true);
  expect((await r.call({ op: "cancel_check", reason: "Re-arm for amended contract" })).result.isError).not.toBe(true);
  expect((await r.call({ op: "check", command, cwd: f.root, paths: ["src/A"] })).result.isError).not.toBe(true);
  expect(await r.emit("tool_call", event)).toEqual([]);
});

test("a previous owner cannot edit or start evidence after another session claims the task", async () => {
  const f = fixture(), previous = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u1", "Original request")] });
  const task = await start(previous, f.root);
  const command = "printf check";
  expect((await previous.call({ op: "check", command, cwd: f.root, paths: ["src/A"] })).result.isError).not.toBe(true);
  expect((await previous.call({ op: "pause", reason: "Transfer ownership" })).result.isError).not.toBe(true);
  const paused = await previous.current();
  const next = f.runtime({ id: "new-owner-session", agentId: "NewMain" });
  expect((await next.call({ op: "claim", taskId: task.id, revision: paused.revision })).result.isError).not.toBe(true);
  expect((await previous.emit("tool_call", { toolName: "write", input: { path: "src/A/file.ts" } }))[0]?.block).toBe(true);
  expect((await previous.emit("tool_call", { toolName: "bash", toolCallId: randomUUID(), input: { command, cwd: f.root } }))[0]?.block).toBe(true);
  expect((await previous.call({ op: "check", command, cwd: f.root, paths: ["src/A"] })).result.isError).toBe(true);
  expect((await next.call({ op: "check", command, cwd: f.root, paths: ["src/A"] })).result.isError).not.toBe(true);
});

test("native reference observations are persisted and incomplete results cannot establish consumer coverage", async () => {
  const f = fixture(), r = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u1", "Update public API")] });
  const task = await start(r, f.root);
  async function references(output: string, success: boolean) {
    const toolCallId = randomUUID();
    const input = { action: "references", file: "src/A/file.ts", symbol: "value" };
    expect(await r.emit("tool_call", { toolName: "lsp", toolCallId, input })).toEqual([]);
    await r.emit("tool_result", { toolName: "lsp", toolCallId, input, content: [{ type: "text", text: output }], details: { success }, isError: !success });
    return (await r.current()).contract!.navigation!.at(-1)!;
  }
  const complete = await references("Found 2 reference(s):\n  src/A/file.ts:1:14\n    1: export const value = 1;\n  src/B/file.ts:1:14\n    1: export const value = 2;\n", true);
  expect(complete.status).toBe("complete");
  expect(complete.paths).toEqual(["src/A/file.ts", "src/B/file.ts"]);
  expect(complete.symbol).toBe("value");
  const malformed = await references("Native format changed", true);
  expect(malformed.status).toBe("incomplete");
  expect(malformed.reason).toBeDefined();
  expect((await r.current()).contract!.navigation!.find(item => item.id === complete.id)).toEqual(complete);
  const impact = {
    requirementId: "A", revision: 1, scope: "public_contract", reason: "Export changes",
    stages: (["entry", "application", "state", "consumer", "surface"] as const).map(role => ({ role, notApplicableReason: "Fixture exercises native API only" })),
    contracts: [{ id: "api", file: "src/A/file.ts", symbol: "value", navigationId: complete.id, consumers: [] }], lifecycle: [],
  };
  expect((await r.call({ op: "impact", contractRevision: task.contract!.revision, impact })).result.isError).not.toBe(true);
  const finish = await r.call({ op: "finish" });
  expect(finish.result.isError).toBe(true);
  expect(finish.value.problems.some((problem: string) => problem.includes("src/B/file.ts"))).toBe(true);
});

test("worker native rename applies only fresh previews fully contained in its scope", async () => {
  const f = fixture(), owner = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u1", "Refactor A")] });
  const initial = await start(owner, f.root);
  expect((await owner.call({ op: "baseline", contractRevision: initial.contract!.revision, reason: "The src/A and src/B fixture contains only source files; no pre-existing test surface exists for this rename example." })).result.isError).not.toBe(true);
  expect((await owner.call({ op: "assign", contractRevision: initial.contract!.revision, assignments: [{ id: "Worker", requirementIds: ["A"], ownedPaths: ["src/A"] }] })).result.isError).not.toBe(true);
  const revision = (await owner.current()).contract!.workers[0].revision;
  const worker = f.runtime({ id: "worker-session", agentId: "Worker", parentId: "Main" });
  expect((await worker.call({ op: "acknowledge", contractRevision: revision })).result.isError).not.toBe(true);
  const input = { action: "rename", file: "src/A/file.ts", line: 1, character: 14, new_name: "../symbol-not-a-path" };
  async function preview(output: string) {
    const toolCallId = randomUUID(), request = { ...input, apply: false };
    expect(await worker.emit("tool_call", { toolName: "lsp", toolCallId, input: request })).toEqual([]);
    await worker.emit("tool_result", { toolName: "lsp", toolCallId, input: request, content: [{ type: "text", text: output }], details: { success: true }, isError: false });
  }
  const apply = () => worker.emit("tool_call", { toolName: "lsp", toolCallId: randomUUID(), input: { ...input, apply: true } });
  expect((await apply())[0]?.block).toBe(true);
  await preview("Rename preview:\n  src/A/file.ts: 1 edit\n  src/B/file.ts: 1 edit\n");
  expect((await apply())[0]?.block).toBe(true);
  await preview("Rename preview:\n  src/A/file.ts: 1 edit\n");
  expect(await apply()).toEqual([]);
  await preview("Rename preview:\n  src/A/file.ts: 1 edit\n");
  writeFileSync(join(f.root, "src/A/file.ts"), "export const value = 42;\n");
  expect((await apply())[0]?.block).toBe(true);
  expect((await worker.emit("tool_call", { toolName: "lsp", toolCallId: randomUUID(), input: {
    action: "rename_file", file: "src/A/file.ts", new_name: "../outside.ts", apply: true,
  } }))[0]?.block).toBe(true);
});

test("forking a legacy task preserves legacy provenance separately from the current user request", async () => {
  const f = fixture();
  const store = new TaskStore(join(f.state, "tasks.sqlite"));
  const legacy: TaskRecord = {
    version: 1, id: "legacy-fork", revision: 0, root: f.root, ownerSessionId: "owner-session", status: "paused",
    intent: "Historic interpretation", nonGoals: [], principles: [], decisions: [], findings: [], receipts: [], deadEnds: [], nextAction: "Recover",
    requirements: [{ id: "A", text: "Historic A", owner: "Main", state: "pending", verification: "test", paths: ["src/A"], evidence: [], links: [] }],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  store.create(legacy); store.close();
  const owner = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("fork-request", "Continue this older task independently")] });
  expect((await owner.call({ op: "fork", taskId: legacy.id })).result.isError).not.toBe(true);
  const fork = await owner.current();
  const references = fork.contract!.sources;
  expect(references.some(item => item.kind === "legacy_intent")).toBe(true);
  expect(references.some(item => item.kind === "user_message" && item.entryId === "fork-request")).toBe(true);
  const legacySource = references.find(item => item.kind === "legacy_intent")!;
  expect((await owner.call({ op: "source", sourceId: legacySource.id })).value.text).toBe(legacy.intent);
  expect(fork.contract!.history[0].sourceIds).toContain(legacySource.id);
});

test("worker cannot claim typed behavior evidence for an unassigned requirement", async () => {
  const f = fixture(), owner = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u1", "Implement A and B")] });
  const task = await start(owner, f.root);
  for (const id of ["A", "B"]) {
    const result = await owner.call({ op: "behavior", contractRevision: task.contract!.revision, behavior: {
      requirementId: id, revision: 1, surface: "none", journey: `Consumer observes ${id}`, states: [],
      assertions: [{ id: "result", kind: "test", description: "Consumer sees result", testId: JSON.stringify(["consumer", `case ${id}`]) }],
    } });
    expect(result.result.isError).not.toBe(true);
  }
  const current = await owner.current();
  expect((await owner.call({ op: "assign", contractRevision: current.contract!.revision, assignments: [{ id: "Worker", requirementIds: ["A"], ownedPaths: ["src/A"] }] })).result.isError).not.toBe(true);
  const worker = f.runtime({ id: "worker-session", agentId: "Worker", parentId: "Main" });
  const revision = (await owner.current()).contract!.workers[0].revision;
  expect((await worker.call({ op: "acknowledge", contractRevision: revision })).result.isError).not.toBe(true);
  const check = await worker.call({ op: "check", cwd: f.root, command: "bun test --reporter=junit --reporter-outfile {{report}}", checkKind: "test", evidenceType: "test", reportFormat: "junit", paths: ["src/A"], claims: [{ requirementId: "B", assertions: ["result"] }] });
  expect(check.result.isError).toBe(true);
});

test("native planning eval precedes the causal repair gate without authorizing HTTP mutation", async () => {
  const f = fixture();
  const r = f.runtime({ id: randomUUID(), agentId: "Main-planning",
    entries: [message("request", "Repair the browser without changing saved data")] });
  await start(r, f.root);
  const finding = await r.call({ op: "finding", title: "Reported browser failure", kind: "reported",
    severity: "normal", relation: "causal", evidence: ["Owner report"] });
  expect(finding.result.isError).not.toBe(true);
  const plan = {
    requirementId: "A", revision: 1, surface: "browser", url: "http://127.0.0.1:18080/",
    journey: "Apply the staged PATCH and observe the browser, not saved-data mutation",
    assertions: [{ id: "visible", kind: "browser", description: "Browser shows the repaired result",
      testId: { suite: "harness-browser", name: "visible" } }],
    states: [{ state: "primary", assertionId: "visible" }, { state: "success", assertionId: "visible" }],
  };
  const planning = { toolName: "eval", input: { language: "js",
    code: `await tool.harness(${JSON.stringify({ op: "behavior", contractRevision: 1, behavior: plan })});` } };
  expect(await r.emit("tool_call", planning)).toEqual([]);
  expect((await r.call({ op: "behavior", contractRevision: 1, behavior: plan })).result.isError).not.toBe(true);
  expect((await r.current()).contract!.behaviors!.find(item => item.requirementId === "A")?.journey).toBe(plan.journey);

  const write = { toolName: "eval", input: { language: "js",
    code: `await fetch("https://shop.test/api", {method:"PATCH", body:"changed"});` } };
  const before = (await r.emit("tool_call", write))[0];
  expect(before.block).toBe(true);
  expect(before.reason).toContain("Record repair_plan before mutation");
  expect((await r.call({ op: "behavior", contractRevision: 1,
    behavior: { ...plan, requirementId: "B" } })).result.isError).not.toBe(true);
  const current = await r.current();
  expect((await r.call({ op: "repair_plan", contractRevision: 1, repairPlan: {
    contractRevision: 1, findingIds: current.findings.map(item => item.id),
    symptom: "Reported browser failure", cause: "Observed broken browser behavior",
    evidence: ["Owner report"], change: "Repair the code", preserves: ["Saved content"],
    checks: ["A", "B"].map(requirementId => ({ requirementId, assertionIds: ["visible"] })),
  } })).result.isError).not.toBe(true);
  const after = (await r.emit("tool_call", write))[0];
  expect(after.block).toBe(true);
  expect(after.reason).toContain("Operator-only: /harness approve-mutation");
});

test("new browser tests can be planned before creation without becoming evidence", async () => {
  const f = fixture();
  const r = f.runtime({ id: randomUUID(), agentId: "Main-test-first",
    entries: [message("request", "Repair the native browser integration without changing existing pages")] });
  const task = await start(r, f.root);
  const path = join(f.root, "src/A/new-browser.test.ts");
  expect(existsSync(path)).toBe(false);
  const finding = await r.call({ op: "finding", title: "Native browser transport failed", kind: "reported",
    severity: "normal", relation: "causal", evidence: ["Owner observed disconnected native browser"] });
  expect(finding.result.isError).not.toBe(true);
  const write = { toolName: "write", toolCallId: randomUUID(),
    input: { path, content: 'import { test } from "bun:test";\ntest("native browser connects", async () => {});\n' } };
  expect((await r.emit("tool_call", write))[0]?.block).toBe(true);
  const revision = task.contract!.revision;
  for (const id of ["A", "B"]) {
    const planned = await r.call({ op: "behavior", contractRevision: revision, behavior: {
      requirementId: id, revision, surface: "browser", url: "http://127.0.0.1:18080/",
      journey: "Connect through the original native browser integration and observe its protected task page",
      assertions: [{ id: "native-result", kind: "browser", description: "The native browser shows the task page",
        testId: { suite: "native browser", name: `${id} connects and renders the task page` } }],
      states: [{ state: "primary", assertionId: "native-result" }, { state: "success", assertionId: "native-result" }],
    } });
    expect(planned.result.isError).not.toBe(true);
  }
  const planned = await r.current();
  expect(planned.receipts).toEqual([]);
  expect(planned.contract!.testReports).toEqual({});
  expect(planned.contract!.behaviorEvidence).toEqual([]);
  const repair = await r.call({ op: "repair_plan", repairPlan: {
    contractRevision: revision, findingIds: planned.findings.map(item => item.id),
    symptom: "Native browser disconnected", cause: "Observed missing scoped transport",
    evidence: ["Owner report and installed transport inspection"], change: "Restore the existing scoped native channel",
    preserves: ["Existing pages, native authorization and delivery semantics"],
    checks: ["A", "B"].map(requirementId => ({ requirementId, assertionIds: ["native-result"] })),
  } });
  expect(repair.result.isError).not.toBe(true);
  const baseline = await r.call({ op: "baseline", contractRevision: revision,
    reason: "New browser integration test has no pre-existing native test baseline; the owner report is the reproduction." });
  expect(baseline.result.isError).not.toBe(true);
  expect(await r.emit("tool_call", write)).toEqual([]);
  expect(existsSync(path)).toBe(false);
  const delivery = await r.call({ op: "delivery" });
  expect(delivery.value.execution.currentPassedReceipts).toEqual([]);
  expect(delivery.value.browser.recordedEvidence).toEqual([]);
  expect(delivery.value.acceptance).toBe("incomplete");
  const resolution = await r.call({ op: "triage", findingId: planned.findings[0].id,
    owner: "Main-test-first", disposition: "fix_now", resolved: true, reason: "A plan alone is not a repair proof" });
  expect(resolution.result.isError).toBe(true);
  const finish = await r.call({ op: "finish" });
  expect(finish.result.isError).toBe(true);
  expect((await r.current()).status).toBe("active");
});

test("fix_now reports exact evidence failures without weakening resolution", async () => {
  const f = fixture(), r = f.runtime({ id: randomUUID(), agentId: "Main-diagnostics", entries: [message("request", "Repair the observed consumer result")] });
  const file = join(f.root, "src/A/proof.test.ts");
  writeFileSync(file, 'import { describe, test, expect } from "bun:test"; import { value } from "./file"; describe("other", () => test("result", () => expect(value).toBe(1)));');
  await start(r, f.root);
  for (const id of ["A", "B"]) {
    expect((await r.call({ op: "behavior", contractRevision: 1, behavior: {
      requirementId: id, revision: 1, surface: "none", journey: "Consumer displays calculated result",
      assertions: [{ id: "result", kind: "test", description: "Result equals four", testId: { suite: "consumer", name: "result" } }], states: [],
    } })).result.isError).not.toBe(true);
    await r.call({ op: "impact", contractRevision: 1, impact: { requirementId: id, revision: 1, scope: "local", reason: "Local consumer", stages: [], contracts: [], lifecycle: [] } });
  }
  const finding = await r.call({ op: "finding", title: "Consumer result was wrong", kind: "reported", severity: "normal", evidence: ["Operator observed incorrect result"] });
  const resolveFinding = (evidence: string[]) => r.call({ op: "triage", findingId: finding.value.id, owner: "Main-diagnostics",
    disposition: "fix_now", reason: "Verify observed consumer outcome", resolved: true, evidence });
  expect((await resolveFinding(["unknown"])).value).toContain("receipt not found");
  expect((await r.call({ op: "guide" })).value.completion.some((item: { operation: string }) => item.operation === "check")).toBe(true);
  for (const suite of ["other", "consumer"]) {
    writeFileSync(file, `import { describe, test, expect } from "bun:test"; import { value } from "./file"; describe("${suite}", () => test("result", () => expect(value).toBe(1)));`);
    await r.call({ op: "seal" });
    const armed = await r.call({ op: "check", runner: { name: "bun", args: ["src/A/proof.test.ts"] }, cwd: f.root,
      claims: [{ requirementId: "A", assertions: ["result"] }] });
    expect(armed.result.isError).not.toBe(true);
    const input = { command: armed.value.command, cwd: f.root }, toolCallId = randomUUID();
    expect((await r.emit("tool_call", { toolName: "bash", toolCallId, input })).some(item => item.block)).toBe(false);
    const argv = ["bun", "test", "--reporter=junit", "--reporter-outfile", armed.value.reportPath, "src/A/proof.test.ts"];
    const child = Bun.spawn(argv, { cwd: f.root, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exitCode).toBe(0);
    await r.emit("tool_result", { toolName: "bash", toolCallId, input, content: [{ type: "text", text: stdout + stderr }],
      details: { exitCode, trace: { history: [{ kind: "CmdExpanded", resolved: "external", argv }, { kind: "Spawn", argv }] } }, isError: false });
    const current = await r.current(), receipt = current.receipts.at(-1)!;
    const resolution = await resolveFinding([receipt.id]);
    if (suite === "other") {
      expect(resolution.result.isError).toBe(true);
      expect(resolution.value).toContain('expected native test ["consumer","result"]');
      expect(resolution.value).toContain("other");
      expect((await r.current()).findings.find(item => item.id === finding.value.id)?.state).toBe("open");
      writeFileSync(join(f.root, "src/A/file.ts"), "export const value = 99;");
      expect((await resolveFinding([receipt.id])).value).toContain("source inputs changed");
      writeFileSync(join(f.root, "src/A/file.ts"), "export const value = 1;\n");
    } else {
      expect(resolution.result.isError).not.toBe(true);
      expect(resolution.value.state).toBe("resolved");
    }
  }
});

interface EnvironmentRuntime {
  call(input: Record<string, unknown>): Promise<{ result: { isError?: boolean }; value: unknown }>;
  current(): Promise<TaskRecord>;
}
interface RegisteredService extends FixtureService { environmentId: string }
async function harnessService(r: EnvironmentRuntime, track = true): Promise<RegisteredService> {
  const begun = await r.call({ op: "environment", testEnvironment: { action: "begin", kind: "process" } });
  assert.notEqual(begun.result.isError, true);
  const lease = (await r.current()).testEnvironments?.at(-1);
  assert.ok(lease, "Ownership must be durable before starting the service");
  assert.ok(begun.value !== null && typeof begun.value === "object" && "startup" in begun.value);
  const running = await service(begun.value.startup);
  disposers.push(async () => {
    try { await r.call({ op: "environment", testEnvironment: { action: "cleanup", id: lease.id } }); }
    finally { await running.stop(); }
  });
  if (track) {
    const registered = await r.call({ op: "environment", testEnvironment: { action: "track", id: lease.id, pid: running.child.pid } });
    assert.notEqual(registered.result.isError, true);
  }
  return { ...running, environmentId: lease.id };
}
async function finiteCommand(r: { call(input: Record<string, unknown>): Promise<{ result: { isError?: boolean }; value: unknown }>; emit(name: string, event?: Record<string, unknown>): Promise<Record<string, unknown>[]> }, root: string, command: string) {
  const armed = await r.call({ op: "check", command, cwd: root, paths: ["src/A"], checkKind: "command" });
  assert.notEqual(armed.result.isError, true);
  const toolCallId = randomUUID(), input = { command, cwd: root };
  assert.deepEqual(await r.emit("tool_call", { toolName: "bash", toolCallId, input }), []);
  const began = Date.now();
  const native = spawnSync("/bin/sh", ["-c", command], { cwd: root, encoding: "utf8", timeout: 5000 });
  assert.equal(native.error, undefined);
  await r.emit("tool_result", { toolName: "bash", toolCallId, input, isError: native.status !== 0,
    content: [{ type: "text", text: native.stdout + native.stderr }], details: { exitCode: native.status, wallTimeMs: Date.now() - began } });
}
const [processMajor, processMinor] = release().split(".").map(Number);
const ownedGroupsSupported = process.platform === "linux" && (processMajor > 6 || processMajor === 6 && processMinor >= 9);

test.skipIf(!ownedGroupsSupported)("Finite checks cancellation and session lifecycle clean owned test environments", async () => {
  const f = fixture();
  const r = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u", "Exercise owned test environments")] });
  const other = f.runtime({ id: "foreign-session", agentId: "Other", entries: [message("v", "Independent services")] });
  await start(r, f.root); await start(other, f.root);
  const foreign = await harnessService(other);
  for (const boundary of ["success", "failure", "cancel", "denied", "pause", "finish", "stop", "shutdown"]) {
    const owned = await harnessService(r);
    assert.equal(await (await fetch(owned.url)).text(), "owned test service");
    if (boundary === "success" || boundary === "failure") {
      await finiteCommand(r, f.root, boundary === "success" ? "/usr/bin/true" : "/usr/bin/false");
      assert.equal((await r.current()).receipts.at(-1)!.outcome, boundary === "success" ? "passed" : "failed");
    } else if (boundary === "cancel") {
      await r.call({ op: "check", command: "/usr/bin/true", cwd: f.root, paths: ["src/A"] });
      await r.call({ op: "cancel_check", reason: "Actual verification cancelled" });
    } else if (boundary === "denied") {
      const input = { command: "/usr/bin/true", cwd: f.root }, toolCallId = randomUUID();
      await r.call({ op: "check", ...input, paths: ["src/A"] });
      await r.emit("tool_call", { toolName: "bash", toolCallId, input });
      await r.emit("tool_approval_resolved", { toolCallId, approved: false });
    } else if (boundary === "pause") {
      assert.notEqual((await r.call({ op: "pause", reason: "Stop disposable services while paused" })).result.isError, true);
      assert.equal((await r.current()).status, "paused");
      await r.call({ op: "resume" });
    } else if (boundary === "finish") {
      assert.equal((await r.call({ op: "finish" })).result.isError, true, "Unproved fixture acceptance must still block finish");
    } else await r.emit(boundary === "stop" ? "session_stop" : "session_shutdown");
    await assert.rejects(fetch(owned.url));
    assert.equal((await r.current()).testEnvironments!.find(item => item.id === owned.environmentId)!.state, "cleaned");
    assert.equal(await (await fetch(foreign.url)).text(), "owned test service", `${boundary} stopped an independent owner's service`);
  }
}, 35_000);

test.skipIf(!ownedGroupsSupported)("Cleanup failures remain durable and block completion without forging test results", async () => {
  const f = fixture(), r = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u", "Retain cleanup failures")] });
  const task = await start(r, f.root);
  const owned = await harnessService(r, false);
  const db = new TaskStore(join(f.state, "tasks.sqlite"));
  try {
    // A persisted stale identity must not authorize killing a current process.
    db.mutate(task.id, undefined, draft => {
      draft.testEnvironments!.find(item => item.id === owned.environmentId)!.processGroups!.push({ pid: owned.child.pid!, startTime: "0" });
    });
    await finiteCommand(r, f.root, "/usr/bin/true");
    let current = await r.current();
    assert.equal(current.receipts.at(-1)!.outcome, "passed");
    assert.equal(current.receipts.at(-1)!.exitCode, 0);
    assert.equal(current.testEnvironments!.at(-1)!.state, "cleanup_failed");
    const originalFailure = current.testEnvironments!.at(-1)!.attempts[0];
    assert.ok(originalFailure.errors.length);
    assert.equal(await (await fetch(owned.url)).text(), "owned test service");
    const finish = await r.call({ op: "finish" });
    assert.equal(finish.result.isError, true);
    assert.match(JSON.stringify(finish.value), /owned test environment.*cleanup_failed/);
    await owned.stop(); // Independent fixture handle, not adoption of a stale PID.
    assert.notEqual((await r.call({ op: "environment", testEnvironment: { action: "cleanup", id: owned.environmentId } })).result.isError, true);
    current = await r.current();
    assert.equal(current.testEnvironments!.at(-1)!.state, "cleaned");
    assert.deepEqual(current.testEnvironments!.at(-1)!.attempts[0], originalFailure);
    assert.equal(current.testEnvironments!.at(-1)!.attempts.at(-1)!.errors.length, 0);
    const reopened = new TaskStore(join(f.state, "tasks.sqlite"));
    try { assert.deepEqual(reopened.get(task.id)!.testEnvironments, current.testEnvironments); }
    finally { reopened.close(); }
  } finally { db.close(); }
}, 15_000);

test.skipIf(!ownedGroupsSupported)("Environment cleanup preserves native runner provenance and async completion boundaries", async () => {
  const f = fixture(), r = f.runtime({ id: "owner-session", agentId: "Main", entries: [message("u", "Do not replace native runner evidence")] });
  await start(r, f.root);
  const owned = await harnessService(r);
  writeFileSync(join(f.root, "actual.test.ts"), `import {test,expect} from "bun:test"; test("actual service availability",async()=>{expect(await(await fetch(${JSON.stringify(owned.url)})).text()).toBe("owned test service")});\n`);
  const armed = await r.call({ op: "check", runner: { name: "bun", args: ["actual.test.ts"] }, cwd: f.root, paths: ["src/A"] });
  const input = { command: armed.value.command, cwd: f.root }, toolCallId = randomUUID();
  assert.deepEqual(await r.emit("tool_call", { toolName: "bash", toolCallId, input }), []);
  const native = spawnSync("/bin/sh", ["-c", input.command], { cwd: f.root, encoding: "utf8", timeout: 5000 });
  assert.equal(native.status, 0, native.stdout + native.stderr);
  assert.ok(existsSync(armed.value.reportPath), "The actual Bun runner must generate its report");
  // Deliberately omit the native shell trace: even a real report must not
  // become accepted provenance by virtue of the cleanup wrapper.
  await r.emit("tool_result", { toolName: "bash", toolCallId, input, isError: false, details: { exitCode: native.status, wallTimeMs: 1 },
    content: [{ type: "text", text: native.stdout + native.stderr }] });
  assert.equal((await r.current()).receipts.at(-1)!.outcome, "incomplete");
  await assert.rejects(fetch(owned.url));

  for (const cancel of [false, true]) {
    const running = await harnessService(r);
    const gate = join(f.root, `gate-${randomUUID()}`);
    const code = `const fs=require("node:fs");const done=Promise.withResolvers();const watcher=fs.watch(${JSON.stringify(f.root)},()=>{if(fs.existsSync(${JSON.stringify(gate)})){watcher.close();done.resolve()}});if(fs.existsSync(${JSON.stringify(gate)})){watcher.close();done.resolve()}await done.promise;`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
    await r.call({ op: "check", command, cwd: f.root, paths: ["src/A"] });
    const call = randomUUID(), args = { command, cwd: f.root }, jobId = `job-${randomUUID()}`;
    assert.deepEqual(await r.emit("tool_call", { toolName: "bash", toolCallId: call, input: args }), []);
    const child = spawn(process.execPath, ["-e", code], { cwd: f.root, stdio: "ignore" });
    disposers.push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    let terminal = false;
    const exited = once(child, "exit").then(() => { terminal = true; });
    Object.defineProperty(r.context, "getAsyncJobSnapshot", { configurable: true, value: () => ({ recent: [{ id: jobId, status: terminal ? cancel ? "cancelled" : "completed" : "running" }] }) });
    Object.defineProperty(r.session, "inspectAsyncJob", { configurable: true, value: () => ({ ...(cancel ? {} : { exitCode: child.exitCode }), output: "" }) });
    await r.emit("tool_result", { toolName: "bash", toolCallId: call, input: args, isError: false,
      details: { async: { jobId } }, content: [{ type: "text", text: "Native job is still running" }] });
    await r.emit("turn_start");
    assert.equal(await (await fetch(running.url)).text(), "owned test service");
    const stopped = await r.emit("session_stop");
    assert.ok(stopped.some(item => item.decision === "block"));
    assert.equal(await (await fetch(running.url)).text(), "owned test service", "Background start/stop admission must not tear down a running verification");
    if (cancel) child.kill("SIGTERM");
    else writeFileSync(gate, "finish");
    await exited;
    await r.emit("turn_start");
    await assert.rejects(fetch(running.url));
    assert.equal((await r.current()).receipts.at(-1)!.outcome, cancel ? "incomplete" : "passed");
  }
}, 25_000);
