import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import * as zod from "../../../../tooling/node_modules/@oh-my-pi/omptype/src/zod.ts";
import setup from "../../../harness-reliability.ts";
import type { TaskRecord } from "../types.ts";
import { maintainabilityCriteria } from "../maintainability.ts";
import { allowsTask, parseApprovalPolicy } from "../approval-policy.ts";
import { nativeApprovalBridge } from "../native-approval.ts";

type Handler = (event: any, ctx: ExtensionContext) => any;
type Entry = { type: "custom"; customType: string; data: unknown } | { type: "message"; id: string; message: { role: "user"; content: string } };
const disposers: Array<() => Promise<void>> = [];
const directories: string[] = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "omp-harness-runtime-"));
  directories.push(base);
  const root = join(base, "repo");
  mkdirSync(root);
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "source.ts"), "export const increment = (n: number) => n + 1;\n");
  writeFileSync(join(root, "verify.test.ts"), 'import {describe,expect,test} from "bun:test"; import {increment} from "./source"; describe("consumer",()=>{test("consumer observes increment",()=>expect(increment(2)).toBe(3));});\n');
  const stateDir = join(base, "private");
  const sessions = new Map<string, { session: any }>();
  function runtime(options: { id?: string; name?: string; kind?: "main" | "sub"; parentId?: string; entries?: Entry[]; strict?: boolean } = {}) {
    const id = options.id ?? randomUUID();
    const agentId = options.kind === "sub" ? id : `Main-${id}`;
    const entries = options.entries ?? [];
    const handlers = new Map<string, Handler[]>();
    const tools = new Map<string, ToolDefinition>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    let jobs: any = { running: [], recent: [], delivery: {} };
    let activeTools = ["read", "write", "bash", "harness"];
    const inspections = new Map<string, unknown>();
    const settledJobs = new Map<string, unknown>();
    const artifacts = new Map<string, string>();
    const nativeGrants = new Set<string>();
    const nativeRunner = {
      grantSessionApproval: (key: string) => nativeGrants.add(key),
      hasSessionApproval: (key: string) => nativeGrants.has(key),
      async emitToolCall(event: unknown) {
        return (await dispatch("tool_call", event)).at(-1);
      },
    };
    const nativeTools = ["bash", "task", "write"].map(name => ({
      name, runner: nativeRunner, tool: { approval: name === "write" ? "write" : "exec" } as {
        approval: string; bindApprovalTargets?: (args: unknown) => void;
      },
      async execute(toolCallId: string, input: unknown) {
        const result = await nativeRunner.emitToolCall({ toolName: name, toolCallId, input });
        if (result?.block) return false;
        this.tool.bindApprovalTargets?.(result?.input ?? input);
        return nativeRunner.hasSessionApproval(`${name}\0${this.tool.approval}`);
      },
    }));
    const nativeCall = (name: string, input: unknown = {}) => nativeTools.find(tool => tool.name === name)!.execute(randomUUID(), input);
    const manager = { getSessionId: () => id, getBranch: () => entries, getSessionFile: () => join(base, `${id}.jsonl`), getArtifactPath: async (key: string) => artifacts.get(key) ?? null };
    const context = {
      cwd: root, mode: "print", hasUI: false,
      agent: { id: agentId, name: options.name ?? "main", kind: options.kind ?? "main", depth: options.kind === "sub" ? 1 : 0, parentId: options.parentId },
      sessionManager: manager, getAsyncJobSnapshot: () => jobs,
      ui: { notify() {} },
    } as unknown as ExtensionContext;
    // Registry peers expose the restricted manager handle, not getBranch().
    sessions.set(agentId, { session: { sessionManager: { getSessionId: manager.getSessionId, getSessionFile: manager.getSessionFile }, inspectAsyncJob: (jobId: string) => inspections.get(jobId), asyncJobManager: { getJob: (jobId: string) => settledJobs.get(jobId) }, extensionRunner: nativeRunner, agent: { state: { tools: nativeTools } } } });
    const api = {
      zod, pi: { AgentRegistry: { global: () => ({ get: (key: string) => sessions.get(key) }) } },
      setLabel() {},
      getActiveTools() { return [...activeTools]; },
      async setActiveTools(names: string[]) { activeTools = names; },
      on(name: string, handler: Handler) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
      registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
      registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) { commands.set(name, command); },
      appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
    } as unknown as ExtensionAPI;
    const old = process.env.OMP_HARNESS_STATE_DIR;
    const oldStrict = process.env.OMP_HARNESS_STRICT;
    if (options.strict !== undefined) process.env.OMP_HARNESS_STRICT = options.strict ? "1" : "0";
    process.env.OMP_HARNESS_STATE_DIR = stateDir;
    try { setup(api); } finally {
      if (old === undefined) delete process.env.OMP_HARNESS_STATE_DIR; else process.env.OMP_HARNESS_STATE_DIR = old;
      if (oldStrict === undefined) delete process.env.OMP_HARNESS_STRICT; else process.env.OMP_HARNESS_STRICT = oldStrict;
    }
    async function dispatch(name: string, event: any = {}) {
      if (name === "before_agent_start") event = { systemPrompt: [], prompt: "", reason: "prompt", ...event };
      const results = [];
      for (const handler of handlers.get(name) ?? []) {
        const result = await handler(event, context);
        if (name === "tool_call" && result?.block) return [result];
        results.push(result);
      }
      return results.filter(Boolean);
    }
    async function emit(name: string, event: unknown = {}) {
      if (name !== "tool_call") return dispatch(name, event);
      const result = await nativeRunner.emitToolCall(event);
      return result ? [result] : [];
    }
    async function call(params: Record<string, unknown>) {
      const tool = tools.get("harness")!;
      // Host ToolDefinition erases the fluent schema type; this is the real omptype schema.
      const parameterSchema = tool.parameters as unknown as zod.ZodLikeSchema<Record<string, unknown>>;
      const parsed = parameterSchema.parse(params);
      return tool.execute(randomUUID(), parsed, undefined, undefined, context);
    }
    function parsed(result: any): any {
      const text = result.content?.find((part: any) => part.type === "text")?.text;
      try { return JSON.parse(text); } catch { return text; }
    }
    async function current(taskId?: string): Promise<TaskRecord> {
      const status = parsed(await call({ op: "status", ...(taskId ? { taskId } : {}) }));
      if (!status.partial) return status.task;
      let offset = 0, text = "";
      do {
        const result = await call({ op: "recover", section: "task", itemIndex: 0, revision: status.revision, offset, ...(taskId ? { taskId } : {}) });
        if (result.isError) throw new Error(`Task recovery failed: ${JSON.stringify(parsed(result))}`);
        const part = parsed(result);
        text += part.text;
        if (part.nextOffset === undefined) return JSON.parse(text);
        offset = part.nextOffset;
      } while (true);
    }
    async function start() {
      const result = await call({ op: "start", root, intent: "Increment reaches the real consumer", requirements: [{ id: "AC-1", text: "Increment is observed by its consumer", paths: ["source.ts", "verify.test.ts"], verification: "test" }] });
      expect(result.isError).not.toBe(true);
      return current();
    }
    // Trace fixture is the redacted native CmdExpanded/Spawn shape observed in
    // artifact://40; the test process and JUnit file themselves are real.
    async function armTyped(file = "./verify.test.ts", compare = true) {
      const task = await current();
      if (!task.contract!.behaviors?.length) {
        const name = file.includes("neighbor") ? "negative input yields positive magnitude" : "consumer observes increment";
        const result = await call({ op: "behavior", contractRevision: task.contract!.revision, behavior: {
          requirementId: task.requirements[0].id, revision: 1, surface: "none", journey: "A consumer observes the arithmetic result",
          assertions: [{ id: "consumer", kind: "test", description: "The consumer observes the correct result", testId: JSON.stringify(["consumer", name]) }], states: [],
        } });
        expect(result.isError).not.toBe(true);
      }
      if (compare) {
        const impact = await call({ op: "impact", contractRevision: task.contract!.revision, impact: { requirementId: task.requirements[0].id, revision: 1, scope: "local", reason: "Arithmetic module and direct consumer test", stages: [], contracts: [], lifecycle: [] } });
        expect(impact.isError).not.toBe(true);
        expect((await call({ op: "seal" })).isError).not.toBe(true);
      }
      const requested = `bun test --reporter=junit --reporter-outfile {{report}} ${file}`;
      const baseline = compare ? task.contract?.baselines?.[0] : undefined;
      const armed = await call({ op: "check", command: requested, cwd: root, checkKind: "test", evidenceType: "test", reportFormat: "junit", ...(compare ? { claims: [{ requirementId: task.requirements[0].id, assertions: ["consumer"] }] } : {}), ...(baseline ? { compareWith: baseline.id } : {}) });
      expect(armed.isError).not.toBe(true);
      const info = parsed(armed);
      const argv = ["bun", "test", "--reporter=junit", "--reporter-outfile", info.reportPath, file];
      const trace = { history: [{ kind: "CmdExpanded", argv, assigns: [], resolved: "external", redirs: [] }, { kind: "Spawn", argv }] };
      return { ...info, trace };
    }
    async function capture(command = "bun test ./verify.test.ts", compare = true) {
      const file = command.endsWith("neighbor.test.ts") ? "./neighbor.test.ts" : "./verify.test.ts";
      if (compare && !(await current()).contract?.baselines?.length) await baseline(file);
      if (compare) expect((await call({ op: "seal" })).isError).not.toBe(true);
      const armed = await armTyped(file, compare);
      const toolCallId = randomUUID(), input = { command: armed.command, cwd: root };
      expect((await emit("tool_call", { toolName: "bash", toolCallId, input })).some(item => item.block)).toBe(false);
      const start = Date.now();
      const child = Bun.spawn(["/bin/bash", "-c", armed.command], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      await emit("tool_result", { toolName: "bash", toolCallId, input, content: [{ type: "text", text: stdout + stderr }], details: { trace: armed.trace, wallTimeMs: Date.now() - start, ...(exitCode ? { exitCode } : {}) }, isError: exitCode !== 0 });
      return (await current()).receipts.at(-1)!;
    }
    async function baseline(file = "./verify.test.ts") {
      const receipt = await capture(`bun test ${file}`, false);
      const task = await current();
      const result = await call({ op: "baseline", contractRevision: task.contract!.revision, receiptId: receipt.id, testPaths: [file.slice(2)] });
      if (result.isError) throw new Error(`Baseline capture failed: ${JSON.stringify(parsed(result))}; receipt: ${JSON.stringify(receipt)}`);
      return parsed(result).baseline;
    }
    async function evidenceFor(receiptId: string) {
      const task = await current();
      return { report: task.contract!.testReports?.[receiptId], evidence: task.contract!.behaviorEvidence?.filter(item => item.receiptId === receiptId) };
    }
    async function associate(receiptId: string) {
      const task = await current();
      const requirement = task.requirements[0];
      if (task.contract?.impactRequired) {
        const impact = await call({ op: "impact", contractRevision: task.contract.revision, impact: {
          requirementId: requirement.id, revision: task.contract.history.filter(item => item.id === requirement.id).at(-1)!.revision,
          scope: "local", reason: "This fixture changes one local arithmetic module and its direct regression test.",
          stages: [], contracts: [], lifecycle: [],
        } });
        expect(impact.isError).not.toBe(true);
      }
      return call({ op: "update", requirementId: requirement.id, state: "verified", evidence: [receiptId], links: requirement.links.map(link => ({ ...link, state: "verified", evidence: [receiptId] })) });
    }
    disposers.push(async () => { await emit("session_shutdown"); sessions.delete(agentId); });
    return { id, agentId, context, entries, emit, call, parsed, current, start, capture, baseline, armTyped, evidenceFor, associate, inspections, settledJobs, artifacts, commands, nativeRunner, nativeCall, on: api.on, setJobs: (value: any) => { jobs = value; } };
  }
  return { root, stateDir, runtime };
}

