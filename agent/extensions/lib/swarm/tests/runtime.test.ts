import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const directories: string[] = [];
afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});
// Reconstructed from the pre-cache materializer, not a historical executable.
const uncachedMaterialize = [
  '\tconst materialize = (base: AgentDefinition, decision: Decision): string | undefined => {',
  '\t\tconst name = aliasNameFor(base.name, decision.model, decision.effort);',
  '\t\tconst chain = [decision.model, ...decision.fallback];',
  '\t\tconst lines = [',
  '\t\t\t"---",',
  '\t\t\t`name: ${name}`,',
  '\t\t\t`description: ${JSON.stringify(',
  '\t\t\t\t`ROSTER ALIAS (generated, do not call directly) — ${base.name} on ${decision.model}:${decision.effort}`,',
  '\t\t\t)}`,',
  '\t\t\t`model: ${JSON.stringify(chain.length === 1 ? chain[0] : chain)}`,',
  '\t\t\t`thinking-level: ${decision.effort}`,',
  '\t\t];',
  '\t\tif (base.tools && base.tools.length > 0) lines.push(`tools: ${frontmatterValue(base.tools)}`);',
  '\t\tif (base.spawns !== undefined) lines.push(`spawns: ${frontmatterValue(base.spawns)}`);',
  '\t\tif (base.output !== undefined && base.output !== null) lines.push(`output: ${JSON.stringify(base.output)}`);',
  '\t\tif (base.blocking === true) lines.push("blocking: true");',
  '\t\tif (base.autoloadSkills && base.autoloadSkills.length > 0)',
  '\t\t\tlines.push(`autoloadSkills: ${frontmatterValue(base.autoloadSkills)}`);',
  '\t\tif (base.readSummarize === false) lines.push("read-summarize: false");',
  '\t\tif (base.prewalk !== undefined) lines.push(`prewalk: ${frontmatterValue(base.prewalk)}`);',
  '\t\tif (base.advisor !== undefined) lines.push(`advisor: ${frontmatterValue(base.advisor)}`);',
  '\t\tlines.push("---", "", base.systemPrompt.trim(), "");',
  '\t\tconst body = lines.join("\\n");',
  '\t\tconst path = join(AGENTS_DIR, `${name}.md`);',
  '\t\ttry {',
  '\t\t\tmkdirSync(AGENTS_DIR, { recursive: true });',
  '\t\t\tif (existsSync(path) && readFileSync(path, "utf8") === body) {',
  '\t\t\t\tconst now = new Date();',
  '\t\t\t\tutimesSync(path, now, now);',
  '\t\t\t\treturn name;',
  '\t\t\t}',
  '\t\t\twriteFileSync(path, body);',
  '\t\t\treturn name;',
  '\t\t} catch { return undefined; }',
  '\t};',
  '',
].join("\n");

