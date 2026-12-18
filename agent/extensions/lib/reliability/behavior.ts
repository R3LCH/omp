import { createHash } from "node:crypto";
import type { BehaviorClaim, BehaviorEvidence, BehaviorPlan, CheckSpecification, Receipt, Requirement, TaskRecord, TestReport } from "./types.ts";

const kinds = ["test", "integration", "browser", "cli", "external"];
export const JOURNEY_STATES = ["primary", "loading", "empty", "error", "success", "recovery", "keyboard", "responsive"] as const;
const hashPattern = /^[a-f0-9]{64}$/;
function ensure(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(`Invalid behavioral contract: ${message}`); }
function text(value: unknown): value is string { return typeof value === "string" && !!value.trim(); }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function exact(value: Record<string, unknown>, keys: string[]): void { ensure(Object.keys(value).every(key => keys.includes(key)), "unknown field"); }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(text) && new Set(value).size === value.length; }
function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0; }

export function validateBehaviorPlan(value: unknown, requirement: Requirement): asserts value is BehaviorPlan {
  ensure(object(value), "expected a plan");
  exact(value, ["requirementId", "revision", "surface", "journey", "url", "assertions", "states"]);
  ensure(value.requirementId === requirement.id && positive(value.revision), "requirement identity/revision");
  ensure(["none", "cli", "browser"].includes(String(value.surface)) && text(value.journey), "surface and observable journey required");
  if (value.surface === "browser") ensure(text(value.url) && /^https?:\/\//.test(value.url), "browser journey needs its tested HTTP(S) URL");
  else ensure(value.url === undefined, "only browser journeys have URLs");
  ensure(Array.isArray(value.assertions) && value.assertions.length > 0 && Array.isArray(value.states), "assertions/states required");
  const ids = new Set<string>();
  for (const assertion of value.assertions) {
    ensure(object(assertion), "invalid assertion"); exact(assertion, ["id", "kind", "description", "testId", "command", "expectedOutput"]);
    ensure(text(assertion.id) && !ids.has(assertion.id) && kinds.includes(String(assertion.kind)) && text(assertion.description), "assertion identity, kind and expected behavior required");
    ids.add(assertion.id);
    if (["test", "integration", "browser"].includes(String(assertion.kind))) {
      ensure(text(assertion.testId) && assertion.command === undefined && assertion.expectedOutput === undefined, "declare an exact planned testId as {suite,name}, not a command/output claim; new tests do not need a prior report, but the eventual native report must match");
      let identity: unknown;
      try { identity = JSON.parse(assertion.testId); } catch { throw new Error("testId must be JSON.stringify([suite, name])"); }
      ensure(Array.isArray(identity) && identity.length === 2 && typeof identity[0] === "string" && text(identity[1]), "invalid test identity");
    } else ensure(text(assertion.command) && text(assertion.expectedOutput) && assertion.testId === undefined, "CLI/external assertions need an exact observation command and literal expected output");
    if (assertion.kind === "browser") ensure(value.surface === "browser", "browser assertions require a browser surface");
  }
  const states = new Set<string>();
  for (const state of value.states) {
    ensure(object(state), "invalid journey state"); exact(state, ["state", "assertionId", "notApplicableReason"]);
    ensure(JOURNEY_STATES.includes(state.state as typeof JOURNEY_STATES[number]) && !states.has(String(state.state)), "unknown/duplicate journey state"); states.add(String(state.state));
    if (text(state.notApplicableReason)) ensure(state.assertionId === undefined && !["primary", "success"].includes(String(state.state)), "primary/success states need actual proof; inapplicable states cannot also cite assertions");
    else {
      ensure(text(state.assertionId) && ids.has(state.assertionId), "applicable state needs a planned assertion");
      const assertion = value.assertions.find(item => item.id === state.assertionId)!;
      ensure(value.surface === "browser" ? assertion.kind === "browser" : assertion.kind === "cli", "journey proof must exercise its actual surface");
    }
  }
  if (value.surface === "none") ensure(value.states.length === 0, "noninteractive behavior does not invent UI states");
  else ensure(states.has("primary") && states.has("success"), "interactive journeys need primary and success proof; include loading/error/recovery/keyboard/responsive only when relevant to the requested behavior");
}

export function behaviorDigest(plan: BehaviorPlan): string {
  const assertions = plan.assertions.map(item => [item.id, item.kind, item.description, item.testId ?? null, item.command ?? null, item.expectedOutput ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const states = plan.states.map(item => [item.state, item.assertionId ?? null, item.notApplicableReason ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash("sha256").update(JSON.stringify([plan.requirementId, plan.revision, plan.surface, plan.journey, plan.url ?? null, assertions, states])).digest("hex");
}

export function setBehaviorPlan(task: TaskRecord, plan: BehaviorPlan): void {
  ensure(task.contract, "migrate legacy work first");
  const requirement = task.requirements.find(item => item.id === plan.requirementId);
  ensure(requirement, "unknown acceptance ID"); validateBehaviorPlan(plan, requirement);
  const revision = task.contract.history.filter(item => item.id === plan.requirementId).at(-1)!.revision;
  ensure(plan.revision === revision, "plan must describe current acceptance");
  const previous = task.contract.behaviors?.find(item => item.requirementId === plan.requirementId);
  if (previous && behaviorDigest(previous) === behaviorDigest(plan)) return;
  if (previous) {
    ensure(previous.revision < revision, "amend acceptance before changing an existing behavioral contract");
    for (const assertion of previous.assertions) ensure(plan.assertions.some(item => item.id === assertion.id), `cannot silently drop assertion ${assertion.id}`);
  }
  ensure(!task.contract.workers.some(item => !item.retiredReason && item.requirementIds.includes(plan.requirementId) && item.acknowledgedRevision === item.revision), "deliver/amend the behavior plan before a worker acknowledges its assignment");
  task.contract.behaviors = [...(task.contract.behaviors ?? []).filter(item => item.requirementId !== plan.requirementId), structuredClone(plan)];
}

export function compileBehaviorClaims(task: TaskRecord, claims: Array<{ requirementId: string; assertions: string[] }>, kind: CheckSpecification["kind"], command: string): BehaviorClaim[] {
  const seen = new Set<string>();
  return claims.map(claim => {
    ensure(!seen.has(claim.requirementId) && strings(claim.assertions) && claim.assertions.length > 0, "claims need unique requirement/assertion IDs"); seen.add(claim.requirementId);
    const plan = task.contract?.behaviors?.find(item => item.requirementId === claim.requirementId);
    ensure(plan && plan.revision === task.contract!.history.filter(item => item.id === claim.requirementId).at(-1)?.revision, "record a current behavior plan before claiming its proof");
    for (const id of claim.assertions) {
      const assertion = plan.assertions.find(item => item.id === id);
      ensure(assertion && assertion.kind === kind, `assertion ${id} cannot be satisfied by ${kind} execution`);
      if (assertion.command) ensure(assertion.command === command, "observation command differs from the planned user-facing check");
    }
    return { requirementId: claim.requirementId, revision: plan.revision, planDigest: behaviorDigest(plan), assertions: [...claim.assertions] };
  });
}

export function collectBehaviorEvidence(task: TaskRecord, receipt: Receipt, spec: CheckSpecification, report: TestReport | undefined, output: string, screenshots: BehaviorEvidence["screenshots"]): BehaviorEvidence[] {
  return spec.claims.map(claim => {
    const result: BehaviorEvidence = { receiptId: receipt.id, ...claim, candidateDigest: receipt.before.digest, kind: spec.kind, assertions: [], screenshots: [] };
    const plan = task.contract?.behaviors?.find(item => item.requirementId === claim.requirementId);
    const currentRevision = task.contract?.history.filter(item => item.id === claim.requirementId).at(-1)?.revision;
    if (!plan || plan.revision !== currentRevision || claim.revision !== currentRevision || behaviorDigest(plan) !== claim.planDigest) result.incompleteReason = "Behavior contract changed after verification was armed";
    else if (receipt.outcome !== "passed") result.incompleteReason = "Native execution did not produce a passing completed receipt";
    else if (report && (report.errors > 0 || report.cases.some(item => item.outcome === "failed" || item.outcome === "error"))) result.incompleteReason = "The native report contains a failure or collection error";
    else {
      const missing: string[] = [];
      for (const id of claim.assertions) {
        const assertion = plan.assertions.find(item => item.id === id)!;
        if (!assertion || assertion.kind !== spec.kind) {
          missing.push(`${id}: assertion is absent or has a different evidence kind`);
          continue;
        }
        if (assertion.kind === "cli" || assertion.kind === "external") {
          if (receipt.command === assertion.command && output.includes(assertion.expectedOutput!)) result.assertions.push(id);
          else missing.push(`${id}: native command or expected output does not match the planned observation`);
          continue;
        }
        const test = report?.cases.find(item => item.id === assertion.testId);
        if (!test) {
          const name = JSON.parse(assertion.testId!)[1];
          const observed = report?.cases.filter(item => item.name === name).slice(0, 5).map(item => item.id.slice(0, 512));
          missing.push(`${id}: expected native test ${assertion.testId}; ${report ? `same-name identities: ${JSON.stringify(observed)}` : "no native test report collected"}`);
          continue;
        }
        if (test.outcome !== "passed" || report!.errors > 0) {
          missing.push(`${id}: native test ${test.id} is ${test.outcome}, report errors: ${report!.errors}`);
          continue;
        }
        if (assertion.kind === "browser") {
          const images = screenshots.filter(item => item.testId === test.id);
          if (!spec.browserRunner || test.properties.url !== plan.url || !images.length) {
            missing.push(`${id}: native browser runner, matching URL or fresh screenshot is missing`);
            continue;
          }
          if (plan.states.some(state => state.state === "keyboard" && state.assertionId === id) && test.properties.input !== "keyboard") {
            missing.push(`${id}: keyboard input evidence is missing`);
            continue;
          }
          if (plan.states.some(state => state.state === "responsive" && state.assertionId === id) && new Set(images.map(item => item.width)).size < 2) {
            missing.push(`${id}: responsive evidence needs two viewport widths`);
            continue;
          }
          result.screenshots.push(...images);
        }
        result.assertions.push(id);
      }
      if (missing.length) result.incompleteReason = missing.slice(0, 8).join("; ") + (missing.length > 8 ? `; ${missing.length - 8} more missing observations` : "");
    }
    return result;
  });
}

function assertionProven(task: TaskRecord, requirement: Requirement, plan: BehaviorPlan, digest: string, assertion: BehaviorPlan["assertions"][number], selectedReceipt?: Receipt): boolean {
  const kind = assertion.kind === "cli" || assertion.kind === "external" ? "command" : "test";
  if (selectedReceipt && selectedReceipt.kind !== kind) return false;
  return task.contract?.behaviorEvidence?.some(observation =>
    observation.requirementId === requirement.id && observation.revision === plan.revision && observation.planDigest === digest &&
    observation.kind === assertion.kind && !observation.incompleteReason && observation.assertions.includes(assertion.id) &&
    requirement.evidence.includes(observation.receiptId) && task.receipts.some(receipt =>
      (!selectedReceipt || receipt === selectedReceipt) && receipt.id === observation.receiptId && receipt.kind === kind &&
      receipt.outcome === "passed" && receipt.before.digest === observation.candidateDigest)) ?? false;
}

/** Only actual current typed proof may supplement a requirement's primary receipt kind. */
export function behaviorReceiptApplies(task: TaskRecord, requirement: Requirement, receipt: Receipt): boolean {
  const plan = task.contract?.behaviors?.find(item => item.requirementId === requirement.id);
  if (!plan || plan.revision !== task.contract?.history.filter(item => item.id === requirement.id).at(-1)?.revision) return false;
  const digest = behaviorDigest(plan);
  return plan.assertions.some(assertion => assertionProven(task, requirement, plan, digest, assertion, receipt));
}

export function behaviorProblems(task: TaskRecord): string[] {
  const contract = task.contract;
  if (!contract) return [];
  const problems: string[] = [];
  for (const requirement of task.requirements) {
    const plan = contract.behaviors?.find(item => item.requirementId === requirement.id);
    if (!plan) { if (contract.behaviorRequired) problems.push(`${requirement.id}: record an observable behavioral/UX acceptance plan`); continue; }
    if (plan.revision !== contract.history.filter(item => item.id === requirement.id).at(-1)?.revision) { problems.push(`${requirement.id}: behavioral plan predates acceptance`); continue; }
    const digest = behaviorDigest(plan);
    for (const assertion of plan.assertions) {
      const proven = assertionProven(task, requirement, plan, digest, assertion);
      if (!proven) problems.push(`${requirement.id}: ${assertion.id} needs its current typed ${assertion.kind} observation; execution/path watching alone is not behavioral proof`);
    }
  }
  return problems;
}

/** Persisted metadata is validated again on reopen; native collection remains adapter-owned. */
export function validateBehaviorState(value: Record<string, unknown>, requirements: Requirement[]): void {
  if (value.behaviorRequired !== undefined) ensure(value.behaviorRequired === true, "behavior enforcement cannot be disabled");
  if (value.behaviors !== undefined) {
    ensure(Array.isArray(value.behaviors), "behavior plans must be an array");
    const ids = new Set<string>();
    for (const plan of value.behaviors) {
      ensure(object(plan) && text(plan.requirementId) && !ids.has(plan.requirementId), "duplicate/malformed behavior plan"); ids.add(plan.requirementId);
      const requirement = requirements.find(item => item.id === plan.requirementId); ensure(requirement, "unknown behavior requirement"); validateBehaviorPlan(plan, requirement);
    }
  }
  if (value.checkSpecifications !== undefined) {
    ensure(object(value.checkSpecifications), "check specifications must be an object");
    for (const [id, spec] of Object.entries(value.checkSpecifications)) {
      ensure(text(id) && object(spec), "invalid check specification"); exact(spec, ["kind", "claims", "reportPath", "browserRunner", "testRunner", "browserTestIds", "environment", "compareWith"]);
      ensure([...kinds, "build", "typecheck"].includes(String(spec.kind)) && Array.isArray(spec.claims), "check kind/claims invalid");
      if (spec.reportPath !== undefined) ensure(text(spec.reportPath), "invalid report path");
      if (spec.browserRunner !== undefined) ensure(typeof spec.browserRunner === "boolean", "invalid native browser runner flag");
      if (spec.testRunner !== undefined) ensure(typeof spec.testRunner === "boolean", "invalid native test runner flag");
      if (spec.browserTestIds !== undefined) ensure(strings(spec.browserTestIds), "invalid browser test identity selection");
      if (spec.environment !== undefined) ensure(text(spec.environment), "invalid check environment");
      if (spec.compareWith !== undefined) ensure(text(spec.compareWith), "invalid regression baseline selection");
      for (const claim of spec.claims) {
        ensure(object(claim), "invalid check claim"); exact(claim, ["requirementId", "revision", "planDigest", "assertions"]);
        ensure(requirements.some(item => item.id === claim.requirementId) && positive(claim.revision) && typeof claim.planDigest === "string" && hashPattern.test(claim.planDigest) && strings(claim.assertions) && claim.assertions.length > 0, "invalid claim identity/revision/assertions");
      }
    }
  }
  if (value.testReports !== undefined) {
    ensure(object(value.testReports), "test reports must be an object");
    for (const [id, reference] of Object.entries(value.testReports)) {
      ensure(text(id) && object(reference), "invalid test report reference");
      exact(reference, ["format", "digest", "caseCount", "passed", "failed", "skipped", "errors"]);
      ensure(["junit", "native_browser"].includes(String(reference.format)) && typeof reference.digest === "string" && hashPattern.test(reference.digest), "invalid report reference format/digest");
      for (const key of ["caseCount", "passed", "failed", "skipped", "errors"]) ensure(Number.isSafeInteger(reference[key]) && Number(reference[key]) >= 0, "invalid report reference count");
      ensure(Number(reference.passed) + Number(reference.failed) + Number(reference.skipped) === reference.caseCount, "report reference counts disagree");
    }
  }
  if (value.behaviorEvidence !== undefined) {
    ensure(Array.isArray(value.behaviorEvidence), "behavior evidence must be an array");
    for (const item of value.behaviorEvidence) {
      ensure(object(item), "invalid behavior evidence"); exact(item, ["receiptId", "requirementId", "revision", "planDigest", "candidateDigest", "kind", "assertions", "screenshots", "incompleteReason"]);
      ensure(text(item.receiptId) && requirements.some(requirement => requirement.id === item.requirementId) && positive(item.revision) && typeof item.planDigest === "string" && hashPattern.test(item.planDigest) && typeof item.candidateDigest === "string" && hashPattern.test(item.candidateDigest) && [...kinds, "build", "typecheck"].includes(String(item.kind)) && strings(item.assertions) && Array.isArray(item.screenshots), "invalid behavior evidence identity/type");
      if (item.incompleteReason !== undefined) ensure(text(item.incompleteReason), "incomplete evidence needs a reason");
      for (const image of item.screenshots) {
        ensure(object(image), "invalid browser artifact"); exact(image, ["testId", "path", "digest", "width", "height"]);
        ensure(text(image.testId) && text(image.path) && typeof image.digest === "string" && hashPattern.test(image.digest) && positive(image.width) && positive(image.height), "invalid browser artifact identity/dimensions");
      }
    }
  }
}

export function validateTestReport(value: unknown): asserts value is TestReport {
  ensure(object(value), "invalid test report"); exact(value, ["format", "digest", "cases", "errors"]);
  ensure(["junit", "native_browser"].includes(String(value.format)) && typeof value.digest === "string" && hashPattern.test(value.digest) && Array.isArray(value.cases) && Number.isSafeInteger(value.errors) && Number(value.errors) >= 0, "invalid test report metadata");
  const ids = new Set<string>();
  for (const item of value.cases) {
    ensure(object(item), "invalid test case"); exact(item, ["id", "suite", "name", "outcome", "file", "properties", "attachments"]);
    ensure(typeof item.suite === "string" && text(item.name) && item.id === JSON.stringify([item.suite, item.name]) && !ids.has(String(item.id)) && ["passed", "failed", "skipped", "error"].includes(String(item.outcome)) && object(item.properties) && Object.values(item.properties).every(entry => typeof entry === "string") && strings(item.attachments), "invalid/duplicate test identity or outcome");
    ids.add(String(item.id));
    if (item.file !== undefined) ensure(text(item.file), "invalid testcase path");
  }
}