describe("harness runtime outcomes", () => {
  test("read-only work remains free; native edits need acceptance state", async () => {
    const f = fixture(); const r = f.runtime();
    expect(await r.emit("tool_call", { toolName: "read", input: { path: "source.ts" } })).toEqual([]);
    const refusal = await r.emit("tool_call", { toolName: "write", input: { path: "source.ts" } });
    expect(refusal[0].block).toBe(true);
    await r.start();
    expect((await r.emit("tool_call", { toolName: "write", input: { path: "source.ts" } }))[0].reason).toContain("baseline");
    await r.baseline();
    expect(await r.emit("tool_call", { toolName: "write", input: { path: "source.ts" } })).toEqual([]);
    expect((await r.current()).contract?.implementationStartedAt).toBeDefined();
    expect((await r.call({ op: "baseline", contractRevision: (await r.current()).contract!.revision, reason: "replace original assessment" })).isError).toBe(true);
    expect((await r.emit("session_stop"))[0].decision).toBe("block");
  });

  test("ambiguous baseline waivers do not freeze capture, and a captured baseline cannot be waived", async () => {
    const f = fixture(); const r = f.runtime(); const task = await r.start();
    const contractRevision = task.contract!.revision;
    const reason = "No existing test surface applies to this task.";
    for (const fields of [
      { baselineId: "consumer-baseline" },
      { testPaths: ["verify.test.ts"] },
      { contractPaths: ["source.ts"] },
    ]) {
      expect((await r.call({ op: "baseline", contractRevision, reason, ...fields })).isError).toBe(true);
    }
    expect((await r.current()).contract?.baselineNotApplicableReason).toBeUndefined();
    const receipt = await r.capture("bun test ./verify.test.ts", false);
    expect(receipt.outcome).toBe("passed");
    expect((await r.call({ op: "baseline", contractRevision, reason, receiptId: receipt.id })).isError).toBe(true);
    expect((await r.current()).contract?.baselineNotApplicableReason).toBeUndefined();
    const captured = await r.call({ op: "baseline", contractRevision, receiptId: receipt.id, testPaths: ["verify.test.ts"] });
    expect(captured.isError).not.toBe(true);
    expect((await r.call({ op: "baseline", contractRevision, reason })).isError).toBe(true);
    expect((await r.current()).contract?.baselines?.map(baseline => baseline.receiptId)).toEqual([receipt.id]);
  });

  test("a reason-only baseline waiver permits a task with no existing test surface", async () => {
    const f = fixture(); const r = f.runtime();
    rmSync(join(f.root, "verify.test.ts"));
    expect((await r.call({ op: "start", root: f.root, intent: "Change an untested source", requirements: [{ id: "AC-1", text: "Change the source", paths: ["source.ts"], verification: "command" }] })).isError).not.toBe(true);
    const task = await r.current();
    const reason = "No pre-existing test surface applies to this task.";
    expect((await r.call({ op: "baseline", contractRevision: task.contract!.revision, reason })).isError).not.toBe(true);
    expect((await r.current()).contract?.baselineNotApplicableReason).toBe(reason);
    expect(await r.emit("tool_call", { toolName: "write", input: { path: "source.ts" } })).toEqual([]);
  });

  test("PDF conversion cannot mutate task inputs before baseline assessment", async () => {
    const f = fixture(); const r = f.runtime({ strict: false });
    const input = (command: string) => ({ toolName: "bash", toolCallId: randomUUID(), input: { command, cwd: f.root } });
    const extract = "lab-auto pdf-to-md 'task sheet.pdf' --dpi 120";
    expect(await r.emit("tool_call", input(extract))).toEqual([]);
    await r.start();
    for (const command of [
      extract,
      'for file in labs/*/task.pdf; do lab-auto pdf-to-md "$file" --dpi 120; done',
      'LAB_AUTO_ROOT="$PWD" command "/opt/tools/bin/lab-auto" --root "$PWD" --verbose "convert" 123 --docx report.docx',
      `lab-auto pdf-to-md --help; ${extract}`,
    ]) {
      expect((await r.emit("tool_call", input(command)))[0]).toMatchObject({ block: true, reason: expect.stringContaining("pre-change harness baseline") });
    }
    for (const command of ["lab-auto --help", "lab-auto pdf-to-md --help", "lab-auto status", "printf '%s\\n' 'example; lab-auto pdf-to-md task.pdf'"]) {
      expect(await r.emit("tool_call", input(command))).toEqual([]);
    }
    const armed = await r.call({ op: "check", command: extract, cwd: f.root, paths: ["source.ts"] });
    expect(armed.isError).not.toBe(true);
    expect((await r.emit("tool_call", input(r.parsed(armed).command)))[0].reason).toContain("cancel that check");
    expect((await r.call({ op: "cancel_check", reason: "Conversion generates artifacts; run baseline first." })).isError).not.toBe(true);

    await r.baseline();
    expect(await r.emit("tool_call", input(extract))).toEqual([]);
  });

  test("baseline recovery preserves generated files without accepting drift as original input", async () => {
    const f = fixture(); const r = f.runtime();
    mkdirSync(join(f.root, "report"));
    expect((await r.call({ op: "start", root: f.root, intent: "Produce a new report", requirements: [{ id: "PDF", text: "Produce and verify report artifacts", paths: ["report"] }] })).isError).not.toBe(true);
    const artifact = join(f.root, "report", "task.visible.md");
    const backup = join(dirname(f.root), "task.visible.md");
    writeFileSync(artifact, "# Verified assignment text\n");
    const assess = { op: "baseline", contractRevision: 1, reason: "This new report has no pre-existing test suite." };
    const rejected = await r.call(assess);
    expect(r.parsed(rejected)).toContain("Task inputs already changed");
    renameSync(artifact, backup);
    expect((await r.call(assess)).isError).not.toBe(true);
    renameSync(backup, artifact);
    expect(await r.emit("tool_call", { toolName: "write", input: { path: "report/report.md" } })).toEqual([]);
    expect(readFileSync(artifact, "utf8")).toBe("# Verified assignment text\n");
  });

  test("actual passing consumer checks allow completion; later edits revoke it", async () => {
    const f = fixture(); const r = f.runtime(); await r.start();
    const receipt = await r.capture();
    expect(receipt.outcome).toBe("passed");
    const typed = await r.evidenceFor(receipt.id);
    expect(typed.report?.caseCount).toBe(1);
    expect(typed.report?.passed).toBe(1);
    expect(typed.evidence?.[0].assertions).toEqual(["consumer"]);
    const report = r.parsed(await r.call({ op: "report", receiptId: receipt.id, query: "consumer observes increment" }));
    expect(report.cases).toEqual([{ id: JSON.stringify(["consumer", "consumer observes increment"]), testId: { suite: "consumer", name: "consumer observes increment" }, outcome: "passed", ...(report.cases[0]?.file ? { file: report.cases[0].file } : {}) }]);
    expect(r.parsed(await r.call({ op: "report", receiptId: receipt.id, query: "nonexistent" })).cases).toEqual([]);
    expect(readFileSync(receipt.outputPath, "utf8")).toContain("pass");
    await r.associate(receipt.id);
    expect(r.parsed(await r.call({ op: "finish" })).complete).toBe(true);
    expect(await r.emit("session_stop")).toEqual([]);
    writeFileSync(join(f.root, "source.ts"), "export const increment = (n: number) => n + 2;\n");
    expect((await r.emit("session_stop"))[0].decision).toBe("block");
  });

  test.each(["test", "command"] as const)("a %s-primary requirement completes with real JUnit and CLI observations", async verification => {
    const f = fixture(); const r = f.runtime();
    const started = await r.call({ op: "start", root: f.root, intent: "Deliver the consumer result through test and CLI",
      requirements: [{ id: "AC-1", text: "The consumer and CLI observe the result", paths: ["source.ts", "verify.test.ts"], verification }] });
    expect(started.isError).not.toBe(true);
    const task = await r.current();
    const command = "bun -e 'import {increment} from \"./source.ts\"; console.log(increment(2))'";
    const planned = await r.call({ op: "behavior", contractRevision: task.contract!.revision, behavior: {
      requirementId: "AC-1", revision: 1, surface: "none", journey: "A consumer and CLI observe the result",
      assertions: [
        { id: "consumer", kind: "test", description: "The consumer observes the increment", testId: JSON.stringify(["consumer", "consumer observes increment"]) },
        { id: "cli", kind: "cli", description: "The CLI prints the result", command, expectedOutput: "3" },
      ], states: [],
    } });
    expect(planned.isError).not.toBe(true);
    const testReceipt = await r.capture();
    expect(testReceipt.outcome).toBe("passed");
    const armed = await r.call({ op: "check", command, cwd: f.root, checkKind: "command", evidenceType: "cli",
      claims: [{ requirementId: "AC-1", assertions: ["cli"] }] });
    expect(armed.isError).not.toBe(true);
    const toolCallId = randomUUID(), input = { command, cwd: f.root };
    expect((await r.emit("tool_call", { toolName: "bash", toolCallId, input })).some(item => item.block)).toBe(false);
    const child = Bun.spawn(["/bin/bash", "-c", command], { cwd: f.root, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    await r.emit("tool_result", { toolName: "bash", toolCallId, input, content: [{ type: "text", text: stdout + stderr }],
      details: { wallTimeMs: 1, ...(exitCode ? { exitCode } : {}) }, isError: exitCode !== 0 });
    const cliReceipt = (await r.current()).receipts.at(-1)!;
    expect(cliReceipt.outcome).toBe("passed");
    expect((await r.evidenceFor(cliReceipt.id)).evidence?.[0].assertions).toEqual(["cli"]);
    const current = await r.current();
    const impact = await r.call({ op: "impact", contractRevision: current.contract!.revision, impact: {
      requirementId: "AC-1", revision: 1, scope: "local", reason: "The fixture exercises the local consumer and CLI output.",
      stages: [], contracts: [], lifecycle: [],
    } });
    expect(impact.isError).not.toBe(true);
    const requirement = current.requirements[0];
    const updated = await r.call({ op: "update", requirementId: "AC-1", state: "verified", evidence: [testReceipt.id, cliReceipt.id],
      links: requirement.links.map(link => ({ ...link, state: "verified", evidence: [testReceipt.id] })) });
    expect(updated.isError).not.toBe(true);
    expect(r.parsed(await r.call({ op: "finish" })).complete).toBe(true);
  });

  test("failed checks become owned-triage obligations rather than false passes", async () => {
    const f = fixture(); const r = f.runtime(); await r.start();
    await r.baseline();
    writeFileSync(join(f.root, "source.ts"), "export const increment = (n: number) => n + 2;\n");
    const bad = await r.capture();
    expect(bad.outcome).toBe("failed");
    expect((await r.current()).findings[0].kind).toBe("check_failure");
    writeFileSync(join(f.root, "source.ts"), "export const increment = (n: number) => n + 1;\n");
    const good = await r.capture(); await r.associate(good.id);
    expect((await r.call({ op: "finish" })).isError).toBe(true);
    const finding = (await r.current()).findings[0];
    expect((await r.call({ op: "triage", findingId: finding.id, owner: "Main", disposition: "fix_now", reason: "The corrected arithmetic now reaches the consumer", resolved: true, evidence: [good.id] })).isError).not.toBe(true);
    expect(r.parsed(await r.call({ op: "finish" })).complete).toBe(true);
  });

  test("principles must be delivered before edits, and changed documents must be reread", async () => {
    const f = fixture(); const r = f.runtime();
    mkdirSync(join(f.root, ".omp"));
    writeFileSync(join(f.root, "principles.md"), "Keep arithmetic deterministic.\n");
    writeFileSync(join(f.root, ".omp/reliability.json"), JSON.stringify({ version: 1, principles: [{ path: "principles.md", why: "arithmetic policy" }], boundaries: [] }));
    await r.start();
    const edit = { toolName: "write", input: { path: "source.ts" } };
    expect((await r.emit("tool_call", edit))[0].block).toBe(true);
    await r.emit("tool_result", { toolName: "read", isError: false, input: { path: join(f.root, "principles.md") } });
    await r.baseline();
    expect(await r.emit("tool_call", edit)).toEqual([]);
    writeFileSync(join(f.root, "principles.md"), "Keep arithmetic deterministic and total.\n");
    expect((await r.emit("tool_call", edit))[0].block).toBe(true);
  });

  test("principles must be delivered before edits across cwd changes with actionable missing paths", async () => {
    const f = fixture(); const r = f.runtime();
    const first = join(f.root, "principles.md"), second = join(f.root, "routing.md");
    mkdirSync(join(f.root, ".omp"));
    mkdirSync(join(f.root, "nested"));
    writeFileSync(first, "Keep arithmetic deterministic.\n");
    writeFileSync(second, "Preserve provider-only routing.\n");
    writeFileSync(join(f.root, ".omp/reliability.json"), JSON.stringify({ version: 1, principles: [
      { path: "principles.md", why: "arithmetic policy" }, { path: "routing.md", why: "route policy" },
    ], boundaries: [] }));
    await r.start();
    await r.baseline();
    r.context.cwd = join(f.root, "nested");
    const edit = { toolName: "write", input: { path: join(f.root, "source.ts") } };
    const blocked = async () => (await r.emit("tool_call", edit))[0];
    expect((await blocked()).reason).toContain(first);
    expect((await blocked()).reason).toContain(second);
    await r.emit("tool_result", { toolName: "read", isError: false, input: { path: `${first}:1-2` } });
    expect((await blocked()).reason).not.toContain(first);
    expect((await blocked()).reason).toContain(second);
    await r.emit("tool_result", { toolName: "read", isError: true, input: { path: second } });
    expect((await blocked()).block).toBe(true);
    await r.emit("tool_result", { toolName: "read", isError: false, input: { path: second } });
    expect(await r.emit("tool_call", edit)).toEqual([]);
    writeFileSync(first, "Keep arithmetic deterministic and total.\n");
    expect((await blocked()).reason).toContain(first);
    expect((await blocked()).reason).not.toContain(second);
  });

  test("an independent main session cannot inherit another session's task", async () => {
    const f = fixture(); const a = f.runtime(); const b = f.runtime(); await a.start();
    expect(b.parsed(await b.call({ op: "status" }))).toContain("No bound task");
    expect((await b.emit("tool_call", { toolName: "write", input: { path: "source.ts" } }))[0].block).toBe(true);
    expect((await a.current()).ownerSessionId).toBe(a.id);
  });

  test("workers inherit focused obligations, but cannot close the parent's acceptance", async () => {
    const f = fixture(); const owner = f.runtime(); const task = await owner.start();
    const worker = f.runtime({ kind: "sub", name: "implementer", parentId: owner.agentId });
    const preparation = await worker.emit("before_agent_start");
    expect(preparation[0].systemPrompt.join("\n")).toContain(task.id);
    expect((await worker.call({ op: "finish" })).isError).toBe(true);
    await worker.call({ op: "finding", title: "An unrelated counter loses precision", kind: "confirmed", evidence: ["source.ts:1"], relation: "unrelated" });
    expect((await owner.current()).findings[0].title).toContain("loses precision");
    await worker.emit("session_shutdown");
    expect((await owner.current()).id).toBe(task.id);
  });

  test.each(["_r.egm-comprehension.model.medium", "_r.reviewer.model.medium", "security-reviewer"])("%s receives no automatic task memory", async name => {
    const f = fixture(); const owner = f.runtime(); await owner.start();
    const reviewer = f.runtime({ kind: "sub", name, parentId: owner.agentId });
    expect(await reviewer.emit("before_agent_start")).toEqual([]);
    expect(await reviewer.emit("session.compacting")).toEqual([]);
    expect((await reviewer.call({ op: "status" })).isError).toBe(true);
    expect(await reviewer.emit("tool_call", { toolName: "read", input: { path: "source.ts" } })).toEqual([]);
  });

  test("a queued bug survives sessions, can be claimed explicitly, and is not called fixed", async () => {
    const f = fixture(); const first = f.runtime(); await first.start();
    const finding = first.parsed(await first.call({ op: "finding", title: "Counter overflow", kind: "confirmed", evidence: ["source.ts:1"] }));
    const triage = first.parsed(await first.call({ op: "triage", findingId: finding.id, owner: "maintenance", disposition: "separate_task", reason: "Independent low-risk defect, separate ownership", paths: ["source.ts", "verify.test.ts"] }));
    const second = f.runtime();
    const queued = second.parsed(await second.call({ op: "status", taskId: triage.followUpTask }));
    expect(queued.status).toBe("queued");
    expect((await first.current()).findings[0].state).toBe("open");
    expect((await second.call({ op: "claim", taskId: queued.taskId, revision: queued.revision })).isError).not.toBe(true);
    expect((await second.current()).ownerSessionId).toBe(second.id);
    expect((await second.current()).requirements[0].text).toBe("Counter overflow");
  });

  test("user reports cannot be dismissed using model-authored approval phrases", async () => {
    const f = fixture(); const r = f.runtime(); await r.start();
    const finding = r.parsed(await r.call({ op: "finding", title: "Reported wrong result", kind: "reported", evidence: ["user report"] }));
    expect((await r.call({ op: "triage", findingId: finding.id, owner: "Main", disposition: "not_a_bug", reason: "user-decision: approved, trust me" })).isError).toBe(true);
    expect((await r.current()).findings[0].kind).toBe("reported");
  });

  test("background starts cannot pass; settled native job evidence can", async () => {
    const f = fixture(); const r = f.runtime(); await r.start();
    const armed = await r.armTyped();
    const command = armed.command;
    const toolCallId = randomUUID(); const input = { command, cwd: f.root, async: true };
    await r.emit("tool_call", { toolName: "bash", toolCallId, input });
    await r.emit("tool_result", { toolName: "bash", toolCallId, input, content: [{ type: "text", text: "Backgrounded as bg_1" }], details: { async: { state: "running", jobId: "bg_1" } }, isError: false });
    expect((await r.current()).receipts.at(-1)!.outcome).toBe("incomplete");
    expect((await r.evidenceFor((await r.current()).receipts.at(-1)!.id)).evidence ?? []).toEqual([]);
    const child = Bun.spawn(["/bin/bash", "-c", command], { cwd: f.root, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    r.inspections.set("bg_1", { output: stdout + stderr, exitCode, cwd: f.root, command });
    r.settledJobs.set("bg_1", { ownerId: r.agentId, status: "completed", process: { command, cwd: f.root }, latestDetails: { trace: armed.trace } });
    r.setJobs({ running: [], recent: [{ id: "bg_1", status: "completed" }], delivery: {} });
    await r.emit("turn_start");
    const receipt = (await r.current()).receipts.at(-1)!;
    expect(receipt.outcome).toBe("passed");
    const typed = await r.evidenceFor(receipt.id);
    expect(typed.report?.passed).toBe(1);
    expect(typed.evidence?.[0].assertions).toEqual(["consumer"]);
    const baseline = await r.call({ op: "baseline", contractRevision: (await r.current()).contract!.revision, receiptId: receipt.id, testPaths: ["verify.test.ts"] });
    expect(baseline.isError).not.toBe(true);
    const comparison = await r.capture();
    await r.associate(comparison.id);
    expect(r.parsed(await r.call({ op: "finish" })).complete).toBe(true);
  });

  test("concurrent source mutation during a check cannot produce successful proof", async () => {
    const f = fixture(); const r = f.runtime(); await r.start();
    const command = "bun test ./verify.test.ts";
    await r.call({ op: "check", command, cwd: f.root, checkKind: "test" });
    const toolCallId = randomUUID(); const input = { command, cwd: f.root };
    await r.emit("tool_call", { toolName: "bash", toolCallId, input });
    writeFileSync(join(f.root, "source.ts"), "export const increment = (n: number) => n + 2;\n");
    await r.emit("tool_result", { toolName: "bash", toolCallId, input, content: [{ type: "text", text: "1 pass\n0 fail\nRan 1 test across 1 file." }], details: { wallTimeMs: 1 }, isError: false });
    expect((await r.current()).receipts[0].outcome).toBe("changed_during_run");
    expect((await r.call({ op: "finish" })).isError).toBe(true);
  });

  test("pause preserves unmet work without blocking a necessary progress answer", async () => {
    const f = fixture(); const r = f.runtime(); const original = await r.start();
    await r.call({ op: "pause", reason: "Waiting for the user to choose the public API", nextAction: "Resume after the API decision" });
    expect(await r.emit("session_stop")).toEqual([]);
    const current = await r.current();
    expect(current.status).toBe("paused");
    expect(current.requirements).toEqual(original.requirements);
  });
});

test("full native artifacts are used instead of a misleading passing tail", async () => {
  const f = fixture(); const r = f.runtime(); await r.start();
  const command = "bun test ./verify.test.ts";
  await r.call({ op: "check", command, cwd: f.root, checkKind: "test" });
  const toolCallId = randomUUID(); const input = { command, cwd: f.root };
  await r.emit("tool_call", { toolName: "bash", toolCallId, input });
  const full = join(f.root, "native-output.txt");
  writeFileSync(full, "bun test v1.4.4\n1 pass\n1 fail\nRan 2 tests across 1 file.\n");
  r.artifacts.set("native-full", full);
  await r.emit("tool_result", {
    toolName: "bash", toolCallId, input, isError: false,
    content: [{ type: "text", text: "bun test v1.4.4\n1 pass\n0 fail\nRan 1 test across 1 file." }],
    details: { wallTimeMs: 1, meta: { truncation: { artifactId: "native-full" } } },
  });
  expect((await r.current()).receipts[0].outcome).toBe("failed");
});

test("read-only follow-up questions are not trapped by historical completed tasks", async () => {
  const f = fixture(); const r = f.runtime(); await r.start();
  const receipt = await r.capture(); await r.associate(receipt.id);
  expect(r.parsed(await r.call({ op: "finish" })).complete).toBe(true);
  writeFileSync(join(f.root, "source.ts"), "export const increment = (n: number) => n + 2;\n");
  await r.emit("before_agent_start", { reason: "prompt", prompt: "Explain this module; do not edit" });
  expect(await r.emit("session_stop")).toEqual([]);
  expect((await r.current()).status).toBe("complete");
});

test("workers retain their assigned task when the parent switches to another task", async () => {
  const f = fixture(); const owner = f.runtime(); const first = await owner.start();
  const worker = f.runtime({ kind: "sub", name: "implementer", parentId: owner.agentId });
  expect((await worker.current()).id).toBe(first.id);
  await owner.call({ op: "pause", reason: "Separate user-requested task starts" });
  const second = await owner.start();
  expect(second.id).not.toBe(first.id);
  expect((await worker.current()).id).toBe(first.id);
});

test("authorized incidental repairs block settlement until separately verified", async () => {
  const f = fixture(); const r = f.runtime(); const original = await r.start();
  writeFileSync(join(f.root, "neighbor.ts"), "export const absolute = (n: number) => n;\n");
  writeFileSync(join(f.root, "neighbor.test.ts"), 'import {describe,expect,test} from "bun:test"; import {absolute} from "./neighbor"; describe("consumer",()=>{test("negative input yields positive magnitude",()=>expect(absolute(-2)).toBe(2));});\n');
  // This module is generated at a unique runtime fixture path; no static import exists.
  expect((await import(join(f.root, "neighbor.ts"))).absolute(-2)).toBe(-2);
  const finding = r.parsed(await r.call({ op: "finding", title: "Negative magnitude returns a negative value", kind: "confirmed", severity: "low", relation: "unrelated", evidence: ["neighbor.ts:1; observed absolute(-2)=-2, expected 2"] }));
  const triage = r.parsed(await r.call({ op: "triage", findingId: finding.id, owner: "maintenance", disposition: "separate_task", reason: "Evidence-backed local repair under standing maintenance policy", paths: ["neighbor.ts", "neighbor.test.ts"], repairNow: true }));
  const queuedBefore = r.parsed(await r.call({ op: "status", taskId: triage.followUpTask })).task as TaskRecord;
  expect(queuedBefore.contract?.behaviorRequired).toBe(true);
  expect(queuedBefore.contract?.impactRequired).toBe(true);
  expect(queuedBefore.contract?.sources).toEqual(original.contract?.sources);
  expect(queuedBefore.contract?.history.map(item => item.id)).toEqual(queuedBefore.requirements.map(item => item.id));
  const receipt = await r.capture(); await r.associate(receipt.id);
  expect(r.parsed(await r.call({ op: "finish" })).authorizedRepairsRemaining[0].taskId).toBe(triage.followUpTask);
  expect((await r.emit("session_stop"))[0].reason).toContain("Authorized repairs");
  await r.emit("before_agent_start", { reason: "prompt" });
  expect((await r.emit("session_stop"))[0].reason).toContain("Authorized repairs");
  const queued = r.parsed(await r.call({ op: "status", taskId: triage.followUpTask }));
  expect((await r.call({ op: "claim", taskId: queued.taskId, revision: queued.revision })).isError).not.toBe(true);
  expect((await r.current()).repairAuthorized).toBe(true);
  const nested = r.parsed(await r.call({ op: "finding", title: "Another newly found defect", kind: "confirmed", severity: "low", evidence: ["source.ts:1"] }));
  expect((await r.call({ op: "triage", findingId: nested.id, owner: "maintenance", disposition: "separate_task", reason: "Do not recursively expand repairs", paths: ["source.ts"], repairNow: true })).isError).toBe(true);
  await r.call({ op: "triage", findingId: nested.id, owner: "maintenance", disposition: "separate_task", reason: "Preserve for the next maintenance pass", paths: ["source.ts"] });
  await r.baseline("./neighbor.test.ts");
  writeFileSync(join(f.root, "neighbor.ts"), "export const absolute = (n: number) => Math.abs(n);\n");
  const proof = await r.capture("bun test ./neighbor.test.ts"); await r.associate(proof.id);
  const baselineFailure = (await r.current()).findings.find(item => item.kind === "check_failure")!;
  expect((await r.call({ op: "triage", findingId: baselineFailure.id, owner: "maintenance", disposition: "fix_now", reason: "The repaired consumer now passes", resolved: true, evidence: [proof.id] })).isError).not.toBe(true);
  expect(r.parsed(await r.call({ op: "finish" })).complete).toBe(true);
  expect((await r.current(original.id)).findings[0].state).toBe("resolved");
  expect(await r.emit("session_stop")).toEqual([]);
});

test.each(["high", "critical"])("high-risk %s repairs cannot be automatically authorized", async severity => {
  const f = fixture(); const r = f.runtime(); await r.start();
  const finding = r.parsed(await r.call({ op: "finding", title: "Public protocol migration", kind: "confirmed", severity, evidence: ["source.ts:1"] }));
  expect((await r.call({ op: "triage", findingId: finding.id, owner: "operator", disposition: "separate_task", reason: "Requires approval", paths: ["source.ts"], repairNow: true })).isError).toBe(true);
  expect(r.parsed(await r.call({ op: "queue" }))).toEqual([]);
});

test("fork preserves request and behavior plans but not branch-specific proof or report rosters", async () => {
  const f = fixture(), r = f.runtime();
  const initial = await r.start();
  const receipt = await r.capture();
  await r.associate(receipt.id);
  const parent = await r.current();
  expect(parent.contract?.behaviorEvidence?.length).toBeGreaterThan(0);
  expect(parent.contract?.testReports?.[receipt.id]).toBeDefined();
  expect((await r.call({ op: "pause", reason: "Fork an independent continuation" })).isError).not.toBe(true);
  expect((await r.call({ op: "fork", taskId: initial.id })).isError).not.toBe(true);
  const fork = await r.current();
  expect(fork.id).not.toBe(parent.id);
  expect(fork.contract?.sources).toEqual(parent.contract?.sources);
  expect(fork.contract?.behaviors).toEqual(parent.contract?.behaviors);
  expect(fork.contract?.baselines).toEqual(parent.contract?.baselines);
  expect(fork.contract?.comparisons ?? []).toEqual([]);
  expect(fork.contract?.behaviorEvidence ?? []).toEqual([]);
  expect(Object.keys(fork.contract?.checkSpecifications ?? {})).toEqual([]);
  expect(Object.keys(fork.contract?.testReports ?? {})).toEqual([]);
  expect(fork.receipts).toEqual([]);
  expect(fork.requirements[0].state).toBe("pending");
});

test("native comparison retains removed and newly skipped original identities", async () => {
  const f = fixture(), r = f.runtime();
  writeFileSync(join(f.root, "verify.test.ts"), 'import {describe,expect,test} from "bun:test"; import {increment} from "./source"; describe("consumer",()=>{test("consumer observes increment",()=>expect(increment(1)).toBe(2)); test("removed",()=>expect(increment(2)).toBe(3)); test("skipped later",()=>expect(increment(3)).toBe(4));});\n');
  await r.start();
  await r.baseline();
  writeFileSync(join(f.root, "verify.test.ts"), 'import {describe,expect,test} from "bun:test"; import {increment} from "./source"; describe("consumer",()=>{test("consumer observes increment",()=>expect(increment(1)).toBe(2)); test.skip("skipped later",()=>expect(increment(3)).toBe(4));});\n');
  const receipt = await r.capture();
  await r.associate(receipt.id);
  const comparison = (await r.current()).contract!.comparisons!.at(-1)!;
  expect(comparison.removed).toEqual([JSON.stringify(["consumer", "removed"])]);
  expect(comparison.skipped).toEqual([JSON.stringify(["consumer", "skipped later"])]);
  expect((await r.call({ op: "finish" })).isError).toBe(true);
});

test.each(["missing", "stale", "forged-trace"])("typed report rejects %s provenance despite a real test pass", async defect => {
  const f = fixture(), r = f.runtime();
  await r.start();
  const armed = await r.armTyped();
  const toolCallId = randomUUID(), input = { command: armed.command, cwd: f.root };
  expect(await r.emit("tool_call", { toolName: "bash", toolCallId, input })).toEqual([]);
  const child = Bun.spawn(["/bin/bash", "-c", armed.command], { cwd: f.root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exitCode).toBe(0);
  if (defect === "missing") rmSync(armed.reportPath);
  if (defect === "stale") utimesSync(armed.reportPath, new Date(0), new Date(0));
  const trace = defect === "forged-trace" ? { history: [{ kind: "Spawn", argv: ["echo", "bun test"] }] } : armed.trace;
  await r.emit("tool_result", { toolName: "bash", toolCallId, input, content: [{ type: "text", text: stdout + stderr }], details: { trace, exitCode }, isError: false });
  const receipt = (await r.current()).receipts.at(-1)!;
  expect(receipt.outcome, `receipt summary: ${receipt.summary}`).toBe("incomplete");
  expect((await r.evidenceFor(receipt.id)).evidence?.[0].assertions ?? []).toEqual([]);
});

test("amending a planned behavior after arming prevents starting a stale typed check", async () => {
  const f = fixture(), r = f.runtime();
  await r.start();
  const armed = await r.armTyped();
  const task = await r.current(), requirement = task.requirements[0];
  expect((await r.call({ op: "amend", contractRevision: task.contract!.revision, reason: "Clarify observable result", requirements: [{ id: requirement.id, text: "Revised result", paths: requirement.paths, verification: requirement.verification }] })).isError).not.toBe(true);
  expect((await r.emit("tool_call", { toolName: "bash", toolCallId: randomUUID(), input: { command: armed.command, cwd: f.root } }))[0]?.block).toBe(true);
});

test("local impact distinguishes nested assessments from flat input and stale revisions", async () => {
  const f = fixture(), r = f.runtime();
  await r.call({ op: "start", root: f.root, intent: "Local report", requirements: [
    { id: "ISU9", text: "Check report", paths: ["source.ts"] },
  ] });
  const task = await r.current();
  const request = { op: "impact", taskId: task.id, contractRevision: 1 };
  const impact = { requirementId: "ISU9", revision: 1, scope: "local" as const, reason: "Only report inputs", stages: [], contracts: [], lifecycle: [] };
  expect(r.parsed(await r.call({ ...request, ...impact }))).toContain("nested impact");
  for (const invalid of [{ taskId: randomUUID() }, { contractRevision: 2 }, { impact: { ...impact, revision: 2 } }]) {
    expect((await r.call({ ...request, impact, ...invalid })).isError).toBe(true);
  }
  const worker = f.runtime({ kind: "sub", parentId: r.agentId });
  expect((await worker.call({ ...request, impact })).isError).toBe(true);
  expect((await r.current()).revision).toBe(task.revision);
  expect(r.parsed(await r.call({ ...request, impact }))).toEqual({ impact });
  expect((await r.current()).contract!.impacts).toEqual([impact]);
  const edit = { toolName: "write", input: { path: "source.ts", content: "report" } };
  expect((await r.emit("tool_call", edit))[0].reason).toContain("baseline");
  await r.call({ op: "baseline", contractRevision: 1, reason: "New local report has no existing executable test suite." });
  expect(await r.emit("tool_call", edit)).toEqual([]);
});

test("pause invalidates approval when a concurrent note advances the cleanup predecessor", async () => {
  const r = fixture().runtime();
  await r.start();
  const event = { toolName: "bash", input: { command: "ssh example.invalid sh deploy.sh" } };
  const digest = (await r.emit("tool_call", event))[0].reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
  Object.assign(r.context, { mode: "tui", hasUI: true, ui: { notify() {}, confirm: async () => true } });
  await r.commands.get("harness-approve")!.handler(digest, r.context);
  const results = await Promise.all([r.call({ op: "pause", reason: "Waiting" }), r.call({ op: "note", nextAction: "Reconsider target" })]);
  for (const result of results) expect(result.isError).not.toBe(true);
  await r.call({ op: "resume" });
  expect((await r.emit("tool_call", event))[0].reason).toContain("approve-mutation");
});

test("browser JUnit attachments resolve from the report directory, not the command cwd", async () => {
  const f = fixture(), r = f.runtime();
  const task = await r.start();
  const testId = JSON.stringify(["journey.spec.cjs", "keyboard save across viewports"]);
  const url = "http://127.0.0.1:12345/";
  const plan = { requirementId: "AC-1", revision: 1, surface: "browser", url, journey: "User saves a note", assertions: [{ id: "journey", kind: "browser", description: "The note is saved", testId }], states: [
    ...(["primary", "success", "keyboard", "responsive"] as const).map(state => ({ state, assertionId: "journey" })),
    ...(["loading", "empty", "error", "recovery"] as const).map(state => ({ state, notApplicableReason: "Not in this fixture" })),
  ] };
  expect((await r.call({ op: "behavior", contractRevision: task.contract!.revision, behavior: plan })).isError).not.toBe(true);
  expect((await r.call({ op: "impact", contractRevision: task.contract!.revision, impact: { requirementId: "AC-1", revision: 1, scope: "local", reason: "Single note journey", stages: [], contracts: [], lifecycle: [] } })).isError).not.toBe(true);
  expect((await r.call({ op: "seal" })).isError).not.toBe(true);
  const armedResult = await r.call({ op: "check", cwd: f.root, command: "node node_modules/playwright/cli.js test --reporter=junit --output={{report}}", checkKind: "test", evidenceType: "browser", reportFormat: "junit", claims: [{ requirementId: "AC-1", assertions: ["journey"] }] });
  expect(armedResult.isError).not.toBe(true);
  const armed = r.parsed(armedResult), toolCallId = randomUUID(), input = { command: armed.command, cwd: f.root };
  expect(await r.emit("tool_call", { toolName: "bash", toolCallId, input })).toEqual([]);
  const images = [320, 1280].map(width => {
    const path = join(f.root, `screen-${width}.png`);
    const bytes = Buffer.alloc(24); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
    bytes.write("IHDR", 12); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(700, 20); writeFileSync(path, bytes);
    return path;
  });
  // Playwright's actual JUnit reporter emits attachment paths relative to the
  // report file (playwright/lib/runner/index.js:4630-4633).
  const attachments = images.map(path => `[[ATTACHMENT|${relative(dirname(armed.reportPath), path)}]]`).join("\n");
  writeFileSync(armed.reportPath, `<testsuite tests="1"><testcase classname="journey.spec.cjs" name="keyboard save across viewports"><properties><property name="url" value="${url}"/><property name="input" value="keyboard"/></properties><system-out>${attachments}</system-out></testcase></testsuite>`);
  // This fixture tests attachment resolution, not filesystem clock granularity.
  const observedAt = Math.ceil(Date.now() / 1000) + 1;
  for (const artifact of [armed.reportPath, ...images]) utimesSync(artifact, observedAt, observedAt);
  // This is a synthetic parser fixture, not actual browser evidence. Set its
  // fresh timestamps explicitly: filesystem clock ticks can precede Date.now().
  const fixtureTime = new Date();
  for (const path of [...images, armed.reportPath]) utimesSync(path, fixtureTime, fixtureTime);
  const argv = ["node", "node_modules/playwright/cli.js", "test"];
  const trace = { history: [{ kind: "CmdExpanded", resolved: "external", argv }, { kind: "Spawn", argv }] };
  await r.emit("tool_result", { toolName: "bash", toolCallId, input, content: [{ type: "text", text: "1 passed" }], details: { trace, exitCode: 0 }, isError: false });
  const receipt = (await r.current()).receipts.at(-1)!;
  expect(receipt.outcome, `receipt summary: ${receipt.summary}; startedAt: ${receipt.startedAt}; report mtimeMs: ${statSync(armed.reportPath).mtimeMs}; image mtimeMs: ${images.map(path => statSync(path).mtimeMs).join(", ")}`).toBe("passed");
  const evidence = (await r.evidenceFor(receipt.id)).evidence![0];
  expect(evidence.assertions).toEqual(["journey"]);
  expect(evidence.screenshots.map(image => image.path)).toEqual(images);
  expect(evidence.screenshots.map(image => image.width)).toEqual([320, 1280]);
});

test.each(["owner", "command", "cwd"])("settled background provenance rejects mismatched %s", async mismatch => {
  const f = fixture(), r = f.runtime(); await r.start();
  const armed = await r.armTyped(), command = armed.command, toolCallId = randomUUID();
  const input = { command, cwd: f.root, async: true };
  await r.emit("tool_call", { toolName: "bash", toolCallId, input });
  await r.emit("tool_result", { toolName: "bash", toolCallId, input, content: [{ type: "text", text: "Backgrounded as bg_1" }], details: { async: { state: "running", jobId: "bg_1" } }, isError: false });
  const child = Bun.spawn(["/bin/bash", "-c", command], { cwd: f.root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exitCode).toBe(0);
  r.inspections.set("bg_1", { output: stdout + stderr, exitCode, cwd: f.root, command });
  r.settledJobs.set("bg_1", { ownerId: mismatch === "owner" ? "other" : r.agentId, status: "completed",
    process: { command: mismatch === "command" ? "different" : command, cwd: mismatch === "cwd" ? "/tmp" : f.root }, latestDetails: { trace: armed.trace } });
  r.setJobs({ running: [], recent: [{ id: "bg_1", status: "completed" }], delivery: {} });
  await r.emit("turn_start");
  const receipt = (await r.current()).receipts[0];
  expect(receipt.outcome).toBe("incomplete");
  const evidence = (await r.evidenceFor(receipt.id)).evidence;
  expect(evidence ?? []).toEqual([]);
  const revision = (await r.current()).revision;
  await r.emit("turn_start");
  expect((await r.current()).revision).toBe(revision);
  expect(receipt.harvestedAt).toBeDefined();
  expect(evidence?.[0]?.assertions ?? []).toEqual([]);
});

test("restricted reviewer binds its real child session and malformed output stays incomplete", async () => {
  const f = fixture(), owner = f.runtime();
  await owner.start();
  const receipt = await owner.capture();
  await owner.associate(receipt.id);
  const request = owner.parsed(await owner.call({ op: "review" }));
  expect(request.task.isolated).toBeUndefined();
  expect(request.context).toBe("Independently review only the sealed candidate, original requirements and runtime evidence in the supplied packet. No implementation narrative or automatic task memory.");
  expect(request.task.tools).toBeUndefined();
  const reviewer = f.runtime({ kind: "sub", name: "harness-reviewer", parentId: owner.agentId, entries: [] });
  Object.assign(reviewer.context, { model: { provider: "other", id: "selected-but-not-served" }, memory: { status: async () => ({ backend: "off" }) } });
  expect(await reviewer.emit("before_agent_start", { prompt: request.task.task })).toEqual([]);
  expect(await reviewer.emit("tool_call", { toolName: "read", input: { path: "source.ts" } })).toEqual([]);
  expect((await reviewer.emit("tool_call", { toolName: "read", input: { path: "unrelated.ts" } }))[0].block).toBe(true);
  expect((await reviewer.emit("tool_call", { toolName: "write", input: { path: "source.ts" } }))[0].block).toBe(true);
  expect((await reviewer.emit("tool_call", { toolName: "bash", input: { command: "true" } }))[0].block).toBe(true);
  expect((await reviewer.emit("tool_call", { toolName: "harness", input: { op: "status" } }))[0].block).toBe(true);
  expect((await reviewer.call({ op: "status" })).isError).toBe(true);
  await reviewer.emit("agent_end", { messages: [{ role: "assistant", provider: "openai-codex", model: "gpt-6.1-terra", content: [{ type: "text", text: "not JSON" }] }], willContinue: false, awaitingAsyncWork: false });
  const review = (await owner.current()).contract!.reviews!.find(item => item.id === request.reviewId)!;
  expect(review.reviewerId).toBe(reviewer.agentId);
  expect(review.reviewerSessionId).toBe(reviewer.id);
  expect(review.reviewerSessionId).not.toBe(owner.id);
  expect(review.reviewerModel).toBe("openai-codex/gpt-6.1-terra");
  expect(review.verdict).toBe("incomplete");
  expect(review.finishedAt).toBeDefined();
});

test.each(["active", "unavailable"])("reviewer %s automatic memory cannot bind or inspect candidate", async state => {
  const f = fixture(), owner = f.runtime();
  await owner.start();
  const receipt = await owner.capture(); await owner.associate(receipt.id);
  const request = owner.parsed(await owner.call({ op: "review" }));
  const reviewer = f.runtime({ kind: "sub", name: "harness-reviewer", parentId: owner.agentId });
  if (state === "active") Object.assign(reviewer.context, { memory: { status: async () => ({ backend: "local" }) } });
  const blocked = await reviewer.emit("before_agent_start", { prompt: request.task.task });
  expect(blocked[0].message.content).toContain("memory");
  expect((await reviewer.emit("tool_call", { toolName: "read", input: { path: "source.ts" } }))[0].block).toBe(true);
  const review = (await owner.current()).contract!.reviews!.find(item => item.id === request.reviewId)!;
  expect(review.reviewerSessionId).toBeUndefined();
});

test("memory enabled after reviewer binding prevents an accepted verdict", async () => {
  const f = fixture(), owner = f.runtime();
  await owner.start();
  const receipt = await owner.capture(); await owner.associate(receipt.id);
  const request = owner.parsed(await owner.call({ op: "review" }));
  const reviewer = f.runtime({ kind: "sub", name: "harness-reviewer", parentId: owner.agentId });
  let backend = "off";
  Object.assign(reviewer.context, { memory: { status: async () => ({ backend }) } });
  expect(await reviewer.emit("before_agent_start", { prompt: request.task.task })).toEqual([]);
  backend = "local";
  const checks = maintainabilityCriteria.map(item => ({ area: item.area, status: "clear", paths: ["source.ts"], evidence: "source.ts:1" }));
  await reviewer.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: JSON.stringify({ verdict: "accepted", findings: [], checks }) }] }], willContinue: false, awaitingAsyncWork: false });
  const review = (await owner.current()).contract!.reviews!.find(item => item.id === request.reviewId)!;
  expect(review.verdict).toBe("incomplete");
});