// A fresh process is essential: roster.ts reads PI_CODING_AGENT_DIR at module load.
// It also keeps the generated aliases and module cache out of every other suite.
const childScript = `
import setup from ${JSON.stringify(resolve(import.meta.dir, "../../../swarm.ts"))};
import * as zod from ${JSON.stringify(resolve(import.meta.dir, "../../../../tooling/node_modules/@oh-my-pi/omptype/src/zod.ts"))};
import { getTaskSchema } from ${JSON.stringify(resolve(import.meta.dir, "../../../../tooling/node_modules/@oh-my-pi/pi-coding-agent/src/task/types.ts"))};
import { readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const request = JSON.parse(await Bun.stdin.text());
const handlers = new Map();
let prompt = "fixture";
let swarm;
let forwarded;
let nativeAccepted;
const nativeSchema = getTaskSchema({ isolationEnabled: true, batchEnabled: true, effortEnabled: true });
const task = { async execute(_id, input) {
  forwarded = input;
  nativeAccepted = nativeSchema.allows(input);
  return { details: { progress: [{ id: "Worker", agent: input.tasks[0].agent }] } };
} };
const self = { id: "Main", status: "running", session: { getToolByName: name => name === "task" ? task : undefined } };
const registry = { list: () => [self], get: id => id === "Main" ? self : undefined };
const api = {
  zod,
  pi: { AgentRegistry: { global: () => registry }, discoverAgents: async () => ({ agents: [{ name: "task", systemPrompt: prompt }, { name: "worker", systemPrompt: prompt }] }) },
  setLabel() {}, on(name, handler) { handlers.set(name, handler); },
  registerTool(tool) { if (tool.name === "swarm") swarm = tool; }, registerCommand() {}, sendMessage() {},
};
const ctx = { cwd: process.cwd(), sessionManager: {}, ui: { setStatus() {}, notify() {} }, models: { resolve: () => ({ thinking: { efforts: ["low", "medium", "high"] } }) } };
setup(api);
if (request.kind === "perf") {
  // The reconstructed reference modules are fixture files selected at runtime.
  const { default: referenceSetup } = await import(request.referencePath);
  const { default: losslessSetup } = await import(request.losslessPath);
  const referenceHandlers = new Map(), losslessHandlers = new Map();
  referenceSetup({ ...api, on(name, handler) { referenceHandlers.set(name, handler); } });
  losslessSetup({ ...api, on(name, handler) { losslessHandlers.set(name, handler); } });
  const implementations = { current: handlers.get("tool_call"), reference: referenceHandlers.get("tool_call"), lossless: losslessHandlers.get("tool_call") };
  const event = { toolName: "task", input: request.input };
  const before = await implementations.reference(event, ctx), after = await implementations.current(event, ctx);
  const quality = await implementations.lossless(event, ctx);
  const orders = [
    ["reference", "lossless", "current"], ["lossless", "current", "reference"], ["current", "reference", "lossless"],
    ["current", "lossless", "reference"], ["lossless", "reference", "current"], ["reference", "current", "lossless"],
  ];
  for (let i = 0; i < 180; i++) for (const name of orders[i % orders.length]) await implementations[name](event, ctx);
  const samples = { reference: [], current: [], lossless: [] };
  async function measure(handler) {
    const start = performance.now();
    for (let i = 0; i < 150; i++) await handler(event, ctx);
    return (performance.now() - start) / 150;
  }
  for (let i = 0; i < 18; i++) {
    for (const name of orders[i % orders.length]) samples[name].push(await measure(implementations[name]));
  }
  console.log(JSON.stringify({ before, after, quality, samples }));
} else if (request.kind === "aliasRefresh") {
  const event = { toolName: "task", input: { agent: "worker", task: "Work", solutionSpace: "Fixed" } };
  const first = await handlers.get("tool_call")(event, ctx);
  const path = join(process.env.PI_CODING_AGENT_DIR, "agents", first.input.agent + ".md");
  const original = readFileSync(path, "utf8");
  if (request.input === "delete") unlinkSync(path);
  else if (request.input === "modify") {
    writeFileSync(path, "externally changed");
    utimesSync(path, new Date(1000), new Date(1000));
  } else prompt = "changed base definition";
  const second = await handlers.get("tool_call")(event, ctx);
  console.log(JSON.stringify({ first, second, original, refreshed: readFileSync(path, "utf8") }));
} else if (request.kind === "hook") {
  const result = await handlers.get("tool_call")({ toolName: "task", input: request.input }, ctx);
  console.log(JSON.stringify({ result: result ?? null }));
} else {
  const parsed = swarm.parameters.safeParse(request.input);
  if (!parsed.success) console.log(JSON.stringify({ accepted: false }));
  else if (request.kind === "validate") console.log(JSON.stringify({ accepted: true }));
  else {
    const result = await swarm.execute("call", parsed.data, undefined, undefined, ctx);
    console.log(JSON.stringify({ accepted: true, forwarded, nativeAccepted, result }));
  }
}
`;

