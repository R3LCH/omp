import type { Receipt, RegressionBaseline, RegressionComparison, Snapshot, TaskRecord, TestReport } from "./types.ts";
import { impactPath } from "./impact.ts";
import { candidateCurrent } from "./candidate.ts";

function ensure(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(`Invalid regression contract: ${message}`); }
function text(value: unknown): value is string { return typeof value === "string" && !!value.trim(); }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(text) && new Set(value).size === value.length; }
function exact(value: Record<string, unknown>, keys: string[]): void { ensure(Object.keys(value).every(key => keys.includes(key)), "unknown field"); }
function validateSnapshot(value: unknown): asserts value is Snapshot {
  ensure(object(value) && text(value.root) && strings(value.paths) && typeof value.digest === "string" && /^[a-f0-9]{64}$/.test(value.digest) && Number.isSafeInteger(value.files) && Number(value.files) >= 0, "invalid original input snapshot");
}

/** Report paths are unique execution artifacts, never part of the test selection identity. */
export function regressionCommand(receipt: Receipt, reportPath: string): string {
  ensure(text(reportPath) && receipt.command.includes(reportPath), "native check did not write its allocated report path");
  return receipt.command.replaceAll(reportPath, "{{report}}");
}

export function compareRegression(baseline: RegressionBaseline, original: TestReport, receipt: Receipt, current: TestReport, options: {
  command: string; environment: string; tests: Snapshot; contracts?: Snapshot;
}): RegressionComparison {
  const result: RegressionComparison = { baselineId: baseline.id, receiptId: receipt.id, comparable: true,
    introducedFailures: [], preexistingFailures: [], addedFailures: [], removed: [], skipped: [],
    changedTests: baseline.testSnapshot.digest !== options.tests.digest,
    changedContracts: baseline.contractSnapshot?.digest !== options.contracts?.digest };
  if (baseline.command !== options.command || baseline.cwd !== receipt.cwd || baseline.environment !== options.environment || baseline.before.root !== receipt.before.root || JSON.stringify(baseline.paths) !== JSON.stringify(receipt.before.paths)) {
    result.comparable = false;
    result.reason = "Runner selection, cwd, environment or watched input scope differs from the immutable baseline; no regression verdict is available.";
    return result;
  }
  const before = new Map(original.cases.map(item => [item.id, item.outcome]));
  const after = new Map(current.cases.map(item => [item.id, item.outcome]));
  for (const [id, outcome] of before) {
    const next = after.get(id);
    if (next === undefined) result.removed.push(id);
    else if (next === "skipped" && outcome !== "skipped") result.skipped.push(id);
    else if (next === "failed" || next === "error") {
      if (outcome === "failed" || outcome === "error") result.preexistingFailures.push(id);
      else result.introducedFailures.push(id);
    }
  }
  for (const [id, outcome] of after) if (!before.has(id) && (outcome === "failed" || outcome === "error")) result.addedFailures.push(id);
  if (current.errors > 0 || current.cases.length === 0) {
    result.comparable = false;
    result.reason = "Current report has collection errors or no observed cases; missing tests cannot establish a green comparison.";
  }
  return result;
}

export function regressionProblems(task: TaskRecord): string[] {
  const contract = task.contract;
  if (!contract) return [];
  const baselines = contract.baselines ?? [];
  const problems: string[] = [];
  if (contract.baselineRequired && !baselines.length && !contract.baselineNotApplicableReason) problems.push("task: capture the relevant native test baseline before implementation, or explain why no pre-existing test surface applies");
  for (const baseline of baselines) {
    const comparisons = contract.comparisons?.filter(item => item.baselineId === baseline.id) ?? [];
    const latest = comparisons.at(-1);
    if (!latest) { problems.push(`baseline ${baseline.id}: run the original selection against the assembled result`); continue; }
    if (!latest.comparable) { problems.push(`baseline ${baseline.id}: comparison unavailable: ${latest.reason}`); continue; }
    for (const [key, label] of [["introducedFailures", "new regressions"], ["addedFailures", "new failing tests"], ["removed", "removed test identities"], ["skipped", "previously exercised tests now skipped"]] as const) {
      if (latest[key].length) problems.push(`baseline ${baseline.id}: ${label}: ${latest[key].join(", ")}`);
    }
    const receipt = task.receipts.find(item => item.id === latest.receiptId);
    if (!receipt || receipt.before.digest !== receipt.after.digest || receipt.outcome !== "passed") problems.push(`baseline ${baseline.id}: latest comparison is not a completed passing native check`);
    if (!task.requirements.some(item => item.evidence.includes(latest.receiptId))) problems.push(`baseline ${baseline.id}: associate its current result with the affected acceptance`);
    if (latest.changedTests) {
      const candidate = contract.candidates?.at(-1);
      const review = candidate && contract.reviews?.filter(item => item.candidateId === candidate.id).at(-1);
      if (!candidate || !candidateCurrent(task, candidate) || review?.verdict !== "accepted" || review.findings?.length !== 0 || !review.reviewerSessionId || review.reviewerSessionId === task.ownerSessionId) problems.push(`baseline ${baseline.id}: test source/config changed; independent test-integrity review is required, not a replacement baseline`);
    }
    if (latest.changedContracts && !(contract.impacts ?? []).some(item => item.scope === "public_contract" && item.contracts.length > 0)) problems.push(`baseline ${baseline.id}: public contract inputs changed without a public-consumer impact contract`);
  }
  return problems;
}