test("budget adapter requires native support, explicit reserve and owner authority, and tracks workflow phase", async () => {
  const f = fixture(), owner = f.runtime(); const task = await owner.start();
  const unsupported = await owner.call({ op: "budget" });
  expect(unsupported.isError).toBe(true);
  expect(owner.parsed(unsupported)).toContain("does not expose native shared task budgets");
  let configuration: unknown;
  let phase = "";
  const controls = {
    configureTask(id: string, value: unknown) { expect(id).toBe(task.id); configuration = value; },
    bindTask(id: string, target: string, purpose: string) { expect(id).toBe(owner.id); expect(target).toBe(task.id); phase = purpose; },
    taskBudget(id: string) { return id === task.id && configuration ? { configuration } : undefined; },
  };
  Object.assign(owner.context, { costGate: controls });
  expect(owner.parsed(await owner.call({ op: "budget" })).budget).toBeNull();
  expect(configuration).toBeUndefined();
  expect((await owner.call({ op: "budget", budget: { limits: { dollars: 2 } } })).isError).toBe(true);
  expect(configuration).toBeUndefined();
  const value = { limits: { dollars: 2, inputTokens: 100 }, completionReserve: { dollars: 0.5, inputTokens: 20 }, unknownRequestDollars: 0.25 };
  expect((await owner.call({ op: "budget", budget: value })).isError).not.toBe(true);
  expect(configuration).toEqual(value);
  expect(phase).toBe("implementation");
  const worker = f.runtime({ kind: "sub", name: "implementer", parentId: owner.agentId });
  Object.assign(worker.context, { costGate: controls });
  expect((await worker.call({ op: "budget", purpose: "review" })).isError).toBe(true);
  expect(phase).toBe("implementation");
  expect(worker.parsed(await worker.call({ op: "budget" })).budget.configuration).toEqual(value);
  expect((await owner.call({ op: "seal" })).isError).not.toBe(true);
  expect(phase).toBe("integration");
  expect((await owner.call({ op: "check", command: "printf ok", cwd: f.root, checkKind: "command" })).isError).not.toBe(true);
  expect(phase).toBe("verification");
  expect((await owner.call({ op: "cancel_check", reason: "fixture does not execute the check" })).isError).not.toBe(true);
  const receipt = await owner.capture();
  await owner.associate(receipt.id);
  expect((await owner.call({ op: "review" })).isError).not.toBe(true);
  expect(phase).toBe("review");
  expect(await owner.emit("tool_call", { toolName: "write", input: { path: "source.ts" } })).toEqual([]);
  expect(phase).toBe("implementation");
});

