import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { behaviorProblems, collectBehaviorEvidence, compileBehaviorClaims, setBehaviorPlan, validateBehaviorPlan } from "../behavior.ts";
import { completionProblems } from "../workflow.ts";
import { acknowledgeWorker, amendRequirements, assignWorkers, createContract, requestSource, sourceReference } from "../contracts.ts";
import { parseJUnit } from "../reports.ts";
import { TaskStore } from "../store.ts";
import type { BehaviorEvidence, BehaviorPlan, CheckSpecification, Receipt, Requirement, TaskRecord } from "../types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-behavior-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new TaskStore(join(root, "tasks.db")); cleanups.push(() => store.close());
  const source = store.putSource(requestSource("session", "entry", "Observed consumer behavior", "user_message"));
  const req: Requirement = { id: "A", text: "Customer sees result", owner: "owner", state: "verified", verification: "test", paths: ["src"], links: [], evidence: ["receipt"] };
  const task: TaskRecord = { version: 1, id: "task", revision: 0, root, ownerSessionId: "session", status: "active", intent: "Deliver result", nonGoals: [], requirements: [req], principles: [], decisions: [], findings: [], receipts: [], deadEnds: [], nextAction: "Verify", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", contract: createContract([req], [sourceReference(source)]) };
  const plan: BehaviorPlan = { requirementId: "A", revision: 1, surface: "none", journey: "Consumer sees calculated result", assertions: [{ id: "result", kind: "test", description: "Result is correct", testId: JSON.stringify(["consumer", "result"]) }], states: [] };
  const snapshot = { root, paths: ["src"], digest: "a".repeat(64), files: 1 };
  const receipt: Receipt = { id: "receipt", toolCallId: "call", sessionId: "session", command: "bun test", cwd: root, kind: "test", outcome: "passed", exitCode: 0, summary: "1 pass", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z", before: snapshot, after: snapshot, outputPath: join(root, "output") };
  return { root, store, source, task, plan, receipt };
}
function report(name: string, skipped = false) {
  return parseJUnit(`<testsuite tests="1" skipped="${skipped ? 1 : 0}"><testcase classname="consumer" name="${name}">${skipped ? "<skipped/>" : ""}</testcase></testsuite>`);
}
function spec(task: TaskRecord, kind: CheckSpecification["kind"] = "test"): CheckSpecification {
  return { kind, claims: compileBehaviorClaims(task, [{ requirementId: "A", assertions: ["result"] }], kind, "bun test") };
}

test("passing execution alone, unrelated tests, skips and wrong evidence types cannot prove a planned behavior", () => {
  const f = fixture(); setBehaviorPlan(f.task, f.plan); f.task.receipts.push(f.receipt);
  expect(behaviorProblems(f.task).length).toBeGreaterThan(0);
  expect(() => spec(f.task, "build")).toThrow();
  for (const artifact of [undefined, report("unrelated"), report("result", true)]) {
    const evidence = collectBehaviorEvidence(f.task, f.receipt, spec(f.task), artifact, "1 pass", []);
    expect(evidence[0].assertions).toEqual([]);
    expect(evidence[0].incompleteReason).toBeDefined();
  }
  const evidence = collectBehaviorEvidence(f.task, f.receipt, spec(f.task), report("result"), "", []);
  f.task.contract!.behaviorEvidence!.push(...evidence);
  expect(behaviorProblems(f.task)).toEqual([]);
});

test("incomplete observations identify exact missing identities and outcomes", () => {
  const f = fixture();
  setBehaviorPlan(f.task, f.plan);
  const wrongSuite = parseJUnit('<testsuite><testcase classname="other" name="result"/></testsuite>');
  const missing = collectBehaviorEvidence(f.task, f.receipt, spec(f.task), wrongSuite, "", [])[0];
  expect(missing.assertions).toEqual([]);
  expect(missing.incompleteReason).toContain('expected native test ["consumer","result"]');
  expect(missing.incompleteReason).toContain('other');
  expect(collectBehaviorEvidence(f.task, f.receipt, spec(f.task), undefined, "", [])[0].incompleteReason).toContain("no native test report");
  expect(collectBehaviorEvidence(f.task, f.receipt, spec(f.task), report("result", true), "", [])[0].incompleteReason).toContain("skipped");
  f.task.contract!.behaviorEvidence!.push(missing);
  f.task.receipts.push(f.receipt);
  expect(behaviorProblems(f.task).length).toBeGreaterThan(0);
});

test("proof binds plan revision and candidate snapshot rather than surviving changed inputs", () => {
  const f = fixture(); setBehaviorPlan(f.task, f.plan); f.task.receipts.push(f.receipt);
  const claims = spec(f.task);
  f.task.contract!.behaviorEvidence!.push(...collectBehaviorEvidence(f.task, f.receipt, claims, report("result"), "", []));
  expect(behaviorProblems(f.task)).toEqual([]);
  f.task.receipts[0] = { ...f.receipt, before: { ...f.receipt.before, digest: "b".repeat(64) } };
  expect(behaviorProblems(f.task).length).toBeGreaterThan(0);
  amendRequirements(f.task, [{ ...f.task.requirements[0] }], [f.source.id], "Clarify journey");
  expect(behaviorProblems(f.task).some(item => item.includes("predates"))).toBe(true);
  expect(collectBehaviorEvidence(f.task, f.receipt, claims, report("result"), "", [])[0].assertions).toEqual([]);
});

test("supplemental receipt kinds require current, complete behavioral proof without replacing primary verification", () => {
  const f = fixture();
  const command = "bun -e 'console.log(3)'";
  const plan: BehaviorPlan = { ...f.plan, assertions: [
    ...f.plan.assertions,
    { id: "cli", kind: "cli", description: "CLI displays the result", command, expectedOutput: "3" },
  ] };
  setBehaviorPlan(f.task, plan);
  const cli: Receipt = { ...f.receipt, id: "cli-receipt", toolCallId: "cli-call", command, kind: "command" };
  f.task.requirements[0].evidence = [f.receipt.id, cli.id];
  f.task.requirements[0].links = [{ id: "consumer-link", description: "Result reaches the consumer", paths: ["src"], state: "verified", evidence: [f.receipt.id] }];
  f.task.receipts.push(f.receipt, cli);
  const testSpec = spec(f.task);
  const cliSpec: CheckSpecification = { kind: "cli", claims: compileBehaviorClaims(f.task, [{ requirementId: "A", assertions: ["cli"] }], "cli", command) };
  f.task.contract!.behaviorEvidence!.push(
    ...collectBehaviorEvidence(f.task, f.receipt, testSpec, report("result"), "", []),
    ...collectBehaviorEvidence(f.task, cli, cliSpec, undefined, "3\n", []),
  );
  f.task.contract!.receiptRevisions[f.receipt.id] = { A: 1 };
  f.task.contract!.receiptRevisions[cli.id] = { A: 1 };
  const requirementProblems = (task: TaskRecord, fresh = (_receipt: Receipt) => true) =>
    completionProblems(task, fresh).filter(problem => problem.startsWith("requirement A:"));
  expect(requirementProblems(f.task)).toEqual([]);
  expect(behaviorProblems(f.task)).toEqual([]);
  const commandPrimary = structuredClone(f.task);
  commandPrimary.requirements[0].verification = "command";
  expect(requirementProblems(commandPrimary)).toEqual([]);
  commandPrimary.requirements[0].evidence = [f.receipt.id];
  expect(requirementProblems(commandPrimary).length).toBeGreaterThan(0);

  const mutations: Array<(task: TaskRecord) => void> = [
    task => { task.contract!.behaviorEvidence = task.contract!.behaviorEvidence!.filter(item => item.receiptId !== cli.id); },
    task => { task.contract!.behaviorEvidence![1].requirementId = "another"; },
    task => { task.contract!.behaviorEvidence![1].revision++; },
    task => { task.contract!.behaviors![0].journey = "A changed journey"; },
    task => { task.contract!.behaviorEvidence![1].candidateDigest = "b".repeat(64); },
    task => { task.contract!.behaviorEvidence![1].incompleteReason = "Observation incomplete"; },
    task => { task.contract!.behaviorEvidence![1].kind = "test"; },
    task => { task.contract!.behaviorEvidence![1].assertions = ["not-planned"]; },
    task => { task.contract!.behaviorEvidence![1].assertions = []; },
    task => { task.receipts[1].outcome = "failed"; task.receipts[1].exitCode = 1; },
    task => { task.requirements[0].evidence = [cli.id]; },
  ];
  for (const mutate of mutations) {
    const task = structuredClone(f.task); mutate(task);
    expect(requirementProblems(task).length).toBeGreaterThan(0);
  }
  expect(requirementProblems(f.task, item => item.id !== cli.id).length).toBeGreaterThan(0);
});

test("plan changes require amendment, preserve assertions, and precede worker acknowledgment", () => {
  const f = fixture(); setBehaviorPlan(f.task, f.plan);
  expect(() => setBehaviorPlan(f.task, { ...f.plan, journey: "Changed journey" })).toThrow();
  assignWorkers(f.task, [{ id: "Worker", requirementIds: ["A"], ownedPaths: ["src"] }]);
  acknowledgeWorker(f.task, "Worker", "worker-session", f.task.contract!.workers[0].revision);
  amendRequirements(f.task, [{ ...f.task.requirements[0] }], [f.source.id], "Updated user contract");
  const changed = { ...f.plan, revision: 2, journey: "Changed journey" };
  expect(() => setBehaviorPlan(f.task, { ...changed, assertions: [{ id: "different", kind: "test", description: "Other", testId: JSON.stringify(["suite", "test"]) }] })).toThrow();
  setBehaviorPlan(f.task, changed);
  expect(f.task.contract!.behaviors![0].revision).toBe(2);
});

test("browser journeys require real primary/success proof without boilerplate for inapplicable states", () => {
  const f = fixture();
  const browser: BehaviorPlan = { requirementId: "A", revision: 1, surface: "browser", url: "http://localhost:3000/cart", journey: "Customer checks cart", assertions: [{ id: "result", kind: "browser", description: "Cart is visible", testId: JSON.stringify(["consumer", "result"]) }], states: [
    { state: "primary", assertionId: "result" }, { state: "success", assertionId: "result" },
    ...(["loading", "empty", "error", "recovery", "keyboard", "responsive"] as const).map(state => ({ state, notApplicableReason: "Not applicable to this static view" })),
  ] };
  expect(() => validateBehaviorPlan(browser, f.task.requirements[0])).not.toThrow();
  expect(() => validateBehaviorPlan({ ...browser, states: browser.states.slice(0, 2) }, f.task.requirements[0])).not.toThrow();
  expect(() => validateBehaviorPlan({ ...browser, states: browser.states.filter(s => s.state !== "success") }, f.task.requirements[0])).toThrow();
  expect(() => validateBehaviorPlan({ ...browser, states: [{ state: "primary", notApplicableReason: "No primary" }, ...browser.states.slice(1)] }, f.task.requirements[0])).toThrow();
  expect(() => validateBehaviorPlan({ ...browser, states: browser.states.map(item => item.state === "success" ? { state: "success", notApplicableReason: "No success" } : item) }, f.task.requirements[0])).toThrow();
});

test("browser evidence requires native runner, matching URL, keyboard input and two widths on the exact test", () => {
  const f = fixture();
  const id = JSON.stringify(["consumer", "result"]), url = "http://localhost:3000/cart";
  const plan: BehaviorPlan = { requirementId: "A", revision: 1, surface: "browser", url, journey: "Keyboard user checks cart across viewports", assertions: [{ id: "result", kind: "browser", description: "Cart responds", testId: id }], states: [
    ...(["primary", "success", "keyboard", "responsive"] as const).map(state => ({ state, assertionId: "result" })),
    ...(["loading", "empty", "error", "recovery"] as const).map(state => ({ state, notApplicableReason: "Not applicable to static cart" })),
  ] };
  setBehaviorPlan(f.task, plan);
  const check: CheckSpecification = { kind: "browser", claims: compileBehaviorClaims(f.task, [{ requirementId: "A", assertions: ["result"] }], "browser", "bun test"), browserRunner: true };
  const artifact = parseJUnit(`<testsuite tests="1"><testcase classname="consumer" name="result"><properties><property name="url" value="${url}"/><property name="input" value="keyboard"/></properties></testcase></testsuite>`);
  const images: BehaviorEvidence["screenshots"] = [320, 1280].map(width => ({ testId: id, path: `shot-${width}.png`, digest: "c".repeat(64), width, height: 800 }));
  const collect = (specification: CheckSpecification, testReport = artifact, screenshots = images) => collectBehaviorEvidence(f.task, f.receipt, specification, testReport, "", screenshots)[0];
  expect(collectBehaviorEvidence(f.task, f.receipt, check, undefined, "", images)[0].assertions).toEqual([]);
  expect(collectBehaviorEvidence(f.task, { ...f.receipt, outcome: "failed" }, check, artifact, "", images)[0].assertions).toEqual([]);
  const failed = structuredClone(artifact); failed.cases[0].outcome = "failed";
  expect(collect(check, failed).assertions).toEqual([]);
  const skipped = structuredClone(artifact); skipped.cases[0].outcome = "skipped";
  expect(collect(check, skipped).assertions).toEqual([]);
  expect(collect(check, report("unrelated")).assertions).toEqual([]);
  expect(collect(check, artifact, []).assertions).toEqual([]);
  expect(collect({ ...check, browserRunner: false }).assertions).toEqual([]);
  const wrongUrl = structuredClone(artifact); wrongUrl.cases[0].properties.url = "http://localhost:3000/other";
  expect(collect(check, wrongUrl).assertions).toEqual([]);
  const mouse = structuredClone(artifact); mouse.cases[0].properties.input = "mouse";
  expect(collect(check, mouse).assertions).toEqual([]);
  expect(collect(check, artifact, images.slice(0, 1)).assertions).toEqual([]);
  expect(collect(check, artifact, [images[0], { ...images[1], testId: JSON.stringify(["consumer", "other"]) }]).assertions).toEqual([]);
  expect(collect(check).assertions).toEqual(["result"]);
});

test("stored native behavioral provenance cannot be rewritten or removed", () => {
  const f = fixture(); setBehaviorPlan(f.task, f.plan);
  const evidence = collectBehaviorEvidence(f.task, f.receipt, spec(f.task), report("result"), "", []);
  f.task.receipts.push(f.receipt); f.task.contract!.behaviorEvidence!.push(...evidence);
  const stored = f.store.create(f.task);
  expect(() => f.store.mutate(stored.id, stored.revision, draft => { draft.contract!.behaviorEvidence![0].candidateDigest = "b".repeat(64); })).toThrow();
  expect(() => f.store.mutate(stored.id, stored.revision, draft => { draft.contract!.behaviorEvidence = []; })).toThrow();
  expect(f.store.get(stored.id)).toEqual(stored);
});

test("full JUnit roster survives reopening without inflating task metadata or allowing rewrites", () => {
  const f = fixture();
  const stored = f.store.create(f.task);
  const original = report("result");
  const summary = f.store.putTestReport(stored.id, "receipt", original);
  const updated = f.store.mutate(stored.id, stored.revision, draft => { draft.contract!.testReports!["receipt"] = summary; });
  expect(updated.contract!.testReports!["receipt"].caseCount).toBe(1);
  expect("cases" in updated.contract!.testReports!["receipt"]).toBe(false);
  expect(f.store.getTestReport(stored.id, "receipt")).toEqual(original);
  expect(() => f.store.putTestReport(stored.id, "receipt", report("unrelated"))).toThrow();
  f.store.close();
  const reopened = new TaskStore(join(f.root, "tasks.db")); cleanups.push(() => reopened.close());
  expect(reopened.get(stored.id)?.contract?.testReports?.receipt).toEqual(summary);
  expect(reopened.getTestReport(stored.id, "receipt")).toEqual(original);
});