export function validateRegressionState(value: Record<string, unknown>): void {
  if (value.baselineRequired !== undefined) ensure(value.baselineRequired === true, "baseline enforcement cannot be disabled");
  if (value.baselineNotApplicableReason !== undefined) ensure(text(value.baselineNotApplicableReason), "baseline inapplicability needs a concrete reason");
  if (value.implementationStartedAt !== undefined) ensure(text(value.implementationStartedAt) && Number.isFinite(Date.parse(value.implementationStartedAt)), "invalid implementation start");
  if (value.initialSnapshot !== undefined) validateSnapshot(value.initialSnapshot);
  if (value.baselines !== undefined) {
    ensure(Array.isArray(value.baselines), "baselines must be an array");
    const ids = new Set<string>();
    for (const baseline of value.baselines) {
      ensure(object(baseline), "invalid baseline"); exact(baseline, ["id", "taskId", "receiptId", "command", "cwd", "environment", "paths", "testPaths", "contractPaths", "capturedAt", "before", "testSnapshot", "contractSnapshot"]);
      for (const key of ["id", "taskId", "receiptId", "command", "cwd", "environment", "capturedAt"]) ensure(text(baseline[key]), `baseline ${key} required`);
      ensure(!ids.has(String(baseline.id)), "duplicate baseline identity"); ids.add(String(baseline.id));
      for (const key of ["paths", "testPaths", "contractPaths"]) {
        ensure(strings(baseline[key]), "invalid baseline input paths");
        for (const target of baseline[key]) impactPath(target);
      }
      ensure((baseline.testPaths as string[]).length > 0 && Number.isFinite(Date.parse(String(baseline.capturedAt))), "baseline needs relevant test source/config and capture time");
      validateSnapshot(baseline.before); validateSnapshot(baseline.testSnapshot);
      if (baseline.contractSnapshot !== undefined) validateSnapshot(baseline.contractSnapshot);
    }
    ensure(!value.baselineNotApplicableReason || value.baselines.length === 0, "a captured baseline cannot be waived");
  }
  if (value.comparisons !== undefined) {
    ensure(Array.isArray(value.comparisons), "comparisons must be an array");
    const baselines = value.baselines as RegressionBaseline[] | undefined;
    for (const comparison of value.comparisons) {
      ensure(object(comparison), "invalid comparison"); exact(comparison, ["baselineId", "receiptId", "comparable", "reason", "introducedFailures", "preexistingFailures", "addedFailures", "removed", "skipped", "changedTests", "changedContracts"]);
      ensure(text(comparison.receiptId) && baselines?.some(item => item.id === comparison.baselineId) && typeof comparison.comparable === "boolean" && typeof comparison.changedTests === "boolean" && typeof comparison.changedContracts === "boolean", "invalid comparison identity/state");
      for (const key of ["introducedFailures", "preexistingFailures", "addedFailures", "removed", "skipped"]) ensure(strings(comparison[key]), "invalid case identity differences");
      if (comparison.comparable === false) ensure(text(comparison.reason), "incomparable runs need a reason");
    }
  }
}

export function assertRegressionTransition(before: TaskRecord["contract"], after: TaskRecord["contract"]): void {
  if (!before) return;
  ensure(after, "regression contract disappeared");
  if (before.baselineRequired) ensure(after.baselineRequired, "baseline enforcement disappeared");
  for (const key of ["initialSnapshot", "implementationStartedAt", "baselineNotApplicableReason"] as const) if (before[key] !== undefined) ensure(JSON.stringify(before[key]) === JSON.stringify(after[key]), `${key} cannot be reset during repair`);
  for (const key of ["baselines", "comparisons"] as const) {
    const previous = before[key] ?? [], next = after[key] ?? [];
    ensure(next.length >= previous.length, `${key} are append-only`);
    for (let i = 0; i < previous.length; i++) ensure(JSON.stringify(previous[i]) === JSON.stringify(next[i]), `${key} cannot be replaced to normalize regressions`);
  }
}