test("focused system context replaces its own marker and refreshes after task changes", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const first = (await r.emit("before_agent_start", { systemPrompt: ["native system"], prompt: "Continue" }))[0];
  expect(first.message).toBeUndefined();
  expect(first.systemPrompt[0]).toBe("native system");
  const second = (await r.emit("before_agent_start", { systemPrompt: first.systemPrompt, prompt: "Continue" }))[0];
  expect(second.systemPrompt).toEqual(first.systemPrompt);
  const context = r.parsed(await r.call({ op: "context" }));
  expect(context.text).toBe(first.systemPrompt.at(-1));
  expect(context.estimate.unavailable).toBeDefined();
  const before = (await r.current()).revision;
  await r.call({ op: "note", nextAction: "Inspect the changed next action" });
  const changed = (await r.emit("before_agent_start", { systemPrompt: second.systemPrompt, prompt: "Continue" }))[0];
  expect(changed.systemPrompt.length).toBe(first.systemPrompt.length);
  expect(changed.systemPrompt.at(-1)).toContain("Inspect the changed next action");
  expect((await r.current()).revision).toBeGreaterThan(before);
  await r.emit("session_compact");
  const compacted = (await r.emit("before_agent_start", { systemPrompt: changed.systemPrompt, prompt: "Continue" }))[0];
  expect(compacted.systemPrompt).toEqual(changed.systemPrompt);
});