async function fixture(request: { kind: string; input?: unknown }): Promise<any> {
  const base = mkdtempSync(join(tmpdir(), "omp-swarm-runtime-"));
  directories.push(base);
  const agentDir = join(base, "agent");
  mkdirSync(agentDir);
  // The npm loader only searches the release cache in compiled mode. Point that
  // mode at an isolated cache of symlinks so its cleanup cannot touch user data.
  const version = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../tooling/node_modules/@oh-my-pi/pi-natives/package.json"), "utf8")).version;
  const configured = process.env.PI_NATIVES_DIR?.trim();
  const expanded = configured === "~" ? homedir() : configured?.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  const sourceRoot = expanded && isAbsolute(expanded) ? expanded
    : process.env.XDG_DATA_HOME && existsSync(join(process.env.XDG_DATA_HOME, "omp"))
      ? join(process.env.XDG_DATA_HOME, "omp", "natives")
      : join(homedir(), ".omp", "natives");
  const source = join(sourceRoot, version);
  if (!existsSync(source)) throw new Error(`Installed pi-natives ${version} cache not found: ${source}`);
  const addons = readdirSync(source).filter(name => name.startsWith(`pi_natives.${process.platform}-${process.arch}`) && name.endsWith(".node"));
  if (!addons.length) throw new Error(`No installed pi-natives addon for ${process.platform}-${process.arch} in ${source}`);
  const natives = join(base, "natives");
  const versionDir = join(natives, version);
  mkdirSync(versionDir, { recursive: true });
  for (const name of addons) symlinkSync(join(source, name), join(versionDir, name));
  writeFileSync(join(agentDir, "roster.jsonc"), JSON.stringify({
    difficulty: ["easy", "hard"],
    models: { "fixture/model": { min: "low", max: "high" } },
    roles: { implement: [{ upTo: "hard", model: "fixture/model", effort: "medium" }] },
    agents: { task: "implement", worker: "implement" },
    defaults: { role: "implement", difficulty: "easy" },
    effortHints: { lo: "easy", hi: "hard" },
    hierarchy: { mode: "off" },
  }));
  let childRequest: Record<string, unknown> = request;
  if (request.kind === "perf") {
    // Reconstruct the former lossy projection inside a temporary copy of the
    // real extension; resolution, discovery, alias writes and roster are shared.
    const extension = resolve(import.meta.dir, "../../../swarm.ts");
    let sourceText = readFileSync(extension, "utf8");
    function replaceOnce(from: string, to: string) {
      if (!sourceText.includes(from)) throw new Error("Cannot construct the reference task hook from the current extension");
      sourceText = sourceText.replace(from, to);
    }
    replaceOnce('from "./lib/roster.ts"', `from ${JSON.stringify(resolve(import.meta.dir, "../../roster.ts"))}`);
    const materializeStart = sourceText.indexOf("\tconst materialize = ");
    const materializeEnd = sourceText.indexOf("\tconst pruneAliases = ", materializeStart);
    if (materializeStart < 0 || materializeEnd < 0) throw new Error("Cannot construct the uncached reference materializer");
    sourceText = sourceText.slice(0, materializeStart) + uncachedMaterialize + "\n" + sourceText.slice(materializeEnd);
    replaceOnce("items.push(record);", "items.push({ name: record.name, agent: record.agent, task: record.task, effort: record.effort });");
    const referencePath = join(base, "reference-swarm.ts");
    writeFileSync(referencePath, sourceText);
    // Restore lossless inputs and reconstruct the first, rest/spread repair as
    // a quality-equivalent control; it is not the pre-repair broken baseline.
    replaceOnce("items.push({ name: record.name, agent: record.agent, task: record.task, effort: record.effort });", "items.push(record);");
    const start = sourceText.indexOf("\t\t\tchanged = true;");
    const end = sourceText.indexOf("\t\t\tnotes.push(", start);
    if (start < 0 || end < 0) throw new Error("Cannot construct the lossless control hook");
    sourceText = sourceText.slice(0, start) + "\t\t\tchanged = true;\n\t\t\tconst { effort, ...rest } = item;\n\t\t\trevised.push({ ...rest, agent: pinned.name });\n" + sourceText.slice(end);
    const losslessPath = join(base, "lossless-swarm.ts");
    writeFileSync(losslessPath, sourceText);
    childRequest = { ...request, referencePath, losslessPath };
  }
  const child = Bun.spawn([process.execPath, "-e", childScript], {
    cwd: base, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_NATIVES_DIR: natives, PI_COMPILED: "1" }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  child.stdin.write(JSON.stringify(childRequest));
  child.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`fixture exited ${exitCode}: ${stderr}`);
  return JSON.parse(stdout);
}

const alias = "_r.worker.fixture-model.medium";

test("scalar task routing preserves native and future metadata while consuming coarse effort", async () => {
  const input = {
    agent: "worker", name: "Alpha", task: "Implement", solutionSpace: "One fix",
    tools: ["fixtureLookup"], outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    schemaMode: "strict", isolated: true, effort: "hi", future: { nested: [1, { value: false }] },
  };
  const { result } = await fixture({ kind: "hook", input });
  const { effort, ...preserved } = input;
  expect(result.input).toEqual({ ...preserved, agent: alias });
});

test("steps tasks are routed without losing steps or nested payloads", async () => {
  const input = { agent: "worker", steps: ["Inspect", "Change"], solutionSpace: "Open design", effort: "lo", future: { options: ["a", "b"] } };
  const { result } = await fixture({ kind: "hook", input });
  expect(result.input).toEqual({ agent: alias, steps: input.steps, solutionSpace: input.solutionSpace, future: input.future });
});

