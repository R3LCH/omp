import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContract, requestSource, sourceReference } from "../contracts.ts";
import { compareRegression, regressionCommand, regressionProblems } from "../regression.ts";
import { parseJUnit } from "../reports.ts";
import { TaskStore } from "../store.ts";
import type { Receipt, RegressionBaseline, Requirement, Snapshot, TaskRecord } from "../types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-regression-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new TaskStore(join(root, "tasks.db")); cleanups.push(() => store.close());
  const source = store.putSource(requestSource("session", "entry", "Preserve existing consumers", "user_message"));
  const requirement: Requirement = { id: "A", text: "Preserve behavior", owner: "owner", state: "verified", verification: "test", paths: ["src"], links: [], evidence: ["new"] };
  const snap: Snapshot = { root, paths: ["src"], digest: "a".repeat(64), files: 1 };
  const testSnapshot: Snapshot = { ...snap, paths: ["tests"], digest: "b".repeat(64) };
  const receipt: Receipt = { id: "new", toolCallId: "call", sessionId: "session", command: "bun test --reporter-outfile /tmp/new.xml", cwd: root, kind: "test", outcome: "passed", exitCode: 0, summary: "passed", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z", before: snap, after: snap, outputPath: join(root, "out") };
  const baseline: RegressionBaseline = { id: "base", taskId: "task", receiptId: "old", command: "bun test --reporter-outfile {{report}}", cwd: root, environment: "bun-fixture", paths: ["src"], testPaths: ["tests"], contractPaths: [], capturedAt: "2026-01-01T00:00:00.000Z", before: snap, testSnapshot };
  const task: TaskRecord = { version: 1, id: "task", revision: 0, root, ownerSessionId: "session", status: "active", intent: "Preserve", nonGoals: [], requirements: [requirement], principles: [], decisions: [], findings: [], receipts: [receipt], deadEnds: [], nextAction: "Verify", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", contract: createContract([requirement], [sourceReference(source)]) };
  return { root, store, task, receipt, baseline, testSnapshot };
}
function report(entries: Array<[string, "passed" | "failed" | "skipped"]>) {
  const cases = entries.map(([name, outcome]) => `<testcase classname="consumer" name="${name}">${outcome === "failed" ? "<failure/>" : outcome === "skipped" ? "<skipped/>" : ""}</testcase>`).join("");
  return parseJUnit(`<testsuite>${cases}</testsuite>`);
}

test("compares original identities without misclassifying preexisting failures", () => {
  const f = fixture();
  const old = report([["regression", "passed"], ["known", "failed"], ["removed", "passed"], ["disabled", "passed"], ["same", "passed"]]);
  const current = report([["regression", "failed"], ["known", "failed"], ["disabled", "skipped"], ["same", "passed"], ["new-failure", "failed"]]);
  const result = compareRegression(f.baseline, old, f.receipt, current, { command: f.baseline.command, environment: f.baseline.environment, tests: f.testSnapshot });
  const id = (name: string) => JSON.stringify(["consumer", name]);
  expect(result.comparable).toBe(true);
  expect(result.introducedFailures).toEqual([id("regression")]);
  expect(result.preexistingFailures).toEqual([id("known")]);
  expect(result.addedFailures).toEqual([id("new-failure")]);
  expect(result.removed).toEqual([id("removed")]);
  expect(result.skipped).toEqual([id("disabled")]);
});

test("changed selection, cwd, environment or snapshot scope is incomparable, not a fabricated failure", () => {
  const f = fixture(), original = report([["case", "passed"]]), current = report([["case", "failed"]]);
  const options = { command: f.baseline.command, environment: f.baseline.environment, tests: f.testSnapshot };
  const cases: Array<[Receipt, typeof options]> = [
    [f.receipt, { ...options, command: "different runner" }],
    [{ ...f.receipt, cwd: join(f.root, "elsewhere") }, options],
    [f.receipt, { ...options, environment: "other runtime" }],
    [{ ...f.receipt, before: { ...f.receipt.before, paths: ["other"] } }, options],
    [{ ...f.receipt, before: { ...f.receipt.before, root: "/other" } }, options],
  ];
  for (const [receipt, changed] of cases) {
    const result = compareRegression(f.baseline, original, receipt, current, changed);
    expect(result.comparable).toBe(false);
    expect(result.reason).toBeDefined();
    expect(result.introducedFailures).toEqual([]);
  }
});

test("only the allocated report path is normalized in the runner identity", () => {
  const f = fixture();
  expect(regressionCommand(f.receipt, "/tmp/new.xml")).toBe(f.baseline.command);
  expect(() => regressionCommand(f.receipt, "/tmp/not-written.xml")).toThrow();
  expect(regressionCommand({ ...f.receipt, command: "bun test other.xml --reporter-outfile /tmp/new.xml" }, "/tmp/new.xml")).toBe("bun test other.xml --reporter-outfile {{report}}");
});

test("completion needs a comparable passing and associated result; changed tests and public inputs require review", () => {
  const f = fixture(), original = report([["case", "passed"]]);
  const comparison = compareRegression(f.baseline, original, f.receipt, original, { command: f.baseline.command, environment: f.baseline.environment, tests: f.testSnapshot });
  f.task.contract!.baselines!.push(f.baseline);
  expect(regressionProblems(f.task).length).toBeGreaterThan(0);
  f.task.contract!.comparisons!.push(comparison);
  expect(regressionProblems(f.task)).toEqual([]);
  f.task.requirements[0].evidence = [];
  expect(regressionProblems(f.task).some(item => item.includes("associate"))).toBe(true);
  f.task.requirements[0].evidence = [f.receipt.id];
  f.task.receipts[0].outcome = "failed";
  expect(regressionProblems(f.task).some(item => item.includes("passing"))).toBe(true);
  f.task.receipts[0].outcome = "passed";
  comparison.changedTests = true; comparison.changedContracts = true;
  expect(regressionProblems(f.task).some(item => item.includes("integrity"))).toBe(true);
  expect(regressionProblems(f.task).some(item => item.includes("public"))).toBe(true);
});

test("original baselines and comparison history are immutable across store mutations", () => {
  const f = fixture(), original = report([["case", "passed"]]);
  f.task.receipts.push({ ...f.receipt, id: "old", toolCallId: "old-call" });
  const initial = f.store.create(f.task);
  const oldRef = f.store.putTestReport(initial.id, "old", original);
  const newRef = f.store.putTestReport(initial.id, f.receipt.id, original);
  const stored = f.store.mutate(initial.id, initial.revision, draft => {
    draft.contract!.testReports = { old: oldRef, [f.receipt.id]: newRef };
    draft.contract!.baselines!.push(f.baseline);
    draft.contract!.comparisons!.push(compareRegression(f.baseline, original, f.receipt, original, { command: f.baseline.command, environment: f.baseline.environment, tests: f.testSnapshot }));
  });
  for (const change of [
    (draft: TaskRecord) => { draft.contract!.baselines![0].command = "replacement"; },
    (draft: TaskRecord) => { draft.contract!.baselines = []; },
    (draft: TaskRecord) => { draft.contract!.comparisons = []; },
  ]) {
    expect(() => f.store.mutate(stored.id, stored.revision, change)).toThrow();
    expect(f.store.get(stored.id)).toEqual(stored);
  }
});