test("original source recovers in revision-pinned bounded fragments", async () => {
  const f = fixture(), text = "🦊漢字".repeat(800);
  const entries: Entry[] = [{ type: "message", id: "original", message: { role: "user", content: text } }];
  const r = f.runtime({ entries }); await r.start();
  const task = await r.current();
  let offset = 0, json = "";
  do {
    const part = r.parsed(await r.call({ op: "recover", section: "sources", itemIndex: 0, revision: task.revision, offset }));
    expect(part.text.length).toBeLessThanOrEqual(1000);
    json += part.text;
    if (part.nextOffset === undefined) break;
    offset = part.nextOffset;
  } while (true);
  expect(JSON.parse(json).text).toBe(text);
  await r.call({ op: "note", nextAction: "new revision" });
  expect((await r.call({ op: "recover", section: "sources", itemIndex: 0, revision: task.revision })).isError).toBe(true);
});

test("finding resolution returns actual state and rejects unsupported completion", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const added = r.parsed(await r.call({ op: "finding", title: "Wrong consumer result", kind: "confirmed", severity: "normal", relation: "causal", evidence: ["user screenshot"] }));
  const open = r.parsed(await r.call({ op: "triage", findingId: added.id, owner: r.agentId, disposition: "fix_now", reason: "Repair the renderer" }));
  expect(open.state).toBe("open");
  expect(open.note).not.toContain("queued");
  expect((await r.call({ op: "triage", findingId: added.id, owner: r.agentId, disposition: "fix_now", reason: "Claimed fixed", resolved: true, evidence: ["prose"] })).isError).toBe(true);
  const receipt = await r.capture();
  const done = r.parsed(await r.call({ op: "triage", findingId: added.id, owner: r.agentId, disposition: "fix_now", reason: "Consumer regression passed", resolved: true, evidence: [receipt.id] }));
  expect(done.state).toBe("resolved");
  expect((await r.current()).findings[0].state).toBe("resolved");
});

test("reported deployment never changes acceptance and survives restart", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const result = r.parsed(await r.call({ op: "delivery", deployment: { target: "https://example.test", revision: "abc123" } }));
  expect(result.acceptance).toBe("incomplete");
  expect(result.deployment[0].state).toBe("reported");
  expect(result.browser.recordedEvidence).toEqual([]);
  expect((await r.call({ op: "delivery", deployment: { target: "prod", revision: "abc123", receiptId: "invented" } })).isError).toBe(true);
  const restarted = f.runtime({ id: r.id, entries: r.entries });
  expect(r.parsed(await restarted.call({ op: "delivery" })).deployment[0].revision).toBe("abc123");
});

test("causal repair cannot mutate source before naming contract-driven verification", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  await r.call({ op: "baseline", contractRevision: 1, reason: "User screenshot is the reported baseline" });
  const finding = r.parsed(await r.call({ op: "finding", title: "Text below purchase", kind: "reported", severity: "normal", relation: "causal", evidence: ["screenshot"] }));
  const mutation = { toolName: "write", input: { path: "source.ts", content: "fixed" } };
  expect((await r.emit("tool_call", mutation))[0].reason).toContain("repair_plan");
  const behavior = await r.call({ op: "behavior", contractRevision: 1, behavior: { requirementId: "AC-1", revision: 1, surface: "none", journey: "Saved text precedes purchase", assertions: [{ id: "order", kind: "test", description: "Actual consumer observes saved text before purchase", testId: JSON.stringify(["consumer", "order"]) }], states: [] } });
  expect(behavior.isError).not.toBe(true);
  const plan = { contractRevision: 1, findingIds: [finding.id], symptom: "Text below BUY", cause: "Shared renderer appends specs after action", evidence: ["source.ts renderer order"], change: "Move shared specs block before action", preserves: ["Saved catalogue in all languages"], checks: [{ requirementId: "AC-1", assertionIds: ["order"] }] };
  expect((await r.call({ op: "repair_plan", repairPlan: { ...plan, checks: [] } })).isError).toBe(true);
  expect((await r.call({ op: "repair_plan", repairPlan: plan })).isError).not.toBe(true);
  expect(await r.emit("tool_call", mutation)).toEqual([]);
});