test("mixed batches retain untouched aliases and unresolved siblings, including their effort", async () => {
  const routed = { agent: "worker", task: "Route", solutionSpace: "Fixed", effort: "hi", future: { x: [1, 2] } };
  const pinned = { agent: "_r.existing.model.low", task: "Pinned", solutionSpace: "Fixed", effort: "lo", tools: ["fixtureLookup"] };
  const missing = { agent: "missing", task: "Unresolved", solutionSpace: "Open", effort: "med", future: { x: true } };
  const input = { context: "Shared", futureBatch: { n: 1 }, tasks: [routed, pinned, missing] };
  const { result } = await fixture({ kind: "hook", input });
  expect(result.input).toEqual({ ...input, tasks: [{ agent: alias, task: "Route", solutionSpace: "Fixed", future: routed.future }, pinned, missing] });
});

test("explicit native model selectors bypass routing while blank selectors do not", async () => {
  const explicit = { agent: "worker", task: "Native", solutionSpace: "Fixed", model: "provider/model", effort: "hi" };
  const array = { ...explicit, model: ["", "provider/other"] };
  const blank = { ...explicit, model: "  " };
  const { result } = await fixture({ kind: "hook", input: { context: "Shared", tasks: [explicit, array, blank] } });
  expect(result.input.tasks).toEqual([explicit, array, { agent: alias, task: "Native", solutionSpace: "Fixed", model: "  " }]);
  expect((await fixture({ kind: "hook", input: explicit })).result).toBeNull();
});

test("swarm member validation rejects missing and blank solutionSpace", async () => {
  for (const solutionSpace of [undefined, "  "]) {
    const member = { agent: "worker", task: "Do work", ...(solutionSpace === undefined ? {} : { solutionSpace }) };
    expect((await fixture({ kind: "validate", input: { op: "spawn", group: "g", context: "Shared", members: [member] } })).accepted).toBe(false);
  }
});

test("swarm forwards full assignments accepted by the installed native batch schema", async () => {
  const outputSchema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
  const members = [outputSchema, "string", true, null].map((schema, i) => ({
    name: `Worker${i}`, agent: "worker", task: `Work ${i}`, solutionSpace: "One design",
    tools: ["fixtureLookup"], outputSchema: schema, schemaMode: "strict", isolated: true,
    role: "implement", difficulty: "hard", model: "fixture/model", effort: "medium",
  }));
  const result = await fixture({ kind: "spawn", input: { op: "spawn", group: "team", context: "Shared context", members } });
  expect(result.accepted).toBe(true);
  expect(result.nativeAccepted).toBe(true);
  expect(result.result.isError).not.toBe(true);
  expect(result.forwarded).toEqual({
    context: "[swarm group: team]\nShared context",
    tasks: members.map(({ role, difficulty, model, effort, ...assignment }) => ({ ...assignment, agent: alias })),
  });
});


test("routing refreshes deleted or externally changed aliases and changed base definitions", async () => {
  for (const change of ["delete", "modify", "definition"]) {
    const { first, second, original, refreshed } = await fixture({ kind: "aliasRefresh", input: change });
    expect(first.input.agent).toBe(alias);
    expect(second.input.agent).toBe(alias);
    if (change === "definition") {
      expect(refreshed).toContain("changed base definition");
      expect(refreshed).not.toEqual(original);
    } else expect(refreshed).toEqual(original);
  }
});
test("records warmed routing cost against reconstructed uncached baselines", async () => {
  const input = { context: "Shared", tasks: [
    { agent: "worker", name: "Alpha", task: "One", solutionSpace: "Fixed", tools: ["fixtureLookup"], effort: "hi" },
    { agent: "worker", name: "Beta", task: "Two", solutionSpace: "Open", outputSchema: { type: "object" }, effort: "lo" },
  ] };
  const { before, after, quality, samples } = await fixture({ kind: "perf", input });
  expect(before.input.tasks.map((item: { agent: string }) => item.agent)).toEqual([alias, alias]);
  expect(before.input.tasks[0].solutionSpace).toBeUndefined();
  expect(after.input.tasks).toEqual(input.tasks.map(({ effort, ...item }) => ({ ...item, agent: alias })));
  expect(quality.input).toEqual(after.input);
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const paired = (base: number[]) => samples.current.map((value: number, index: number) => value - base[index]);
  console.log(`routing benchmark ms/call (18 balanced samples, 150 calls/sample): ${JSON.stringify(samples)}`);
  console.log(`routing medians ms/call: uncached-broken-projection=${median(samples.reference).toFixed(4)}, uncached-lossless-rest-spread=${median(samples.lossless).toFixed(4)}, current=${median(samples.current).toFixed(4)}; median paired current-minus-broken=${median(paired(samples.reference)).toFixed(4)}, current-minus-lossless=${median(paired(samples.lossless)).toFixed(4)}`);
}, 60_000);
