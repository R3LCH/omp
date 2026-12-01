import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { amendRequirements, createContract, requestSource, sourceReference } from "../contracts.ts";
import { impactProblems, parseReferencePaths, parseRenamePaths, setImpact, validateNavigation } from "../impact.ts";
import { TaskStore } from "../store.ts";
import type { FeatureStage, NavigationObservation, Requirement, RequirementImpact, TaskRecord } from "../types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-impact-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new TaskStore(join(root, "tasks.db")); cleanups.push(() => store.close());
  const source = store.putSource(requestSource("session", "user-1", "Update public behavior", "user_message"));
  const requirement: Requirement = { id: "A", text: "Consumer behavior", owner: "owner", state: "verified", verification: "test", paths: ["src/api.ts"], evidence: [], links: [
    { id: "entry", description: "Entry", paths: ["src/entry.ts"], state: "verified", evidence: [] },
    { id: "consumer", description: "Consumer", paths: ["src/client.ts"], state: "verified", evidence: [] },
    { id: "life", description: "Restart", paths: ["src/api.ts"], state: "verified", evidence: [] },
  ] };
  const task: TaskRecord = { version: 1, id: "impact", revision: 0, root, ownerSessionId: "session", status: "active", intent: "Update", nonGoals: [], requirements: [requirement], principles: [], decisions: [], findings: [], receipts: [], deadEnds: [], nextAction: "Inspect", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", contract: createContract([requirement], [sourceReference(source)]) };
  const created = store.create(task);
  const observation: NavigationObservation = { id: "nav", toolCallId: "call", sessionId: "session", file: "src/api.ts", symbol: "calculate", action: "references", status: "complete", paths: ["src/api.ts", "src/client.ts"], snapshot: { root, paths: ["src/api.ts", "src/client.ts"], digest: "digest", files: 2 }, outputPath: join(root, "navigation.txt") };
  const stages: FeatureStage[] = [{ role: "entry", path: "src/entry.ts", linkId: "entry" }, ...(["application", "state", "consumer", "surface"] as const).map(role => ({ role, notApplicableReason: "Not affected" }))];
  const impact: RequirementImpact = { requirementId: "A", revision: 1, scope: "public_contract", reason: "Export changed", stages, contracts: [{ id: "api", file: "src/api.ts", symbol: "calculate", navigationId: "nav", consumers: [{ path: "src/client.ts", disposition: "migrated", linkId: "consumer" }] }], lifecycle: [{ kind: "restart", linkId: "life" }] };
  return { root, store, created, source, observation, impact };
}

test("public changes require dispositions for all observed consumers and verified integration", () => {
  const f = fixture();
  const analysed = f.store.mutate(f.created.id, f.created.revision, draft => {
    draft.contract!.navigation!.push(f.observation);
    setImpact(draft, { ...f.impact, contracts: [{ ...f.impact.contracts[0], consumers: [] }] });
  });
  expect(impactProblems(analysed).some(item => item.includes("src/client.ts"))).toBe(true);
  const resolved = f.store.mutate(analysed.id, analysed.revision, draft => setImpact(draft, f.impact));
  expect(impactProblems(resolved)).toEqual([]);
  const unverified = structuredClone(resolved);
  unverified.requirements[0].links.find(link => link.id === "consumer")!.state = "pending";
  expect(impactProblems(unverified).some(item => item.includes("src/client.ts"))).toBe(true);
});

test("stage links must exist, and declared stages must be covered by verified paths", () => {
  const f = fixture();
  const invalid = structuredClone(f.impact); invalid.stages[0].linkId = "missing";
  expect(() => f.store.mutate(f.created.id, f.created.revision, draft => setImpact(draft, invalid))).toThrow();
  const mismatch = structuredClone(f.impact); mismatch.stages[0].path = "src/other.ts";
  const task = f.store.mutate(f.created.id, f.created.revision, draft => { draft.contract!.navigation!.push(f.observation); setImpact(draft, mismatch); });
  expect(impactProblems(task).some(item => item.includes("src/other.ts"))).toBe(true);
});