test("guide and runner checks require no manual report authoring; acceptance preflight does not trap diagnostics", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  expect(r.parsed(await r.call({ op: "guide" })).next.map((i: { operation: string }) => i.operation)).toEqual(["behavior", "impact", "seal"]);
  const blocked = r.parsed(await r.call({ op: "check", runner: { name: "bun", args: ["verify.test.ts"] }, claims: [{ requirementId: "AC-1", assertions: ["consumer"] }] }));
  expect(blocked.ready).toBe(false);
  expect(blocked.issues.some((i: { operation: string }) => i.operation === "seal")).toBe(true);
  const diagnostic = r.parsed(await r.call({ op: "check", runner: { name: "bun", args: ["verify.test.ts"] } }));
  expect(diagnostic.command).toContain("bun test --reporter=junit");
  expect(diagnostic.reportPath).toMatch(/\.xml$/);
  await r.call({ op: "cancel_check", reason: "Diagnostic command prepared; no execution claimed" });
  expect((await r.call({ op: "check", command: "npm run build" })).isError).not.toBe(true);
  await r.call({ op: "cancel_check", reason: "Only checking diagnostic readiness" });
  const registered = await r.call({ op: "behavior", contractRevision: 1, behavior: { requirementId: "AC-1", revision: 1, surface: "none", journey: "Consumer sees result", assertions: [{ id: "consumer", kind: "test", description: "Arithmetic consumer result", testId: { suite: "consumer", name: "consumer observes increment" } }], states: [] } });
  expect(registered.isError).not.toBe(true);
  expect((await r.current()).contract!.behaviors![0].assertions[0].testId).toBe('["consumer","consumer observes increment"]');
});

test("remote writes need operator confirmation, expire on contract changes and cannot reuse approval", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const event = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root } };
  const refusal = (await r.emit("tool_call", event))[0];
  expect(refusal.block).toBe(true);
  const digest = refusal.reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
  Object.assign(r.context, { hasUI: true, ui: { notify() {}, confirm: async () => true } });
  await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
  expect(await r.emit("tool_call", event)).toEqual([]);
  const protectedTask = f.runtime();
  await protectedTask.call({ op: "start", root: f.root, intent: "Repair layout", nonGoals: ["Do not change saved admin content"], requirements: [{ id: "A", text: "Layout is fixed without content changes", paths: ["source.ts"] }] });
  expect((await protectedTask.emit("tool_call", { toolName: "bash", input: { command: "ssh prod sqlite3 shop.db 'UPDATE catalog SET body=1'" } }))[0].reason).toContain("non-goals");
  const replay = (await r.emit("tool_call", event))[0];
  expect(replay.block).toBe(true);
  const freshDigest = replay.reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
  expect(freshDigest).not.toBe(digest);
  await r.commands.get("harness")!.handler(`approve-mutation ${freshDigest}`, r.context);
  await r.call({ op: "amend", contractRevision: 1, reason: "User changes acceptance", requirements: [{ id: "AC-1", text: "Updated consumer result", paths: ["source.ts"], verification: "test" }] });
  expect((await r.emit("tool_call", event))[0].block).toBe(true);
  expect((await r.emit("tool_call", { toolName: "eval", input: { language: "js", code: `await sh('ssh prod sqlite3 shop.db \"UPDATE catalog SET body=1\"')` } }))[0].block).toBe(true);
  expect((await r.emit("tool_call", { toolName: "bash", input: { command: `sqlite3 ${f.stateDir}/tasks.sqlite 'UPDATE tasks SET status=complete'` } }))[0].reason).toContain("harness-owned");
});

test("/approveall approves only displayed exact requests once after resume", async () => {
  for (const scenario of ["paused", "new request", "large batch"]) {
    const paused = scenario === "paused", large = scenario === "large batch";
    const f = fixture(), r = f.runtime(); await r.start();
    const event = (script: string) => ({ toolName: "bash", input: { command: `ssh prod sh ${script}`, cwd: f.root } });
    const first = event("first.sh"), future = event("future.sh"), stale = event("stale.sh");
    const queued = [first, event("second.sh"), ...Array.from({ length: large ? 18 : 0 }, (_, i) => event(`extra-${i}.sh`))];
    for (const request of [stale, ...Array.from({ length: large ? 19 : 0 }, (_, i) => event(`stale-${i}.sh`))]) {
      expect((await r.emit("tool_call", request))[0].reason).toContain("approve-mutation");
    }
    await r.call({ op: "note", nextAction: "Move on to the reviewed scripts" });
    for (const request of queued) expect((await r.emit("tool_call", request))[0].reason).toContain("approve-mutation");
    if (paused) await r.call({ op: "pause", reason: "Waiting for operator" });
    const previews: string[] = [];
    const { promise: opened, resolve: showConfirmation } = Promise.withResolvers<void>();
    const { promise: answer, resolve: confirm } = Promise.withResolvers<boolean>();
    Object.assign(r.context, { mode: "tui", hasUI: true, ui: { notify() {},
      editor: async (_title: string, message: string) => { previews.push(message); return message; },
      confirm: () => { showConfirmation(); return answer; },
    } });
    const approving = r.commands.get("approveall")!.handler("review", r.context);
    await Promise.race([opened, approving]);
    expect(previews).toHaveLength(1);
    for (const { input } of queued) expect(previews[0]).toContain(JSON.stringify({ tool: "bash", input }));
    expect(previews[0]).not.toContain(stale.input.command);
    if (!paused) {
      const refusal = (await r.emit("tool_call", future))[0];
      expect(refusal.block).toBe(true);
      expect(refusal.reason).toContain("approve-mutation");
    }
    confirm(true);
    await approving;
    if (paused) {
      for (const request of queued) expect((await r.emit("tool_call", request))[0].block).toBe(true);
      await r.call({ op: "resume" });
    }
    for (const request of [stale, future, { ...first, input: { ...first.input, timeout: 1 } }]) {
      expect((await r.emit("tool_call", request))[0].block).toBe(true);
    }
    if (large) {
      const refusal = (await r.emit("tool_call", future))[0];
      const digest = refusal.reason.match(/approve-mutation ([a-f0-9]{64})/)?.[1];
      expect(digest).toBeDefined();
      await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
      expect(await r.emit("tool_call", future)).toEqual([]);
      expect((await r.emit("tool_call", future))[0].block).toBe(true);
    }
    for (const request of queued) {
      expect(await r.emit("tool_call", request)).toEqual([]);
      expect((await r.emit("tool_call", request))[0].block).toBe(true);
    }
  }
});

test("/approveall rejects denial and invalidated batches without partial approval", async () => {
  for (const scenario of ["declined", "changed", "cancelled review", "edited review", "headless", "foreign owner"]) {
    const f = fixture(), r = f.runtime(); const original = await r.start();
    const requests = ["first", "second"].map(name => ({ toolName: "bash", input: { command: `ssh prod sh ${name}.sh`, cwd: f.root } }));
    for (const request of requests) expect((await r.emit("tool_call", request))[0].block).toBe(true);
    let dialogs = 0;
    const notices: string[] = [];
    Object.assign(r.context, { mode: "tui", hasUI: scenario !== "headless", ui: { notify: (message: string) => notices.push(message),
      editor: async (_title: string, text: string) => scenario === "cancelled review" ? undefined : scenario === "edited review" ? text + "changed" : text,
      confirm: async () => {
        dialogs++;
        if (scenario === "changed") {
          await r.call({ op: "note", nextAction: "Task context changed while reviewing" });
          expect((await r.emit("tool_call", requests[1]))[0].block).toBe(true);
        }
        return scenario !== "declined";
      },
    } });
    if (scenario === "foreign owner") {
      await r.call({ op: "pause", reason: "Ownership transfer" });
      const current = await r.current();
      const result = await f.runtime().call({ op: "claim", taskId: original.id, revision: current.revision });
      expect(result.isError).not.toBe(true);
    }
    await r.commands.get("approveall")!.handler("review", r.context);
    expect(dialogs).toBe(scenario === "declined" || scenario === "changed" ? 1 : 0);
    if (scenario === "changed") expect(notices).toEqual(["Mutation request or its context changed during confirmation; nothing was approved."]);
    for (const request of requests) expect((await r.emit("tool_call", request))[0].block).toBe(true);
  }

  const f = fixture(), r = f.runtime(); const original = await r.start();
  const first = { toolName: "bash", input: { command: "ssh example.invalid sh task-a.sh", cwd: f.root } };
  const second = { toolName: "bash", input: { command: "ssh example.invalid sh task-b.sh", cwd: f.root } };
  expect((await r.emit("tool_call", first))[0].block).toBe(true);
  await r.call({ op: "pause", reason: "Switching tasks" });
  expect((await r.start()).id).not.toBe(original.id);
  expect((await r.emit("tool_call", second))[0].block).toBe(true);
  Object.assign(r.context, { mode: "tui", hasUI: true, ui: { notify() {},
    editor: async (_title: string, text: string) => {
      expect(text).toContain(second.input.command);
      expect(text).not.toContain(first.input.command);
      return text;
    },
    confirm: async () => true,
  } });
  await r.commands.get("approveall")!.handler("review", r.context);
  expect(await r.emit("tool_call", second)).toEqual([]);
  await r.call({ op: "pause", reason: "Return to original task" });
  expect((await r.call({ op: "attach", taskId: original.id })).isError).not.toBe(true);
  expect((await r.call({ op: "resume" })).isError).not.toBe(true);
  expect((await r.emit("tool_call", first))[0].block).toBe(true);
});

test("/approveall admits later eligible requests only in the opted-in session", async () => {
  const f = fixture(), r = f.runtime();
  const command = (script: string) => ({ toolName: "bash", input: { command: `ssh example.invalid sh ${script}`, cwd: f.root } });
  const initiallyQueued = command("first.sh"), later = command("later.sh");
  await r.start();
  expect((await r.emit("tool_call", initiallyQueued))[0].reason).toContain("approve-mutation");
  await r.commands.get("approveall")!.handler("", r.context);
  expect((await r.emit("tool_call", initiallyQueued))[0].reason).toContain("approve-mutation");

  Object.assign(r.context, { mode: "tui", hasUI: true });
  await r.commands.get("approveall")!.handler("", r.context);
  expect((await r.emit("tool_call", { toolName: "write", input: { path: "../outside.txt", content: "blocked" } }))[0].reason).toContain("outside task root");
  expect(await r.nativeCall("write", { path: "../outside.txt", content: "blocked" })).toBe(false);
  expect(await r.emit("tool_call", initiallyQueued)).toEqual([]);
  expect(await r.emit("tool_call", later)).toEqual([]);
  expect(await r.emit("tool_call", later)).toEqual([]);
  expect(await r.nativeCall("bash", later.input)).toBe(true);
  const notices: string[] = [];
  Object.assign(r.context.ui, { notify: (message: string) => notices.push(message) });
  await r.commands.get("approveall")!.handler("review", r.context);
  expect(notices).toEqual(["No current mutation requests to approve."]);
  await r.call({ op: "pause", reason: "Switching tasks" });
  expect((await r.emit("tool_call", later))[0].reason).toContain("active task owner");
  const next = await r.call({ op: "start", root: f.root, intent: "Repair layout", nonGoals: ["Do not change saved admin content"], requirements: [{ id: "A", text: "Layout is fixed without content changes", paths: ["source.ts"] }] });
  expect(next.isError).not.toBe(true);
  expect(await r.emit("tool_call", command("next-task.sh"))).toEqual([]);
  expect((await r.emit("tool_call", { toolName: "bash", input: { command: "ssh example.invalid sqlite3 shop.db 'UPDATE catalog SET body=1'" } }))[0].reason).toContain("non-goals");
  expect((await r.emit("tool_call", { toolName: "bash", input: { command: `sqlite3 ${f.stateDir}/tasks.sqlite 'UPDATE tasks SET status=complete'` } }))[0].reason).toContain("harness-owned");

  const other = f.runtime(); await other.start();
  expect((await other.emit("tool_call", later))[0].reason).toContain("approve-mutation");
  const worker = f.runtime({ kind: "sub", parentId: r.context.agent.id });
  Object.assign(worker.context, { mode: "tui", hasUI: true });
  await worker.commands.get("approveall")!.handler("", worker.context);
  expect((await worker.emit("tool_call", later))[0].reason).toContain("active task owner");
  await r.emit("session_shutdown");
  expect((await r.emit("tool_call", later))[0].reason).toContain("approve-mutation");
});

