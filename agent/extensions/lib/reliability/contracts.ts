import { createHash } from "node:crypto";
import * as path from "node:path";
import type { RequestSource, RequestSourceRef, Requirement, TaskContract, TaskRecord, WorkerContract } from "./types.ts";
import { impactProblems, validateImpact, validateNavigation } from "./impact.ts";
import { behaviorProblems, validateBehaviorState } from "./behavior.ts";
import { assertRegressionTransition, regressionProblems, validateRegressionState } from "./regression.ts";
import { assertCandidateTransition, candidateProblems, validateCandidateState } from "./candidate.ts";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Invalid task contract: ${message}`);
}
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0; }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(text); }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function exact(value: Record<string, unknown>, keys: string[]): void {
  check(Object.keys(value).every(key => keys.includes(key)), "unknown field");
}
function unique(values: string[]): boolean { return new Set(values).size === values.length; }

export function requestSource(sessionId: string, entryId: string, body: string, kind: RequestSourceRef["kind"]): RequestSource {
  check(text(sessionId) && text(entryId) && typeof body === "string" && (kind === "user_message" || text(body)), "source identity and text are invalid");
  const digest = createHash("sha256").update(body).digest("hex");
  const id = createHash("sha256").update(JSON.stringify([sessionId, entryId, kind])).digest("hex");
  return { id, kind, sessionId, entryId, text: body, digest, capturedAt: new Date().toISOString() };
}

export function sourceReference(source: RequestSource): RequestSourceRef {
  const { text: _body, ...reference } = source;
  return reference;
}

export function validateSource(source: unknown): asserts source is RequestSource {
  check(object(source), "source must be an object");
  exact(source, ["id", "kind", "sessionId", "entryId", "text", "digest", "capturedAt"]);
  check(text(source.sessionId) && text(source.entryId) && typeof source.text === "string" && (source.kind === "user_message" || text(source.text)), "source identity/text is missing");
  check(source.kind === "user_message" || source.kind === "legacy_intent", "unknown source provenance");
  check(text(source.capturedAt) && Number.isFinite(Date.parse(source.capturedAt)), "source timestamp is invalid");
  const expected = requestSource(source.sessionId, source.entryId, source.text, source.kind);
  check(source.id === expected.id && source.digest === expected.digest, "source identity/content digest does not match");
}

export function contractRevisions(contract: TaskContract): Record<string, number> {
  const revisions: Record<string, number> = Object.create(null);
  for (const item of contract.history) revisions[item.id] = item.revision;
  return revisions;
}

export function createContract(requirements: Requirement[], sources: RequestSourceRef[]): TaskContract {
  check(sources.length > 0, "a contract needs recorded provenance (legacy intent is not a user message)");
  return {
    version: 1, revision: 1, sources: [...sources],
    history: requirements.map(item => ({ id: item.id, revision: 1, contractRevision: 1, text: item.text,
      sourceIds: sources.map(source => source.id), reason: "Initial acceptance contract" })),
    workers: [], receiptRevisions: Object.create(null), impactRequired: true, impacts: [], navigation: [],
    behaviorRequired: true, behaviors: [], behaviorEvidence: [], checkSpecifications: Object.create(null), testReports: Object.create(null),
    baselineRequired: true, baselines: [], comparisons: [],
    candidateRequired: true, candidates: [], receiptCandidates: Object.create(null), reviews: [],
    maintainabilityRequired: true,
  };
}

export function validateContract(value: unknown, requirements: Requirement[]): asserts value is TaskContract {
  check(object(value), "expected an object");
  exact(value, ["version", "revision", "sources", "history", "workers", "receiptRevisions", "impactRequired", "impacts", "navigation", "behaviorRequired", "behaviors", "behaviorEvidence", "checkSpecifications", "testReports", "baselineRequired", "baselines", "comparisons", "baselineNotApplicableReason", "implementationStartedAt", "initialSnapshot", "candidateRequired", "candidates", "receiptCandidates", "reviews", "maintainabilityRequired"]);
  check(value.version === 1 && positive(value.revision), "unsupported version/revision");
  check(Array.isArray(value.sources) && value.sources.length > 0, "sources are missing");
  const sources = new Set<string>();
  for (const source of value.sources) {
    check(object(source), "invalid source reference");
    exact(source, ["id", "kind", "sessionId", "entryId", "digest", "capturedAt"]);
    check(text(source.id) && text(source.sessionId) && text(source.entryId), "source identity is missing");
    check(source.kind === "user_message" || source.kind === "legacy_intent", "unknown source provenance");
    check(typeof source.digest === "string" && /^[a-f0-9]{64}$/.test(source.digest), "invalid source digest");
    check(text(source.capturedAt) && Number.isFinite(Date.parse(source.capturedAt)), "invalid source timestamp");
    check(!sources.has(source.id), "duplicate source identity");
    sources.add(source.id);
  }
  check(Array.isArray(value.history), "requirement history is missing");
  const latest = new Map<string, { revision: number; text: string }>();
  for (const entry of value.history) {
    check(object(entry), "invalid requirement history");
    exact(entry, ["id", "revision", "contractRevision", "text", "sourceIds", "reason"]);
    check(text(entry.id) && text(entry.text) && text(entry.reason), "history identity/text/reason is missing");
    check(positive(entry.revision) && entry.revision === (latest.get(entry.id)?.revision ?? 0) + 1, "requirement revisions must be contiguous");
    check(positive(entry.contractRevision) && entry.contractRevision <= value.revision, "invalid historical contract revision");
    check(strings(entry.sourceIds) && entry.sourceIds.length > 0 && entry.sourceIds.every(id => sources.has(id)), "history references an unknown request source");
    latest.set(entry.id, { revision: entry.revision, text: entry.text });
  }
  check(latest.size === requirements.length && unique(requirements.map(item => item.id)), "acceptance/history identities disagree");
  for (const item of requirements) check(latest.get(item.id)?.text === item.text, `acceptance ${item.id} changed without a revision`);
  check(Array.isArray(value.workers), "worker assignments are missing");
  const workers = new Set<string>();
  for (const worker of value.workers) {
    check(object(worker), "invalid worker assignment");
    exact(worker, ["id", "requirementIds", "ownedPaths", "revision", "acknowledgedRevision", "sessionId", "retiredReason"]);
    check(text(worker.id) && !workers.has(worker.id), "duplicate/blank worker identity"); workers.add(worker.id);
    check(strings(worker.requirementIds) && worker.requirementIds.length > 0 && unique(worker.requirementIds) && worker.requirementIds.every(id => latest.has(id)), "worker has unknown acceptance IDs");
    check(strings(worker.ownedPaths) && unique(worker.ownedPaths), "worker paths are invalid");
    check(positive(worker.revision) && worker.revision <= value.revision, "worker revision is invalid");
    if (worker.acknowledgedRevision !== undefined) check(worker.acknowledgedRevision === worker.revision && text(worker.sessionId), "worker acknowledgement is stale or unbound");
    if (worker.sessionId !== undefined) check(text(worker.sessionId), "worker session is invalid");
    if (worker.retiredReason !== undefined) check(text(worker.retiredReason), "retirement needs a reason");
  }
  check(object(value.receiptRevisions), "receipt revision bindings are missing");
  for (const [id, bindings] of Object.entries(value.receiptRevisions)) {
    check(text(id) && object(bindings), "invalid receipt revision binding");
    for (const [requirementId, revision] of Object.entries(bindings)) check(latest.has(requirementId) && positive(revision) && revision <= latest.get(requirementId)!.revision, "receipt binds an invalid requirement revision");
  }
  if (value.impactRequired !== undefined) check(value.impactRequired === true, "impact enforcement cannot be disabled");
  if (value.navigation !== undefined) {
    check(Array.isArray(value.navigation), "navigation must be an array");
    for (const observation of value.navigation) validateNavigation(observation);
    check(unique(value.navigation.map(item => item.id)), "duplicate navigation observation");
  }
  if (value.impacts !== undefined) {
    check(Array.isArray(value.impacts), "impacts must be an array");
    for (const impact of value.impacts) {
      check(object(impact), "invalid impact assessment");
      const requirement = requirements.find(item => item.id === impact.requirementId);
      check(requirement, "impact references an unknown requirement");
      validateImpact(impact, requirement);
    }
    check(unique(value.impacts.map(item => item.requirementId)), "duplicate requirement impact assessment");
  }
  validateBehaviorState(value, requirements);
  validateRegressionState(value);
  validateCandidateState(value);
}

export function assertContractTransition(before: TaskContract | undefined, after: TaskContract | undefined): void {
  if (!before) return;
  check(after && after.version === before.version && after.revision >= before.revision, "contract cannot disappear or move backwards");
  for (const key of ["sources", "history"] as const) {
    check(after[key].length >= before[key].length, `${key} is append-only`);
    for (let i = 0; i < before[key].length; i++) check(JSON.stringify(before[key][i]) === JSON.stringify(after[key][i]), `${key} is immutable`);
  }
  for (const [id, bindings] of Object.entries(before.receiptRevisions)) {
    check(JSON.stringify(after.receiptRevisions[id]) === JSON.stringify(bindings), "receipt revision provenance is immutable");
  }
  if (before.impactRequired) check(after.impactRequired, "impact enforcement cannot disappear");
  const previousNavigation = before.navigation ?? [];
  check((after.navigation?.length ?? 0) >= previousNavigation.length, "native navigation is append-only");
  if (before.behaviorRequired) check(after.behaviorRequired, "behavior enforcement cannot disappear");
  for (const key of ["checkSpecifications", "testReports"] as const) for (const [id, record] of Object.entries(before[key] ?? {})) {
    check(JSON.stringify(after[key]?.[id]) === JSON.stringify(record), `${key} native provenance is immutable`);
  }
  const evidence = before.behaviorEvidence ?? [];
  check((after.behaviorEvidence?.length ?? 0) >= evidence.length, "behavior evidence is append-only");
  for (let i = 0; i < evidence.length; i++) check(JSON.stringify(after.behaviorEvidence![i]) === JSON.stringify(evidence[i]), "behavior evidence is immutable");
  for (let i = 0; i < previousNavigation.length; i++) check(JSON.stringify(after.navigation![i]) === JSON.stringify(previousNavigation[i]), "native navigation provenance is immutable");
  assertRegressionTransition(before, after);
  assertCandidateTransition(before, after);
}

export function amendRequirements(task: TaskRecord, updates: Requirement[], sourceIds: string[], reason: string): void {
  const contract = task.contract;
  check(contract && updates.length > 0 && text(reason), "amendment needs an enabled contract, acceptance changes and a reason");
  check(unique(updates.map(item => item.id)), "amendment repeats an acceptance ID");
  check(sourceIds.length > 0 && sourceIds.every(id => contract.sources.some(source => source.id === id)), "amendment must cite recorded request sources");
  const revisions = contractRevisions(contract);
  contract.revision++;
  const changed = new Set<string>();
  for (const update of updates) {
    const existing = task.requirements.find(item => item.id === update.id);
    if (existing) {
      for (const link of existing.links) check(update.links.some(item => item.id === link.id), `cannot drop integration obligation ${link.id}`);
      Object.assign(existing, update, { state: "pending", evidence: [] });
      existing.links = existing.links.map(link => ({ ...link, state: "pending", evidence: [] }));
    } else task.requirements.push({ ...update, state: "pending", evidence: [], links: update.links.map(link => ({ ...link, state: "pending", evidence: [] })) });
    contract.history.push({ id: update.id, revision: (revisions[update.id] ?? 0) + 1, contractRevision: contract.revision,
      text: update.text, sourceIds: [...sourceIds], reason });
    changed.add(update.id);
  }
  for (const worker of contract.workers) if (worker.requirementIds.some(id => changed.has(id))) {
    worker.revision = contract.revision;
    delete worker.acknowledgedRevision;
    delete worker.sessionId;
  }
}

function within(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

export function assignWorkers(task: TaskRecord, assignments: Array<Pick<WorkerContract, "id" | "requirementIds" | "ownedPaths">>): void {
  const contract = task.contract;
  check(contract && assignments.length > 0 && unique(assignments.map(item => item.id)), "assignments need a contract and distinct worker IDs");
  const revisions = contractRevisions(contract);
  const normalized = assignments.map(item => {
    check(text(item.id) && item.requirementIds.length > 0 && unique(item.requirementIds) && item.requirementIds.every(id => Object.hasOwn(revisions, id)), "assignment has unknown acceptance IDs");
    const ownedPaths = [...new Set(item.ownedPaths.map(entry => {
      check(text(entry) && within(task.root, path.resolve(task.root, entry)), "owned path escapes the task root");
      return path.relative(task.root, path.resolve(task.root, entry)) || ".";
    }))];
    return { id: item.id, requirementIds: [...item.requirementIds], ownedPaths, revision: contract.revision + 1 };
  });
  const prospective: WorkerContract[] = [...contract.workers.filter(worker => !normalized.some(item => item.id === worker.id)), ...normalized];
  for (let i = 0; i < prospective.length; i++) for (let j = i + 1; j < prospective.length; j++) {
    if (prospective[i].retiredReason || prospective[j].retiredReason) continue;
    for (const a of prospective[i].ownedPaths) for (const b of prospective[j].ownedPaths) {
      const left = path.resolve(task.root, a), right = path.resolve(task.root, b);
      check(!within(left, right) && !within(right, left), `workers ${prospective[i].id} and ${prospective[j].id} overlap at ${a} / ${b}`);
    }
  }
  contract.revision++;
  contract.workers = prospective;
}

export function acknowledgeWorker(task: TaskRecord, workerId: string, sessionId: string, revision: number): void {
  const worker = task.contract?.workers.find(item => item.id === workerId && !item.retiredReason);
  check(worker && worker.revision === revision && text(sessionId), "acknowledge the exact assigned contract revision");
  worker.acknowledgedRevision = revision;
  worker.sessionId = sessionId;
}

export function workerAccessProblem(task: TaskRecord, workerId: string, sessionId: string, targets: string[] = []): string | undefined {
  if (!task.contract) return;
  const worker = task.contract.workers.find(item => item.id === workerId && !item.retiredReason);
  if (!worker) return `Worker ${workerId} has no active assignment; the owner must assign acceptance IDs and owned paths.`;
  if (worker.acknowledgedRevision !== worker.revision || worker.sessionId !== sessionId) return `Worker ${workerId} must acknowledge assigned contract revision ${worker.revision} in this session before edits or evidence.`;
  for (const target of targets) if (!worker.ownedPaths.some(base => within(path.resolve(task.root, base), target))) return `Worker ${workerId} does not own ${target}; return the required shared-boundary change to the integration owner.`;
}

export function contractProblems(task: TaskRecord): string[] {
  const contract = task.contract;
  if (!contract) return [];
  const revisions = contractRevisions(contract);
  const problems: string[] = [];
  for (const requirement of task.requirements) if (requirement.state === "verified") {
    for (const id of requirement.evidence) if (contract.receiptRevisions[id]?.[requirement.id] !== revisions[requirement.id]) problems.push(`requirement ${requirement.id}: receipt ${id} does not prove its current contract revision`);
  }
  for (const worker of contract.workers) if (!worker.retiredReason && worker.acknowledgedRevision !== worker.revision) problems.push(`worker ${worker.id}: assignment revision ${worker.revision} is not acknowledged; retire failed work explicitly or deliver its current contract`);
  problems.push(...impactProblems(task));
  problems.push(...behaviorProblems(task));
  problems.push(...regressionProblems(task));
  problems.push(...candidateProblems(task));
  return problems;
}

export function workerContractContext(task: TaskRecord, workerId: string): string {
  if (!task.contract) return "";
  const assignment = task.contract.workers.find(item => item.id === workerId);
  const id = workerId.replace(/\s+/g, " ").slice(0, 80);
  if (!assignment) return `Worker ${id} has no scoped assignment. Ask the owner to assign acceptance IDs and owned paths; investigation is read-only until then.`;
  if (assignment.retiredReason) return `Worker ${id} is retired: ${assignment.retiredReason.slice(0, 160)}. Do not continue edits or collect acceptance evidence.`;
  return `Assigned worker contract: ${id}, assigned revision ${assignment.revision}, acknowledged revision ${assignment.acknowledgedRevision ?? "missing"}, ${assignment.requirementIds.length} acceptance IDs and ${assignment.ownedPaths.length} owned paths. Acknowledge contractRevision ${assignment.revision} in this actual session before edits/checks. Recover workers with itemId ${JSON.stringify(id)} for exact assignment; behaviors and impacts use requirement IDs. Full originals remain in sources.`;
}