test("unknown or incomplete navigation cannot justify a public-contract assessment", () => {
  const f = fixture();
  const missing = f.store.mutate(f.created.id, f.created.revision, draft => setImpact(draft, f.impact));
  expect(impactProblems(missing).some(item => item.includes("native consumer analysis"))).toBe(true);
  const incomplete = f.store.mutate(missing.id, missing.revision, draft => { draft.contract!.navigation!.push({ ...f.observation, status: "incomplete", reason: "truncated" }); });
  expect(impactProblems(incomplete).some(item => item.includes("native consumer analysis"))).toBe(true);
});

test("amendment makes an older assessment stale, and recorded impact cannot silently narrow", () => {
  const f = fixture();
  const assessed = f.store.mutate(f.created.id, f.created.revision, draft => { draft.contract!.navigation!.push(f.observation); setImpact(draft, f.impact); });
  const changed = f.store.mutate(assessed.id, assessed.revision, draft => amendRequirements(draft, [{ ...draft.requirements[0], text: "Revised behavior" }], [f.source.id], "clarified"));
  expect(impactProblems(changed).some(item => item.includes("revision"))).toBe(true);
  const narrower: RequirementImpact = { requirementId: "A", revision: 2, scope: "local", reason: "Claimed local", stages: [], contracts: [], lifecycle: [] };
  expect(() => f.store.mutate(changed.id, changed.revision, draft => setImpact(draft, narrower))).toThrow();
  const dropped = structuredClone(f.impact); dropped.revision = 2; dropped.contracts[0].consumers = [];
  expect(() => f.store.mutate(changed.id, changed.revision, draft => setImpact(draft, dropped))).toThrow();
});

test("persisted native observations cannot be altered or removed by a subsequent mutation", () => {
  const f = fixture();
  const observed = f.store.mutate(f.created.id, f.created.revision, draft => { draft.contract!.navigation!.push(f.observation); });
  for (const change of [(task: TaskRecord) => { task.contract!.navigation![0].paths = []; }, (task: TaskRecord) => { task.contract!.navigation = []; }]) {
    expect(() => f.store.mutate(observed.id, observed.revision, change)).toThrow();
    expect(f.store.get(observed.id)).toEqual(observed);
  }
});

test("malformed navigation is rejected rather than treated as completed analysis", () => {
  const f = fixture();
  expect(() => validateNavigation({ ...f.observation, status: "incomplete", reason: undefined })).toThrow();
  expect(() => validateNavigation({ ...f.observation, paths: ["../escape.ts"] })).toThrow();
  expect(() => validateNavigation({ ...f.observation, snapshot: undefined })).toThrow();
});

test("native references parser uses locations, not indented code snippets", () => {
  const root = "/fixture/project";
  const output = "Found 3 reference(s):\n  src/api.ts:12:4\n    12: const x = foo();\n  src/client.ts:5:8\n    5: foo();\n  src/client.ts:6:2\n    6: foo();\n";
  expect(parseReferencePaths(output, root, root)).toEqual({ paths: ["src/api.ts", "src/client.ts"] });
});

test("empty, zero, truncated and out-of-root references remain incomplete", () => {
  const root = "/fixture/project";
  for (const output of ["", "Found 0 reference(s):\n", "Found 2 reference(s):\n  src/api.ts:1:2\n", "Found 1 reference(s):\n  ../outside.ts:3:4\n", "unexpected schema"]) {
    const result = parseReferencePaths(output, root, root);
    expect(result.paths).toEqual([]);
    expect(result.reason).toBeDefined();
  }
});

test("rename previews reject unsupported resource operations and server errors", () => {
  const root = "/fixture/project";
  expect(parseRenamePaths("Rename preview:\n  src/a.ts: 1 edit\n  CREATE src/new.ts\n", root, root, ["src/a.ts"], false).reason).toBeDefined();
  expect(parseRenamePaths("Rename preview:\n  Server notes:\n    server failed\n", root, root, ["src/a.ts"], true).reason).toBeDefined();
  expect(parseRenamePaths("Rename preview:\n  src/a.ts: 1 edit\n", root, root, ["src/a.ts"], false).paths).toEqual(["src/a.ts"]);
  expect(parseRenamePaths("Rename preview:\n  No LSP edits would be applied\n", root, root, ["src/a.ts", "../outside.ts"], true).reason).toBeDefined();
});