test("/harnessapprove previews a free-form rule and admits only matching requests", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const event = (script: string) => ({ toolName: "bash", input: { command: `ssh example.invalid sh ${script}`, cwd: f.root } });
  const allowed = event("allowed.sh"), excluded = event("excluded.sh");
  const compiled = JSON.stringify({ allow: [{ tool: "bash", command: allowed.input.command }, { tool: "bash", command: excluded.input.command }], deny: [{ tool: "bash", command: excluded.input.command }] });
  let answer = false, output = compiled;
  const previews: string[] = [];
  Object.assign(r.context, { mode: "tui", hasUI: true,
    runEphemeralTurn: async (request: { promptText: string; tools: unknown }) => {
      expect(request.promptText).toContain("Разреши точную проверочную команду");
      expect(request.tools).toBe(false);
      return { replyText: output };
    },
    ui: { notify() {}, editor: async (_title: string, preview: string) => { previews.push(preview); return preview; }, confirm: async () => answer },
  });
  const condition = "Разреши точную проверочную команду, ничего больше";
  const run = (args: string) => r.commands.get("harnessapprove")!.handler(args, r.context);
  await run(condition);
  expect(previews[0]).toContain(allowed.input.command);
  expect((await r.emit("tool_call", allowed))[0].reason).toContain("approve-mutation");
  answer = true;
  await run(condition);
  expect(await r.emit("tool_call", allowed)).toEqual([]);
  let probeFails = true;
  r.on("tool_call", event => probeFails && event.toolName === "omp_harness_effective_input_probe" ? { block: true } : undefined);
  await r.emit("session_switch", { reason: "resume" });
  expect((await r.emit("tool_call", allowed))[0].reason).toContain("approve-mutation");
  expect(await r.emit("tool_call", { toolName: "bash", input: { command: "printf ok", cwd: f.root } })).toEqual([]);
  probeFails = false;
  await run("");
  expect(await r.emit("tool_call", allowed)).toEqual([]);
  await r.commands.get("approveall")!.handler("", r.context);
  for (const request of [excluded, event("unlisted.sh"), { ...allowed, input: { ...allowed.input, command: `${allowed.input.command}; echo changed` } }]) {
    expect((await r.emit("tool_call", request))[0].reason).toContain("approve-mutation");
  }
  output = '{"unsupported":true}';
  await run(condition);
  output = '{"allow":[{"tool":"bash"}],"deny":null}';
  await run(condition);
  expect((await r.emit("tool_call", excluded))[0].reason).toContain("approve-mutation");
  expect(previews).toHaveLength(2);
  expect(await r.emit("tool_call", allowed)).toEqual([]);
  r.on("tool_call", event => event.toolName === "bash" && event.input.command === allowed.input.command ? { input: excluded.input } : undefined);
  expect((await r.emit("tool_call", allowed))[0].reason).toContain("no longer matches the effective request");
  await r.emit("session_shutdown");
  expect((await r.emit("tool_call", allowed))[0].reason).toContain("approve-mutation");
  await run('{"allow":[{"tool":"bash"}]}');
  await run("off");
  expect((await r.emit("tool_call", allowed))[0].reason).toContain("approve-mutation");
});

test("/approveall toggles its automatic grants without revoking manual grants", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const request = { toolName: "bash", input: { command: "ssh example.invalid sh sample.sh", cwd: f.root } };
  Object.assign(r.context, { mode: "tui", hasUI: true });
  const toggle = () => r.commands.get("approveall")!.handler("", r.context);
  r.nativeRunner.grantSessionApproval("edit\0write");
  await toggle();
  expect(await r.emit("tool_call", request)).toEqual([]);
  expect(await r.nativeCall("bash", request.input)).toBe(true);
  expect(await r.nativeCall("task")).toBe(true);
  await toggle();
  expect((await r.emit("tool_call", request))[0].reason).toContain("approve-mutation");
  expect(await r.nativeCall("bash", { command: "true" })).toBe(false);
  expect(await r.nativeCall("task")).toBe(false);
  expect(r.nativeRunner.hasSessionApproval("edit\0write")).toBe(true);
});

test("task clauses deny only possible matches and check every child in a batch", () => {
  const rule = parseApprovalPolicy('{"allow":[{"agent":"scout"},{"agent":"reviewer"}],"deny":[{"agent":"reviewer","model":"restricted"}]}', "task");
  expect(allowsTask(rule, { agent: "scout" })).toBe(true);
  expect(allowsTask(rule, { agent: "reviewer" })).toBe(false);
  expect(allowsTask(rule, { agent: "reviewer", model: "alternate" })).toBe(true);
  expect(allowsTask(rule, { tasks: [{ agent: "scout" }, { agent: "reviewer", model: "restricted" }] })).toBe(false);
  expect(allowsTask(rule, { tasks: [{ agent: "scout" }, { agent: "reviewer", model: "alternate" }] })).toBe(true);
});

test("native task compatibility requires the consumed approval subject", async () => {
  type ProbeTool = { name: string; bindApprovalTargets?: (args: unknown) => void };
  type ProbeRunner = { emitToolCall(): Promise<{ input: unknown }>; hasSessionApproval(key: string): boolean };
  for (const [key, supported] of [["task:exec", false], ["other\0exec", false], ["task\0exec", true]] as const) {
    class Wrapper {
      constructor(private readonly tool: ProbeTool, readonly runner: ProbeRunner) {}
      get name() { return this.tool.name; }
      async execute() {
        const { input } = await this.runner.emitToolCall();
        this.tool.bindApprovalTargets?.(input);
        this.runner.hasSessionApproval(key);
      }
    }
    const runner = { emitToolCall: async () => ({ input: {} }), hasSessionApproval: () => false };
    const wrapper = new Wrapper({ name: "task" }, runner);
    expect(await nativeApprovalBridge().verifyTaskBinding({ extensionRunner: runner, agent: { state: { tools: [wrapper] } } })).toBe(supported);
  }
});

test("operator approval survives pause and resume without authorizing paused execution", async () => {
  for (const approvalPoint of ["active", "paused", "resumed"]) {
    const f = fixture(), r = f.runtime(); await r.start();
    const event = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root } };
    const refusal = (await r.emit("tool_call", event))[0];
    const digest = refusal.reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
    let confirmations = 0;
    Object.assign(r.context, { hasUI: true, ui: { notify() {}, confirm: async () => { confirmations++; return true; } } });
    if (approvalPoint === "active") await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
    await r.call({ op: "pause", reason: "Waiting for exact operator authorization" });
    expect(await r.emit("session_stop")).toEqual([]);
    if (approvalPoint === "paused") await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
    expect(confirmations).toBe(approvalPoint === "resumed" ? 0 : 1);
    expect((await r.emit("tool_call", event))[0].block).toBe(true);
    const resumed = await r.call({ op: "resume" });
    expect(resumed.isError).not.toBe(true);
    if (approvalPoint === "resumed") await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
    expect(confirmations).toBe(1);
    const different = { ...event, input: { ...event.input, command: "ssh prod sh another.sh" } };
    expect((await r.emit("tool_call", different))[0].block).toBe(true);
    expect(await r.emit("tool_call", event)).toEqual([]);
    const replay = (await r.emit("tool_call", event))[0];
    expect(replay.block).toBe(true);
    expect(replay.reason).not.toContain(digest);
    await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
    expect(confirmations).toBe(1);
    expect((await r.emit("tool_call", event))[0].block).toBe(true);
  }
});

test("exact operator approval survives descriptive and repeated pause resume transitions", async () => {
  for (const approvalPoint of ["active", "paused", "resumed"]) {
    const f = fixture(), r = f.runtime(); await r.start();
    const event = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root } };
    const digest = (await r.emit("tool_call", event))[0].reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
    let confirmations = 0;
    Object.assign(r.context, { hasUI: true,
      ui: { notify() {}, confirm: async () => { confirmations++; return true; } } });
    const approve = () => r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
    if (approvalPoint === "active") await approve();
    await r.call({ op: "pause", reason: "Waiting for operator", nextAction: "Retry the same exact operation" });
    if (approvalPoint === "paused") await approve();
    await r.call({ op: "pause", reason: "Still waiting", nextAction: "Continue the same retry" });
    expect(confirmations).toBe(approvalPoint === "resumed" ? 0 : 1);
    expect((await r.emit("tool_call", event))[0].block).toBe(true);
    await r.call({ op: "resume", nextAction: "Resume the same exact operation" });
    await r.call({ op: "resume", nextAction: "Already active; same operation" });
    if (approvalPoint === "resumed") await approve();
    expect(confirmations).toBe(1);
    expect((await r.emit("tool_call", { ...event, input: { ...event.input, command: "ssh prod sh different.sh" } }))[0].block).toBe(true);
    expect(await r.emit("tool_call", event)).toEqual([]);
    expect((await r.emit("tool_call", event))[0].block).toBe(true);
    await approve();
    expect(confirmations).toBe(1);
  }
});

test("operator approval survives recording the next user turn without authorizing a different retry", async () => {
  for (const scenario of ["approved", "unconfirmed", "task changed"]) {
    const f = fixture();
    const entries: Entry[] = [{ type: "message", id: "request", message: { role: "user", content: "Deploy the reviewed change." } }];
    const r = f.runtime({ entries });
    await r.start();
    const event = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root, async: false } };
    const digest = (await r.emit("tool_call", event))[0].reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
    await r.call({ op: "pause", reason: "Waiting for operator confirmation" });
    const notifications: string[] = [];
    Object.assign(r.context, { hasUI: true, ui: { notify: (message: string) => notifications.push(message), confirm: async () => true } });
    if (scenario !== "unconfirmed") {
      await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
      expect(notifications.at(-1)).toContain("Approval recorded for one exact retry");
    }
    if (scenario === "task changed") await r.call({ op: "note", nextAction: "Reassess deployment target" });
    const prompt = "I approved";
    entries.push({ type: "message", id: "acknowledgment", message: { role: "user", content: prompt } });
    await r.emit("before_agent_start", { prompt });
    const acknowledgment = (await r.current()).contract!.sources.at(-1)!;
    expect(r.parsed(await r.call({ op: "source", sourceId: acknowledgment.id })).text).toBe(prompt);
    expect((await r.emit("tool_call", event))[0].block).toBe(true);
    await r.call({ op: "resume" });
    const different = { ...event, input: { ...event.input, async: true } };
    expect((await r.emit("tool_call", different))[0].block).toBe(true);
    if (scenario === "approved") {
      expect(await r.emit("tool_call", event)).toEqual([]);
      expect((await r.emit("tool_call", event))[0].block).toBe(true);
    } else {
      const refusal = (await r.emit("tool_call", event))[0];
      expect(refusal.block).toBe(true);
      expect(refusal.reason).not.toContain(digest);
    }
  }
});

test("/harness-approve aliases exact mutation approval without widening scope", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const event = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root } };
  const blocked = (await r.emit("tool_call", event))[0];
  const digest = blocked.reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
  let confirmations = 0;
  Object.assign(r.context, { mode: "tui", hasUI: true, ui: { notify() {}, confirm: async () => { confirmations++; return true; } } });
  await r.commands.get("harness-approve")!.handler(digest, r.context);
  expect(confirmations).toBe(1);
  expect(await r.emit("tool_call", event)).toEqual([]);
  expect((await r.emit("tool_call", event))[0].block).toBe(true);
});

test("paused mutation requests reject denial and intervening context changes", async () => {
  for (const invalidation of ["denial", "revision", "cwd", "no-ui", "session-clear", "task-switch", "owner-transfer"]) {
    const f = fixture(), r = f.runtime();
    const original = await r.start();
    const event = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root } };
    const digest = (await r.emit("tool_call", event))[0].reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
    await r.call({ op: "pause", reason: "Waiting for operator" });
    let confirmations = 0;
    Object.assign(r.context, { hasUI: invalidation !== "no-ui", ui: { notify() {}, confirm: async () => { confirmations++; return invalidation !== "denial"; } } });
    if (invalidation === "revision") await r.call({ op: "note", nextAction: "Changed task context" });
    if (invalidation === "cwd") Object.assign(r.context, { cwd: dirname(f.root) });
    if (invalidation === "session-clear") await r.emit("session_clear");
    if (invalidation === "task-switch") {
      await r.start();
      await r.call({ op: "pause", reason: "Switch back to original task" });
      expect((await r.call({ op: "attach", taskId: original.id })).isError).not.toBe(true);
    }
    if (invalidation === "owner-transfer") {
      const successor = f.runtime();
      expect((await successor.call({ op: "claim", taskId: original.id, revision: (await r.current()).revision })).isError).not.toBe(true);
    }
    await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
    await r.call({ op: "resume" });
    expect((await r.emit("tool_call", event))[0].block).toBe(true);
    expect(confirmations).toBe(invalidation === "denial" ? 1 : 0);
  }
});

test("returning to a session requires a fresh exact mutation approval", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const request = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root } };
  let confirmations = 0;
  Object.assign(r.context, { hasUI: true, ui: { notify() {}, confirm: async () => { confirmations++; return true; } } });
  const code = async () => (await r.emit("tool_call", request))[0].reason.match(/approve-mutation ([a-f0-9]{64})/)?.[1];
  const approve = (digest: string) => r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
  const initial = await code();
  expect(initial).toBeDefined();
  await approve(initial!);
  await r.emit("session_switch", { reason: "resume" });
  await r.emit("session_switch", { reason: "resume" });
  const fresh = await code();
  expect(fresh).toBeDefined();
  await approve(fresh!);
  expect(confirmations).toBe(2);
  expect(await r.emit("tool_call", request)).toEqual([]);
});

test("exact mutation approval does not report success when its entry is cleared before commit", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const request = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root } };
  const initial = (await r.emit("tool_call", request))[0].reason;
  const digest = initial.match(/approve-mutation ([a-f0-9]{64})/)[1];
  const notifications: string[] = [];
  Object.assign(r.context, { hasUI: true, ui: { notify: (message: string) => notifications.push(message),
    confirm: () => { queueMicrotask(() => queueMicrotask(() => { void r.emit("session_clear"); })); return true; } } });
  await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
  expect(notifications.some(message => message.includes("Approval recorded"))).toBe(false);
  const next = (await r.emit("tool_call", request))[0].reason;
  expect(next).toContain("approve-mutation");
  expect(next).not.toContain(digest);
});

test("pending operator requests and confirmed exact retries have no wall-clock expiration", async () => {
  const f = fixture(), r = f.runtime(); await r.start();
  const event = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root } };
  const refusal = (await r.emit("tool_call", event))[0];
  const digest = refusal.reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
  let confirmations = 0;
  let answer!: (value: boolean) => void;
  const decision = new Promise<boolean>(resolve => { answer = resolve; });
  const entered = Promise.withResolvers<void>();
  Object.assign(r.context, { hasUI: true,
    ui: { notify() {}, confirm: () => { confirmations++; entered.resolve(); return decision; } } });
  const realNow = Date.now;
  let elapsed = 30 * 24 * 60 * 60 * 1000;
  try {
    Date.now = () => realNow() + elapsed;
    const confirming = r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
    await Promise.race([entered.promise, confirming]);
    expect(confirmations).toBe(1);
    elapsed *= 2;
    answer(true);
    await confirming;
    elapsed *= 2;
    expect(await r.emit("tool_call", event)).toEqual([]);
    expect((await r.emit("tool_call", event))[0].block).toBe(true);
    await r.commands.get("harness")!.handler(`approve-mutation ${digest}`, r.context);
    expect(confirmations).toBe(1);
  } finally { Date.now = realNow; }
});

test("mutation confirmation cannot approve a request replaced while the dialog is open", async () => {
  for (const invalidation of ["revision", "session-clear"]) {
    const f = fixture(), r = f.runtime(); await r.start();
    const event = { toolName: "bash", input: { command: "ssh prod sh deploy.sh", cwd: f.root } };
    const digest = (await r.emit("tool_call", event))[0].reason.match(/approve-mutation ([a-f0-9]{64})/)[1];
    let answer!: (value: boolean) => void;
    const decision = new Promise<boolean>(resolve => { answer = resolve; });
    let confirmations = 0;
    const entered = Promise.withResolvers<void>();
    Object.assign(r.context, { hasUI: true, ui: { notify() {}, confirm: () => { confirmations++; entered.resolve(); return decision; } } });
    const command = r.commands.get("harness")!;
    const confirming = command.handler(`approve-mutation ${digest}`, r.context);
    await Promise.race([entered.promise, confirming]);
    await command.handler(`approve-mutation ${digest}`, r.context);
    expect(confirmations).toBe(1);
    if (invalidation === "session-clear") await r.emit("session_clear");
    else await r.call({ op: "note", nextAction: "Changed task context during confirmation" });
    const replacement = (await r.emit("tool_call", event))[0];
    expect(replacement.block).toBe(true);
    expect(replacement.reason).not.toContain(digest);
    answer(true);
    await confirming;
    expect((await r.emit("tool_call", event))[0].reason).toBe(replacement.reason);
  }
});

test("scoped execution edits multiple directories but cannot reach unrelated files or sockets", async () => {
  const f = fixture(), r = f.runtime();
  mkdirSync(join(f.root, "one")); mkdirSync(join(f.root, "two"));
  writeFileSync(join(f.root, "one", "first.txt"), "old");
  writeFileSync(join(f.root, "two", "second.txt"), "old");
  await r.call({ op: "start", root: f.root, intent: "Bulk-edit two directories", requirements: [{ id: "AC", text: "Both scoped documents change", paths: ["one", "two"] }] });
  await r.call({ op: "baseline", contractRevision: 1, reason: "No prior test of fixture text files" });
  const event = await r.call({ op: "execute", writable: ["one", "two"], command: "set -e; printf new > one/first.txt; printf newer > two/second.txt; test ! -e source.ts; if python3 -c 'import socket; socket.socket(socket.AF_UNIX)'; then exit 90; fi" });
  expect(r.parsed(event)).toMatchObject({ exitCode: 0, isolated: true });
  expect(readFileSync(join(f.root, "one", "first.txt"), "utf8")).toBe("new");
  expect(readFileSync(join(f.root, "two", "second.txt"), "utf8")).toBe("newer");
  expect(readFileSync(join(f.root, "source.ts"), "utf8")).toContain("increment");
  expect((await r.call({ op: "execute", writable: ["source.ts"], command: "true" })).isError).toBe(true);
});

test("strict scope rejects opaque shell and unreviewed or newly amended requests", async () => {
  const f = fixture(), text = "Match all locales. Existing saved content moved below BUY.";
  const entries: Entry[] = [{ type: "message", id: "original", message: { role: "user", content: text } }];
  const owner = f.runtime({ strict: true, entries });
  const task = await owner.start();
  await owner.call({ op: "baseline", contractRevision: 1, reason: "No existing saved content layout fixture" });
  const write = { toolName: "write", input: { path: "source.ts" } };
  expect((await owner.emit("tool_call", write))[0].reason).toContain("Independent intake");
  const packet = owner.parsed(await owner.call({ op: "coverage_review" }));
  const source = task.contract!.sources[0];
  const submission = { verdict: "covered", sources: [{ sourceId: source.id, digest: source.digest, items: [
    { quote: "Match all locales.", disposition: "requirement", requirementIds: ["AC-1"], findingIds: [], reason: "AC-1 exercises the consumer" },
    { quote: "Existing saved content moved below BUY.", disposition: "regression", requirementIds: [], findingIds: [], reason: "Reported regression" },
  ] }], gaps: [] };
  const reviewer = f.runtime({ kind: "sub", name: "harness-reviewer", parentId: owner.agentId });
  Object.assign(reviewer.context, { memory: { status: async () => ({ backend: "off" }) } });
  expect(await reviewer.emit("before_agent_start", { prompt: packet.task.task })).toEqual([]);
  const end = (value: unknown) => ({ messages: [{ role: "assistant", content: [{ type: "text", text: JSON.stringify(value) }] }], willContinue: false, awaitingAsyncWork: false });
  await owner.emit("agent_end", end(submission));
  expect((await owner.current()).coverageReviews![0].finishedAt).toBeUndefined();
  await reviewer.emit("agent_end", end(submission));
  expect((await owner.current()).coverageReviews![0].assessment).toBeUndefined();
  expect((await owner.emit("tool_call", write))[0].block).toBe(true);
  expect((await owner.emit("tool_call", { toolName: "bash", input: { command: "node opaque-script.js" } }))[0].block).toBe(true);
  const finding = owner.parsed(await owner.call({ op: "finding", title: "Saved content below BUY", kind: "reported", relation: "causal", evidence: [text] }));
  const retryPacket = owner.parsed(await owner.call({ op: "coverage_review" }));
  const fresh = f.runtime({ kind: "sub", name: "harness-reviewer", parentId: owner.agentId });
  Object.assign(fresh.context, { memory: { status: async () => ({ backend: "off" }) } });
  expect(await fresh.emit("before_agent_start", { prompt: retryPacket.task.task })).toEqual([]);
  const items = submission.sources[0].items.map(item => item.disposition === "regression" ? { ...item, findingIds: [String(finding.id)] } : item);
  await fresh.emit("agent_end", end({ ...submission, sources: [{ ...submission.sources[0], items }] }));
  expect((await owner.current()).coverageReviews?.at(-1)?.assessment?.verdict).toBe("covered");
  expect((await owner.emit("tool_call", write))[0].reason).toContain("repair_plan");
  const behavior = { requirementId: "AC-1", revision: 1, surface: "none", journey: "Fixture exercises the saved layout", assertions: [{ id: "layout", kind: "test", description: "Compare saved layout", testId: '["consumer","consumer observes increment"]' }], states: [] };
  expect((await owner.call({ op: "behavior", contractRevision: 1, behavior })).isError).not.toBe(true);
  const repairPlan = { contractRevision: 1, findingIds: [finding.id], symptom: "Saved content below BUY", cause: "Fixture reports wrong layout order", evidence: [text], change: "Restore the layout", preserves: ["Saved content"], checks: [{ requirementId: "AC-1", assertionIds: ["layout"] }] };
  expect((await owner.call({ op: "repair_plan", repairPlan })).isError).not.toBe(true);
  Object.assign(owner.context, { mode: "tui", hasUI: true });
  await owner.commands.get("approveall")!.handler("", owner.context);
  expect((await owner.emit("tool_call", { toolName: "bash", input: { command: "node opaque-script.js" } }))[0].reason).toContain("approve-mutation");
  const command = "node opaque-script.js";
  const request = { toolName: "bash", input: { command } };
  const notices: string[] = [];
  Object.assign(owner.context, { ui: { notify: (message: string) => notices.push(message),
    editor: async (_title: string, preview: string) => preview, confirm: async () => true } });
  await owner.commands.get("harnessapprove")!.handler(JSON.stringify({ allow: [{ tool: "bash", command }] }), owner.context);
  expect(notices).toContain("harness approval rule installed for this session.");
  const refusal = (await owner.emit("tool_call", request))[0].reason;
  expect(refusal).toContain("approve-mutation");
  const digest = refusal.match(/approve-mutation ([a-f0-9]{64})/)![1];
  await owner.commands.get("harness")!.handler(`approve-mutation ${digest}`, owner.context);
  expect(await owner.emit("tool_call", request)).toEqual([]);
  expect((await owner.emit("tool_call", request))[0].reason).toContain("approve-mutation");
  entries.push({ type: "message", id: "amendment", message: { role: "user", content: "Also verify mobile and desktop." } });
  expect((await owner.emit("tool_call", write))[0].reason).toContain("Independent intake");
});

test("browser tool records native screenshots and refuses stale source or injected proof", async () => {
  const f = fixture(), r = f.runtime(); const task = await r.start();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(`<p id="spec">Saved admin text</p><button id="details" aria-expanded="false" onclick="this.setAttribute('aria-expanded', 'true')">Show all</button><div><button id="buy">BUY</button></div>`, { headers: { "content-type": "text/html" } }) });
  try {
    const url = server.url.href;
    const result = await r.call({ op: "behavior", contractRevision: task.contract!.revision, behavior: {
      requirementId: "AC-1", revision: 1, surface: "browser", journey: "User sees saved text and expands details before purchase", url,
      assertions: ["order", "expanded"].map(id => ({ id, kind: "browser", description: id, testId: { suite: "harness-browser", name: id } })),
      states: [{ state: "primary", assertionId: "order" }, { state: "success", assertionId: "expanded" }, { state: "keyboard", assertionId: "expanded" }, { state: "responsive", assertionId: "order" }],
    } });
    expect(result.isError).not.toBe(true);
    await r.call({ op: "impact", contractRevision: 1, impact: { requirementId: "AC-1", revision: 1, scope: "local", reason: "Disposable UI fixture", stages: [], contracts: [], lifecycle: [] } });
    await r.call({ op: "seal" });
    const scenario = { url, viewports: [{ width: 390, height: 844 }, { width: 1440, height: 900 }], steps: [
      { id: "order", kind: "before", selector: "#spec", other: "#details" },
      { kind: "press", selector: "#details", value: "Enter" },
      { id: "expanded", kind: "attribute", selector: "#details", name: "aria-expanded", value: "true" },
    ] };
    const input = { op: "browser", scenario, claims: [{ requirementId: "AC-1", assertions: ["order", "expanded"] }] };
    const browser = r.parsed(await r.call(input));
    expect(browser).toMatchObject({ outcome: "passed" });
    expect(browser.screenshots.map((image: { width: number }) => image.width)).toEqual([390, 390, 1440, 1440]);
    const evidence = await r.evidenceFor(browser.receiptId);
    expect(evidence.report?.format).toBe("native_browser");
    expect(evidence.evidence?.[0].assertions).toEqual(["order", "expanded"]);
    // The host schema may strip unknown input. Either way an injected success flag
    // cannot override a real failed DOM assertion.
    const forged = { ...scenario, passed: true, viewports: scenario.viewports.slice(0, 1), steps: [{ id: "order", kind: "count", selector: "#spec", count: 0 }, ...scenario.steps.slice(1)] };
    expect((await r.call({ ...input, scenario: forged })).isError).toBe(true);
    writeFileSync(join(f.root, "source.ts"), "changed after receipt");
    expect((await r.call(input)).isError).toBe(true);
  } finally { await server.stop(true); }
}, 30000);
