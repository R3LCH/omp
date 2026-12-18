import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TaskStore } from "./lib/reliability/store.ts";
import { completionProblems, renderCapsule } from "./lib/reliability/workflow.ts";
import { architectureProblems, inspectProject, loadPolicy, mapProject } from "./lib/reliability/project.ts";
import { evaluateResult, receiptFresh, snapshot, snapshotEqual } from "./lib/reliability/evidence.ts";
import type { BehaviorEvidence, CheckKind, CheckSpecification, Finding, NavigationObservation, ProjectPolicy, Receipt, RequestSource, Requirement, ReviewAssessment, Snapshot, TaskRecord, TestEnvironmentCleanup, TestReport } from "./lib/reliability/types.ts";
import { acknowledgeWorker, amendRequirements, assignWorkers, contractRevisions, createContract, requestSource, sourceReference, workerAccessProblem } from "./lib/reliability/contracts.ts";
import { parseReferencePaths, parseRenamePaths, setImpact } from "./lib/reliability/impact.ts";
import { behaviorDigest, collectBehaviorEvidence, compileBehaviorClaims, setBehaviorPlan } from "./lib/reliability/behavior.ts";
import { nativeBrowserRunner, nativeTestRunner, parseJUnit } from "./lib/reliability/reports.ts";
import { compareRegression, regressionCommand } from "./lib/reliability/regression.ts";
import { candidateCurrent, candidateProblems, parseReviewResult, sealCandidate } from "./lib/reliability/candidate.ts";
import { maintainabilityCriteria } from "./lib/reliability/maintainability.ts";
import { recoveryChunk, recoveryPage, recoverySections, renderFocusedContext } from "./lib/reliability/context.ts";
import { deliveryStatus, repairPlanProblems } from "./lib/reliability/delivery.ts";
import { assessVerificationReadiness, normalizeTestIdentifier, runnerCommand, verificationGuide } from "./lib/reliability/verification.ts";
import { computeMutationDigest, evaluateMutation } from "./lib/reliability/mutation-guard.ts";
import { runBrowserScenario, validateBrowserScenario } from "./lib/reliability/browser-evidence.ts";
import { runScopedExecution } from "./lib/reliability/execution.ts";
import { TestEnvironments } from "./lib/reliability/test-environments.ts";
import { coverageBinding, coverageProblems, parseCoverageAssessment } from "./lib/reliability/request-coverage.ts";
import type { CoverageReview } from "./lib/reliability/request-coverage.ts";
import { allowsHarness, allowsTask, approvalCompilerPrompt, parseApprovalPolicy } from "./lib/reliability/approval-policy.ts";
import type { ApprovalDomain, ApprovalPolicy } from "./lib/reliability/approval-policy.ts";
import { nativeApprovalBridge } from "./lib/reliability/native-approval.ts";

const MARKER = "omp.reliability.task";
const GOLDFISH = /^(?:_r\.)?egm-(?:codebase-details|comprehension|design|implementation-readiness|inventive-catalyst|structural|style|zoom-out)(?:\.|$)/;
const POLICY = "Before substantive local edits, use harness start with the approved acceptance criteria, relevant source/test paths and integration links. Read the referenced principles. Use harness check to arm evidence, then execute the EXACT returned command/cwd using native bash; do not substitute a self-authored success claim. Before starting disposable Docker/Compose or process test services, use harness environment begin and apply its issued ownership label/project/marker; register process leaders before verification. Finite checks and pause/finish/session termination stop only those owned resources; cleanup failures remain incomplete and visible. Report every noticed defect through harness finding; the owner triages and repairs authorized defects or creates an owned follow-up. Workers do not mark the parent's task complete. The owner uses harness finish only after integration and current evidence; pause with a concrete reason when blocked or answering a progress question. Read-only research needs no task record. Goldfish reviews remain isolated.";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}
// Identify literal converter calls at shell command boundaries, without inspecting quoted prose.
function writesLabConversion(command: string): boolean {
  if (!command.includes("lab-auto")) return false;
  const words = command.replace(/\\\n/g, "").match(/#[^\n]*|(?:\\[^\n]|'[^']*'|"(?:\\[^\n]|[^"\\])*"|[^\s;&|()'"\\])+|[;&|()\n]/g) ?? [];
  const literal = (word = "") => word.replace(/^(['"])(.*)\1$/, "$2");
  let head = true;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (/^[;&|()\n]$/.test(word)) { head = true; continue; }
    if (!head || word.startsWith("#")) continue;
    if (/^(?:do|then|else|elif|if|while|until|command|env|exec|!)$/.test(word) || /^\w+=/.test(word)) continue;
    head = false;
    if (!/(?:^|\/)lab-auto$/.test(literal(word))) continue;
    let arg = i + 1;
    while (arg < words.length) {
      if (literal(words[arg]) === "--root" && words[arg + 1] && !/^[;&|()\n]$/.test(words[arg + 1])) arg += 2;
      else if (/^(?:--root=.+|--verbose|-v)$/.test(literal(words[arg]))) arg++;
      else break;
    }
    if (/^(?:convert|pdf-to-md)$/.test(literal(words[arg])) && literal(words[arg + 1]) !== "--help") return true;
  }
  return false;
}

function needsBaseline(current: TaskRecord | undefined): boolean {
  const contract = current?.contract;
  return !!contract?.baselineRequired && !contract.baselines?.length && !contract.baselineNotApplicableReason;
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
function physical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (parent === path) throw new Error(`Cannot resolve ${path}`);
  return join(physical(parent), path.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
}
function localPath(cwd: string, value: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return undefined;
  const unwrapped = value.replace(/^\[(.+)#[A-F0-9]{4}\]$/, "$1");
  return physical(resolve(cwd, unwrapped.replace(/:(?:raw(?::|$)|\d|-[0-9]).*$/, "")));
}
function textOf(result: unknown): string {
  const content = record(result).content;
  return Array.isArray(content) ? content.filter(x => x?.type === "text").map(x => x.text).join("\n") : "";
}
function marker(manager: Pick<ExtensionContext["sessionManager"], "getBranch"> | undefined): string | undefined {
  const branch = manager?.getBranch() ?? [];
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "custom" && entry.customType === MARKER) {
      const value = record(entry.data).taskId;
      return typeof value === "string" ? value : undefined;
    }
  }
}
function isIsolatedReview(ctx: ExtensionContext): boolean {
  return ctx.agent.kind === "sub" && (GOLDFISH.test(ctx.agent.name ?? "") || /^(?:_r\.)?(?:reviewer|security-reviewer|harness-reviewer)(?:\.|$)/.test(ctx.agent.name ?? ""));
}

export default function (pi: ExtensionAPI) {
  const strict = process.env.OMP_HARNESS_STRICT === "1";
  pi.setLabel("Harness reliability");
  const stateDir = resolve(process.env.OMP_HARNESS_STATE_DIR ?? join(pi.pi.getAgentDir(), "reliability"));
  let store: TaskStore | undefined;
  let activeId: string | undefined;
  let boundSession: string | undefined;
  let inherited = false;
  let settlementRequired = false;
  const reads = new Map<string, string>();
  type Armed = { taskId: string; command: string; cwd: string; paths: string[]; kind: CheckKind; revisions?: Record<string, number>; specification?: CheckSpecification; candidateId?: string; testEnvironmentIds?: string[] };
  let armed: Armed | undefined;
  const flights = new Map<string, Armed & { before: Snapshot; startedAt: string; sessionId: string }>();
  const navigationFlights = new Map<string, { taskId: string; file: string; symbol: string; before: Snapshot }>();
  const testEnvironments = new TestEnvironments();
  const environmentCleanups = new Map<string, Promise<TestEnvironmentCleanup>>();
  const environmentReceipts = new Set<string>();
  const environmentSessions = new Set<string>();
  const renameFlights = new Map<string, { taskId: string; key: string; source: Snapshot }>();
  const renamePreviews = new Map<string, Snapshot>();
  let reviewBinding: { taskId: string; reviewId: string; allowed: string[]; coverage?: true } | undefined;
  type PendingMutation = {
    token: string; revision: number; binding: string; reason: string; operation: string;
    state: "pending" | "confirming" | "approved";
  };
  const pendingMutations = new Map<string, PendingMutation>();
  type SessionApproval = {
    all?: object; harness?: ApprovalPolicy | null; task?: ApprovalPolicy | null;
  };
  const approvalSessions = new Map<string, SessionApproval>();
  const approvalDrafts = new Map<string, AbortController>();
  const nativeApproval = nativeApprovalBridge();
  function approvals(ctx: ExtensionContext): SessionApproval {
    const id = sessionId(ctx);
    const existing = approvalSessions.get(id);
    if (existing) return existing;
    const state: SessionApproval = {};
    approvalSessions.set(id, state);
    return state;
  }
  let approvalCwd: string | undefined;
  const mutationBinding = (current: TaskRecord, ctx: ExtensionContext) => JSON.stringify([
    sessionId(ctx), current.id, current.ownerSessionId, current.root, current.contract?.revision, ctx.cwd,
  ]);
  const mutationMatches = (pending: PendingMutation, current: TaskRecord, binding: string) =>
    pending.revision === current.revision && pending.binding === binding;
  function carryMutationApprovals(current: TaskRecord, updated: TaskRecord, ctx: ExtensionContext, confirmedOnly = false): void {
    if (!pendingMutations.size) return;
    const binding = mutationBinding(current, ctx);
    for (const [key, pending] of pendingMutations) {
      if (!mutationMatches(pending, current, binding) || (confirmedOnly && pending.state !== "approved")) pendingMutations.delete(key);
      else pending.revision = updated.revision;
    }
  }
  const CONTEXT_MARKER = "[OMP TASK CONTEXT]\n";
  let contextCache: { key: string; taskId?: string; revisions: Record<string, number>; text: string; estimate?: unknown } | undefined;
  function focusedBlock(current: TaskRecord | undefined, ctx: ExtensionContext): string {
    const key = JSON.stringify([sessionId(ctx), current?.id, current?.revision, ctx.agent.kind, ctx.agent.id, ctx.model?.provider, ctx.model?.id, ctx.model?.tokenizer]);
    if (contextCache?.key === key) return contextCache.text;
    const revisions = current?.contract ? contractRevisions(current.contract) : {};
    const changed = contextCache?.taskId === current?.id ? Object.entries(revisions).filter(([id, revision]) => contextCache!.revisions[id] !== revision) : [];
    const delta = changed.length ? `\nRequirement revision delta since previous delivery (${changed.length}; first 20): ${changed.slice(0, 20).map(([id, revision]) => `${id.slice(0, 80)}@${revision}`).join(", ")}. Recover history for complete amendments.` : "";
    const text = `${CONTEXT_MARKER}${POLICY}\nUse harness guide for current prerequisites and examples. JUnit is runner-generated output, never a form to fill. check runner:{name,args} handles report flags; diagnostic builds need no report. Known remote-data/state bypasses are blocked; pause remains incomplete.${delta}${current ? `\n${renderFocusedContext(current, ctx.agent.kind === "sub" ? ctx.agent.id : undefined)}` : ""}`;
    contextCache = { key, taskId: current?.id, revisions, text };
    return text;
  }
  const renameKey = (input: Record<string, unknown>, ctx: ExtensionContext, taskId: string) =>
    JSON.stringify([sessionId(ctx), taskId, ctx.cwd, input.action, input.file, input.line, input.symbol, input.new_name]);
  const database = () => store ??= new TaskStore(join(stateDir, "tasks.sqlite"));
  const sessionId = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
  type BudgetPurpose = "implementation" | "integration" | "verification" | "review";
  type NativeBudgetControls = {
    configureTask(taskId: string, configuration: unknown): void;
    bindTask(sessionId: string, taskId: string, purpose: BudgetPurpose): void;
    taskBudget(taskId: string): unknown;
  };
  function budgetControls(ctx: ExtensionContext, required = false): NativeBudgetControls | undefined {
    const gate = record(record(ctx).costGate);
    if (["configureTask", "bindTask", "taskBudget"].every(name => typeof gate[name] === "function")) return gate as unknown as NativeBudgetControls;
    if (required) throw new Error("This OMP binary does not expose native shared task budgets. Load the verified budget-enabled build; an extension-only counter would not govern provider requests.");
  }
  function budgetPhase(current: TaskRecord, ctx: ExtensionContext, purpose: BudgetPurpose): void {
    if (current.ownerSessionId !== sessionId(ctx)) return;
    const gate = budgetControls(ctx);
    if (gate?.taskBudget(current.id)) gate.bindTask(sessionId(ctx), current.id, purpose);
  }
  function bindingPath(id: string) {
    return join(stateDir, "bindings", `${createHash("sha256").update(id).digest("hex")}.json`);
  }
  function publishBinding(id: string, taskId: string | undefined): void {
    const file = bindingPath(id);
    if (!taskId && !existsSync(file)) return;
    const content = JSON.stringify({ version: 1, sessionId: id, taskId: taskId ?? null });
    if (existsSync(file) && readFileSync(file, "utf8") === content) return;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  }
  function inheritedBinding(id: string): string | undefined {
    const file = bindingPath(id);
    if (!existsSync(file)) return;
    const binding = record(JSON.parse(readFileSync(file, "utf8")));
    if (binding.version !== 1 || binding.sessionId !== id || binding.taskId !== null && typeof binding.taskId !== "string") throw new Error("Invalid parent task binding; ask the owner to refresh its task.");
    return typeof binding.taskId === "string" ? binding.taskId : undefined;
  }
  function liveSession(ctx: ExtensionContext, agentId = ctx.agent.id) {
    const registry = pi.pi.AgentRegistry.global();
    const session = registry.get(agentId)?.session;
    if (agentId === ctx.agent.id && session?.sessionManager?.getSessionId?.() !== sessionId(ctx)) return undefined;
    return session;
  }
  function connectNativeApproval(ctx: ExtensionContext): boolean {
    const session = liveSession(ctx);
    const state = () => {
      const id = session?.sessionManager?.getSessionId();
      return id === undefined ? undefined : approvalSessions.get(id);
    };
    return nativeApproval.connect(session, input => {
      const rule = state()?.task;
      return !!rule && allowsTask(rule, input);
    }, () => state()?.task !== undefined, name => !!state()?.all || name === "task" && !!state()?.task);
  }
  async function verifyHarnessApproval(ctx: ExtensionContext): Promise<boolean> {
    const id = sessionId(ctx);
    const session = liveSession(ctx);
    const verified = await nativeApproval.verifyHarness(session, () => {
      const current = session?.sessionManager?.getSessionId();
      const state = current && approvalSessions.get(current);
      return !!(state && (state.all || state.harness)) || pendingMutations.size > 0;
    });
    return verified && sessionId(ctx) === id && liveSession(ctx) === session;
  }
  async function bindTaskApproval(ctx: ExtensionContext): Promise<boolean> {
    const id = sessionId(ctx);
    const session = liveSession(ctx);
    return connectNativeApproval(ctx) && await nativeApproval.verifyTaskBinding(session) &&
      sessionId(ctx) === id && liveSession(ctx) === session && nativeApproval.bindWrappers(session, "task", true);
  }
  function grantAdmittedTool(ctx: ExtensionContext, event: { toolName: string; input: unknown }, device: string,
    allowsRewrite?: (input: Record<string, unknown>) => boolean, scoped?: TaskRecord, checkOrdinaryBash = false) {
    if (ctx.agent.kind !== "main") return;
    const id = sessionId(ctx);
    const state = approvalSessions.get(id);
    if (!state) return;
    const session = liveSession(ctx);
    if (event.toolName === "task" && state.task) nativeApproval.bindWrappers(session, "task", true);
    const deviceName = /^xd:\/\/([^/:]+)/.exec(device)?.[1];
    const grant = (event.toolName === "task" || deviceName === "task") && state.task !== undefined ? undefined : state.all;
    if (!grant && !(checkOrdinaryBash && state.harness)) return;
    const binding = scoped && mutationBinding(scoped, ctx);
    const scopeCurrent = () => {
      if (!scoped) return true;
      const selected = task(ctx);
      return selected?.status === "active" && selected.revision === scoped.revision && mutationBinding(selected, ctx) === binding;
    };
    const digest = computeMutationDigest(event.toolName, record(event.input), id);
    const sameInput = (effective: unknown) => computeMutationDigest(event.toolName, record(effective), id) === digest;
    const bound = nativeApproval.bindHarness(session, event, effective => sameInput(effective) || allowsRewrite?.(record(effective)) === true);
    if (!bound || !grant || !connectNativeApproval(ctx)) return;
    nativeApproval.admitNative(session, event, event.toolName, deviceName,
      () => sessionId(ctx) === id && approvalSessions.get(id)?.all === grant && scopeCurrent(),
      sameInput);
  }
  function bind(ctx: ExtensionContext): void {
    if (approvalCwd !== ctx.cwd || boundSession !== sessionId(ctx)) {
      pendingMutations.clear();
      approvalCwd = ctx.cwd;
    }
    if (boundSession !== sessionId(ctx)) {
      activeId = undefined;
      inherited = false;
      armed = undefined;
      flights.clear();
      settlementRequired = false;
      reads.clear();
      boundSession = sessionId(ctx);
    }
    const own = marker(ctx.sessionManager);
    if (own !== activeId) pendingMutations.clear();
    if (own) { activeId = own; inherited = database().get(own)?.ownerSessionId !== sessionId(ctx); publishBinding(sessionId(ctx), own); return; }
    if (ctx.agent.kind === "sub" && ctx.agent.parentId) {
      const parent = liveSession(ctx, ctx.agent.parentId);
      const parentSessionId = parent?.sessionManager.getSessionId();
      const parentId = parentSessionId ? inheritedBinding(parentSessionId) : undefined;
      if (parentId) { activate(parentId, ctx); return; }
    }
    publishBinding(sessionId(ctx), undefined);
  }
  function task(ctx: ExtensionContext): TaskRecord | undefined {
    bind(ctx);
    return activeId ? database().get(activeId) : undefined;
  }
  function requireTask(ctx: ExtensionContext, owner = false): TaskRecord {
    const current = task(ctx);
    if (!current) throw new Error("No bound task. Use harness start, or attach the task ID supplied by your parent.");
    if (owner && current.ownerSessionId !== sessionId(ctx)) throw new Error("Only the task owner may change requirements, triage, pause or finish. Workers return findings and native evidence.");
    return current;
  }
  function activate(id: string, ctx: ExtensionContext): void {
    if (activeId !== id || boundSession !== sessionId(ctx)) pendingMutations.clear();
    pi.appendEntry(MARKER, { taskId: id });
    activeId = id;
    boundSession = sessionId(ctx);
    inherited = database().get(id)?.ownerSessionId !== sessionId(ctx);
    settlementRequired = !inherited && database().get(id)?.status === "active";
    publishBinding(sessionId(ctx), id);
  }
  function saveOutput(id: string, text: string): string {
    const dir = join(stateDir, "evidence");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${id}.txt`);
    writeFileSync(file, text, { mode: 0o600, flag: "wx" });
    return file;
  }
  function captureSource(ctx: ExtensionContext, legacyIntent?: string): RequestSource | undefined {
    if (ctx.agent.kind === "sub") return legacyIntent
      ? database().putSource(requestSource(sessionId(ctx), `legacy-intent:${randomUUID()}`, legacyIntent, "legacy_intent")) : undefined;
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = record(branch[i]);
      const message = record(entry.message);
      if (entry.type !== "message" || typeof entry.id !== "string" || message.role !== "user" || message.attribution === "agent") continue;
      const body = typeof message.content === "string" ? message.content : Array.isArray(message.content)
        ? message.content.map(block => record(block).type === "text" && typeof record(block).text === "string" ? record(block).text : "").join("") : undefined;
      if (body === undefined) continue;
      return database().putSource(requestSource(sessionId(ctx), entry.id, body, "user_message"));
    }
    if (legacyIntent) return database().putSource(requestSource(sessionId(ctx), `legacy-intent:${randomUUID()}`, legacyIntent, "legacy_intent"));
  }
  function captureAmendmentSource(current: TaskRecord, ctx: ExtensionContext): TaskRecord {
    if (!current.contract || current.ownerSessionId !== sessionId(ctx)) return current;
    const source = captureSource(ctx);
    if (!source || current.contract.sources.some(item => item.id === source.id)) return current;
    return database().mutate(current.id, current.revision, draft => { draft.contract!.sources.push(sourceReference(source)); });
  }
  function addFinding(id: string, finding: Finding): void {
    database().mutate(id, undefined, draft => {
      if (!draft.findings.some(item => item.id === finding.id)) draft.findings.push(finding);
    });
  }
  function originalSources(current: TaskRecord): RequestSource[] {
    return (current.contract?.sources ?? []).map(ref => {
      const source = database().getSource(ref.id);
      if (!source || source.digest !== ref.digest) throw new Error(`Original request ${ref.id} unavailable or changed`);
      return source;
    });
  }
  function coverageGate(current: TaskRecord, phase: CoverageReview["phase"]): string[] {
    return strict || current.coverageRequired ? coverageProblems({ ...current, coverageRequired: true }, originalSources(current), phase) : [];
  }
  function mutationPreconditions(current: TaskRecord) {
    const issues = [...coverageGate(current, "intake"), ...repairPlanProblems(current)];
    if (issues.length) throw new Error(issues.join("\n"));
    const unread = current.principles.filter(principle => reads.get(physical(resolve(current.root, principle.path))) !== snapshot(current.root, [principle.path]).digest);
    if (unread.length) throw new Error(`Read the applicable principle sources before edits: ${unread.map(principle => resolve(current.root, principle.path)).join(", ")}`);
    if (needsBaseline(current)) throw new Error("Capture a native baseline or record concrete inapplicability before mutation.");
    if (current.contract?.baselineRequired && !current.contract.implementationStartedAt) database().mutate(current.id, current.revision, draft => { draft.contract!.implementationStartedAt = new Date().toISOString(); });
  }
  function bindReview(ctx: ExtensionContext, prompt: string): void {
    if (!/^(?:_r\.)?harness-reviewer(?:\.|$)/.test(ctx.agent.name ?? "") || ctx.agent.kind !== "sub" || !ctx.agent.parentId) throw new Error("Acceptance needs an actual fresh harness-reviewer child.");
    const parent = liveSession(ctx, ctx.agent.parentId);
    const parentSessionId = parent?.sessionManager.getSessionId();
    const taskId = parentSessionId && inheritedBinding(parentSessionId);
    const current = taskId && database().get(taskId);
    if (!current || current.ownerSessionId !== parentSessionId) throw new Error("Reviewer parent is not the task integration owner.");
    const branch = ctx.sessionManager.getBranch();
    const messages = branch.map(entry => record(record(entry).message)).filter(message => message.role === "user");
    const requests = messages.map(message => typeof message.content === "string" ? message.content : textOf({ content: message.content }));
    // On the first native prompt, before_agent_start precedes transcript append.
    requests.push(prompt);
    const ids = [...new Set(requests.flatMap(text => [...text.matchAll(/HARNESS_(?:REVIEW|COVERAGE):([a-f0-9-]{36})/g)].map(match => match[1])))];
    if (ids.length !== 1) throw new Error("Reviewer needs exactly one explicit native review request.");
    const coverage = current.coverageReviews?.find(item => item.id === ids[0]);
    if (coverage) {
      if (branch.some(entry => record(record(entry).message).role === "assistant") && coverage.reviewerSessionId !== sessionId(ctx)) throw new Error("Coverage needs a fresh reviewer session.");
      if (coverage.finishedAt || coverage.binding !== coverageBinding(current, originalSources(current), coverage.phase) || coverage.reviewerSessionId && coverage.reviewerSessionId !== sessionId(ctx)) throw new Error("Coverage packet is consumed or stale.");
      if (!coverage.reviewerSessionId) database().mutate(current.id, current.revision, draft => {
        Object.assign(draft.coverageReviews!.find(item => item.id === coverage.id)!, { reviewerId: ctx.agent.id, reviewerSessionId: sessionId(ctx) });
      });
      reviewBinding = { taskId: current.id, reviewId: coverage.id, allowed: [coverage.packetPath], coverage: true };
      return;
    }
    const review = current.contract?.reviews?.find(item => item.id === ids[0]);
    const candidate = current.contract?.candidates?.find(item => item.id === review?.candidateId);
    if (!review || review.finishedAt || !candidate || !candidateCurrent(current, candidate) || review.reviewerSessionId && review.reviewerSessionId !== sessionId(ctx)) throw new Error("Review request is unavailable, consumed or stale.");
    const packet = record(JSON.parse(readFileSync(review.packetPath, "utf8")));
    if (packet.reviewId !== review.id || packet.taskId !== current.id || record(packet.candidate).id !== candidate.id || !Array.isArray(packet.allowedPaths)) throw new Error("Review packet identity mismatch.");
    if (!review.reviewerSessionId) database().mutate(current.id, current.revision, draft => {
      Object.assign(draft.contract!.reviews!.find(item => item.id === review.id)!, { reviewerId: ctx.agent.id, reviewerSessionId: sessionId(ctx) });
    });
    reviewBinding = { taskId: current.id, reviewId: review.id, allowed: [review.packetPath, ...packet.allowedPaths.map(item => physical(resolve(current.root, String(item))))] };
  }
  type FinishedCheck = { receipt: Receipt; output: string; report?: TestReport; screenshots: BehaviorEvidence["screenshots"] };
  function appendReceipt(taskId: string, finished: FinishedCheck, revisions?: Record<string, number>, specification?: CheckSpecification, candidateId?: string): void {
    const { receipt, report, output, screenshots } = finished;
    database().mutate(taskId, undefined, draft => {
      const previous = draft.receipts.findIndex(item => item.id === receipt.id);
      if (previous >= 0 && draft.receipts[previous].outcome !== "incomplete") return;
      if (previous < 0) draft.receipts.push(receipt); else draft.receipts[previous] = receipt;
      if (draft.contract && revisions) draft.contract.receiptRevisions[receipt.id] = revisions;
      if (draft.contract && candidateId) (draft.contract.receiptCandidates ??= Object.create(null))[receipt.id] ??= candidateId;
      if (draft.contract && specification) {
        const specs = draft.contract.checkSpecifications ??= Object.create(null);
        specs[receipt.id] ??= specification;
        if (report) (draft.contract.testReports ??= Object.create(null))[receipt.id] = database().putTestReport(taskId, receipt.id, report);
        if (report && specification.compareWith) {
          const baseline = draft.contract.baselines?.find(item => item.id === specification.compareWith);
          const original = baseline && database().getTestReport(baseline.taskId, baseline.receiptId);
          if (!baseline || !original || !specification.reportPath || !specification.environment) throw new Error("The immutable baseline or native report is unavailable; do not reconstruct it from a later repair.");
          (draft.contract.comparisons ??= []).push(compareRegression(baseline, original, receipt, report, {
            command: regressionCommand(receipt, specification.reportPath), environment: specification.environment,
            tests: snapshot(draft.root, baseline.testPaths),
            ...(baseline.contractPaths.length ? { contracts: snapshot(draft.root, baseline.contractPaths) } : {}),
          }));
        }
        if (receipt.outcome !== "incomplete" || !receipt.jobId) {
          (draft.contract.behaviorEvidence ??= []).push(...collectBehaviorEvidence(draft, receipt, specification, report, output, screenshots));
        }
      }
      if (["failed", "empty", "unrecognized", "changed_during_run"].includes(receipt.outcome)) {
        const id = `check-${receipt.id}`;
        if (!draft.findings.some(item => item.id === id)) draft.findings.push({
          id, title: `Verification ${receipt.outcome}: ${receipt.command}`, origin: receipt.sessionId,
          kind: "check_failure", severity: "normal", relation: "causal", evidence: [receipt.id, receipt.outputPath], state: "open",
        });
      }
    });
  }
  async function completeNativeOutput(result: unknown, ctx: ExtensionContext, kind: CheckKind) {
    if (kind !== "test") return result;
    const native = record(result);
    const details = record(native.details);
    const meta = record(details.meta);
    if (!meta.truncation && !meta.minimized) return result;
    const artifactId = record(meta.minimized).artifactId ?? record(meta.truncation).artifactId;
    if (typeof artifactId !== "string" || !ctx.sessionManager.getArtifactPath) return result;
    const path = await ctx.sessionManager.getArtifactPath(artifactId);
    if (!path || !existsSync(path) || statSync(path).size > 8 * 1024 * 1024) return result;
    const fullMeta = { ...meta };
    delete fullMeta.truncation;
    delete fullMeta.minimized;
    return { ...native, content: [{ type: "text", text: readFileSync(path, "utf8") }], details: { ...details, meta: fullMeta } };
  }
  function activeEnvironmentIds(current: TaskRecord, owner?: string): string[] {
    return (current.testEnvironments ?? []).filter(item => item.state !== "cleaned" && (owner === undefined || item.ownerSessionId === owner)).map(item => item.id);
  }
  async function cleanupEnvironments(taskId: string, ids: string[]): Promise<string[]> {
    const errors: string[] = [];
    for (const id of new Set(ids)) {
      const current = database().get(taskId);
      const lease = current?.testEnvironments?.find(item => item.id === id);
      if (!lease) { errors.push(`${id}: ownership record is unavailable; no resource adoption`); continue; }
      if (lease.state === "cleaned") continue;
      const key = `${taskId}/${id}`;
      let pending = environmentCleanups.get(key);
      if (!pending) {
        pending = (async () => {
          if (lease.state !== "cleaning") database().mutate(taskId, undefined, draft => {
            draft.testEnvironments!.find(item => item.id === id)!.state = "cleaning";
          });
          const result = await testEnvironments.cleanup(lease);
          database().mutate(taskId, undefined, draft => {
            const owned = draft.testEnvironments!.find(item => item.id === id)!;
            owned.attempts.push(result);
            owned.state = result.errors.length ? "cleanup_failed" : "cleaned";
          });
          return result;
        })();
        environmentCleanups.set(key, pending);
      }
      try { errors.push(...(await pending).errors.map(error => `${id}: ${error}`)); }
      finally { if (environmentCleanups.get(key) === pending) environmentCleanups.delete(key); }
    }
    return errors;
  }
  async function cleanupCompletedResources(taskId: string, receipt: Receipt, terminal = false): Promise<void> {
    if (!receipt.testEnvironmentIds?.length || environmentReceipts.has(receipt.id) ||
        !terminal && receipt.jobId && receipt.exitCode === null && !receipt.harvestedAt) return;
    const errors = await cleanupEnvironments(taskId, receipt.testEnvironmentIds);
    environmentReceipts.add(receipt.id);
    // Keep the genuine native outcome/exit/report intact. Resource cleanup is a
    // separate durable completion obligation, not a rewritten test result.
    if (errors.length) receipt.summary += `; owned environment cleanup INCOMPLETE: ${errors.join("; ")}`;
  }
  function pendingVerification(current: TaskRecord, ctx: ExtensionContext): boolean {
    const actor = sessionId(ctx);
    if (!current.receipts.some(item => item.sessionId === actor && item.jobId && item.outcome === "incomplete" && !item.harvestedAt)) return false;
    const terminal = new Set<string>();
    for (const job of ctx.getAsyncJobSnapshot?.()?.recent ?? []) {
      if (["completed", "failed", "cancelled"].includes(job.status)) terminal.add(job.id);
    }
    return current.receipts.some(item => item.sessionId === actor && item.jobId && item.outcome === "incomplete" && !item.harvestedAt && !terminal.has(item.jobId));
  }

  async function cleanupSessionResources(ctx: ExtensionContext, actor = sessionId(ctx)): Promise<string[]> {
    if (isIsolatedReview(ctx) || !store && !activeId && !marker(ctx.sessionManager)) return [];
    environmentSessions.add(actor);
    const errors: string[] = [];
    for (const current of database().list()) {
      const owner = ctx.agent.kind === "main" && current.ownerSessionId === actor ? undefined : actor;
      errors.push(...await cleanupEnvironments(current.id, activeEnvironmentIds(current, owner)));
    }
    if (errors.length) ctx.ui.notify(`Owned test environment cleanup is incomplete: ${errors.join("; ")}`, "error");
    return errors;
  }

  async function finishReceipt(receipt: Receipt, result: unknown, ctx: ExtensionContext, specification?: CheckSpecification): Promise<FinishedCheck> {
    const complete = await completeNativeOutput(result, ctx, receipt.kind);
    let evaluated = evaluateResult(complete, receipt.kind);
    const output = textOf(complete);
    let report: TestReport | undefined;
    const screenshots: BehaviorEvidence["screenshots"] = [];
    const nativeOutcome = evaluateResult(complete, "command");
    if (specification?.reportPath && (nativeOutcome.outcome === "passed" || nativeOutcome.outcome === "failed" && nativeOutcome.exitCode !== null)) {
      try {
        if (!specification.testRunner) throw new Error("Machine report lacks one recognized native test-runner invocation; echoed summaries and compound report-writing scripts are not behavioral proof");
        const reportFile = realpathSync(specification.reportPath);
        if (!inside(realpathSync(join(stateDir, "reports")), reportFile)) throw new Error("Report escaped its private allocated directory");
        const before = statSync(reportFile);
        // Filesystem clocks carry sub-millisecond values; startedAt is whole milliseconds.
        if (!before.isFile() || before.size > 8 * 1024 * 1024 || Math.ceil(before.mtimeMs) < Date.parse(receipt.startedAt)) throw new Error("Report is stale or is not a bounded regular file from this check");
        report = parseJUnit(readFileSync(reportFile, "utf8"));
        const after = statSync(reportFile);
        if (before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw new Error("Report changed while being collected");
        chmodSync(reportFile, 0o600);
        const passed = report.cases.filter(item => item.outcome === "passed").length;
        const failed = report.cases.filter(item => item.outcome === "failed" || item.outcome === "error").length;
        if (evaluated.outcome !== "failed") evaluated = {
          outcome: failed || report.errors ? "failed" : passed ? "passed" : "empty", exitCode: 0,
          summary: `JUnit: ${passed} passed, ${failed} failed/error, ${report.cases.length - passed - failed} skipped`,
        };
        if (specification.kind === "browser") {
          const selectedTests = new Set(specification.browserTestIds ?? []);
          let screenshotBytes = 0;
          for (const test of report.cases) for (const attachment of test.attachments) {
            if (!selectedTests.has(test.id)) continue;
            if (!attachment.toLowerCase().endsWith(".png")) continue;
            const imagePath = realpathSync(resolve(dirname(reportFile), attachment));
            if (!inside(receipt.before.root, imagePath)) throw new Error("Browser screenshot escaped task root");
            const info = statSync(imagePath);
            if (!info.isFile() || info.size > 16 * 1024 * 1024 || Math.ceil(info.mtimeMs) < Date.parse(receipt.startedAt)) throw new Error("Browser screenshot is missing, stale or oversized");
            screenshotBytes += info.size;
            if (screenshotBytes > 64 * 1024 * 1024) throw new Error("Selected browser screenshots exceed the 64 MiB evidence bound");
            const bytes = readFileSync(imagePath);
            if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || bytes.toString("ascii", 12, 16) !== "IHDR") throw new Error("Browser attachment is not a PNG screenshot");
            const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
            if (!width || !height) throw new Error("Browser screenshot has empty dimensions");
            screenshots.push({ testId: test.id, path: imagePath, digest: createHash("sha256").update(bytes).digest("hex"), width, height });
          }
        }
      } catch (error) {
        evaluated = { outcome: "incomplete", exitCode: 0, summary: `Machine report unavailable/incomplete: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const after = snapshot(receipt.before.root, receipt.before.paths);
    return { receipt: {
      ...receipt, ...evaluated, after, finishedAt: new Date().toISOString(),
      outcome: snapshotEqual(receipt.before, after) ? evaluated.outcome : "changed_during_run",
      outputPath: saveOutput(randomUUID(), output),
    }, output, report, screenshots };
  }
  async function harvest(ctx: ExtensionContext): Promise<void> {
    const current = task(ctx);
    if (!current) return;
    const session = liveSession(ctx);
    const jobs = ctx.getAsyncJobSnapshot?.();
    if (!session || !("inspectAsyncJob" in session) || typeof session.inspectAsyncJob !== "function" || !jobs) return;
    for (const receipt of current.receipts) {
      if (receipt.sessionId !== sessionId(ctx) || !receipt.jobId || receipt.outcome !== "incomplete" || receipt.harvestedAt) continue;
      const job = jobs.recent.find(item => item.id === receipt.jobId);
      if (!job || !["completed", "failed", "cancelled"].includes(job.status)) continue;
      const inspection = record(session.inspectAsyncJob(receipt.jobId));
      if (typeof inspection.exitCode !== "number") {
        await cleanupCompletedResources(current.id, receipt, true);
        continue; // Cancellation without a native exit code never becomes a pass.
      }
      const result = {
        content: [{ type: "text", text: typeof inspection.output === "string" ? inspection.output : "" }],
        details: { exitCode: inspection.exitCode, wallTimeMs: Math.max(0, Date.now() - Date.parse(receipt.startedAt)), ...(typeof inspection.artifactId === "string" ? { meta: { truncation: { artifactId: inspection.artifactId } } } : {}) },
        isError: inspection.exitCode !== 0,
      };
      let specification = current.contract?.checkSpecifications?.[receipt.id];
      // The bounded public inspector omits native trace details. Read only this session's
      // already-owned settled job; never enumerate another agent's jobs.
      if (specification && "asyncJobManager" in session) {
        const manager = record(session.asyncJobManager);
        const settled = typeof manager.getJob === "function" ? record(manager.getJob(receipt.jobId)) : {};
        const process = record(settled.process);
        if (settled.ownerId === ctx.agent.id && ["completed", "failed", "cancelled"].includes(String(settled.status)) && process.command === receipt.command && process.cwd === receipt.cwd) {
          specification = { ...specification, testRunner: nativeTestRunner(settled.latestDetails), browserRunner: nativeBrowserRunner(settled.latestDetails) };
        }
      }
      const completed = await finishReceipt(receipt, result, ctx, specification);
      completed.receipt.harvestedAt = new Date().toISOString();
      await cleanupCompletedResources(current.id, completed.receipt, true);
      appendReceipt(current.id, completed, undefined, specification);
    }
  }
  function policyAtStart(current: TaskRecord): ProjectPolicy {
    const saved = current.decisions.find(item => item.id === "harness-project-policy");
    if (!saved) throw new Error("Task has no captured architecture policy; fork or start a task before verification.");
    return JSON.parse(saved.choice);
  }
  async function problems(current: TaskRecord): Promise<string[]> {
    const fresh = new Map<string, boolean>();
    const result = completionProblems(current, receipt => {
      if (!fresh.has(receipt.id)) fresh.set(receipt.id, receiptFresh(receipt));
      return fresh.get(receipt.id)!;
    }, id => {
      const follow = database().get(id);
      return !!follow && follow.id !== current.id && follow.root === current.root;
    });
    result.push(...coverageGate(current, "intake"), ...coverageGate(current, "completion"));
    const artifacts = new Map<string, boolean>();
    for (const observation of current.contract?.behaviorEvidence ?? []) {
      if (observation.incompleteReason || !current.requirements.some(item => item.evidence.includes(observation.receiptId))) continue;
      for (const image of observation.screenshots) {
        const key = `${image.path}:${image.digest}`;
        if (!artifacts.has(key)) {
          try {
            const file = realpathSync(image.path);
            const info = statSync(file);
            artifacts.set(key, (inside(current.root, file) || inside(join(stateDir, "browser", observation.receiptId), file)) && info.isFile() && info.size <= 16 * 1024 * 1024 && createHash("sha256").update(readFileSync(file)).digest("hex") === image.digest);
          } catch { artifacts.set(key, false); }
        }
        if (!artifacts.get(key)) result.push(`${observation.requirementId}: browser artifact ${image.path} is missing or changed; collect current surface proof`);
      }
    }
    const original = policyAtStart(current);
    const live = loadPolicy(current.root);
    result.push(...await architectureProblems(current.root, original));
    if (JSON.stringify(live.boundaries) !== JSON.stringify(original.boundaries)) result.push(...await architectureProblems(current.root, live));
    return [...new Set(result)];
  }
  const reply = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
  const z = pi.zod;
  const linkSchema = z.object({
    id: z.string(), description: z.string(), paths: z.array(z.string()),
    state: z.enum(["pending", "verified", "not_applicable"]).optional(),
    evidence: z.array(z.string()).optional(), reason: z.string().optional(),
  });
  const requirementSchema = z.object({
    id: z.string(), text: z.string(), owner: z.string().optional(), paths: z.array(z.string()),
    verification: z.enum(["command", "test"]).optional(), links: z.array(linkSchema).optional(),
  });
  const impactSchema = z.object({
    requirementId: z.string(), revision: z.number().int().min(1),
    scope: z.enum(["local", "cross_component", "public_contract"]), reason: z.string(),
    stages: z.array(z.object({
      role: z.enum(["entry", "application", "state", "consumer", "surface"]),
      path: z.string().optional(), linkId: z.string().optional(), notApplicableReason: z.string().optional(),
    })),
    contracts: z.array(z.object({
      id: z.string(), file: z.string(), symbol: z.string(), navigationId: z.string(),
      consumers: z.array(z.object({ path: z.string(), disposition: z.enum(["migrated", "unchanged"]), linkId: z.string().optional(), reason: z.string().optional() })),
    })),
    lifecycle: z.array(z.object({ kind: z.enum(["initialization", "restart", "cancellation", "cleanup", "migration"]), linkId: z.string() })),
  });
  const behaviorSchema = z.object({
    requirementId: z.string(), revision: z.number().int().min(1),
    surface: z.enum(["none", "cli", "browser"]), journey: z.string(), url: z.string().optional(),
    assertions: z.array(z.object({
      id: z.string(), kind: z.enum(["test", "integration", "browser", "cli", "external"]), description: z.string(),
      testId: z.union([z.string(), z.object({ suite: z.string(), name: z.string() })]).optional().describe("Exact planned runner identity as {suite,name}; legacy encoded strings accepted. New tests may declare it before files or reports exist. For existing tests, use harness report to discover identities. A plan is not evidence: actual runner results and required artifacts must match; never invent XML."),
      command: z.string().optional(), expectedOutput: z.string().optional(),
    })),
    states: z.array(z.object({
      state: z.enum(["primary", "loading", "empty", "error", "success", "recovery", "keyboard", "responsive"]),
      assertionId: z.string().optional(), notApplicableReason: z.string().optional(),
    })),
  });
  const budgetAmounts = z.object({
    dollars: z.number().nonnegative().max(Number.MAX_VALUE).optional(),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
  });
  const parameters = z.object({
      op: z.enum(["preflight", "map", "start", "attach", "claim", "fork", "status", "capsule", "queue", "update", "note", "finding", "triage", "check", "cancel_check", "pause", "resume", "finish", "source", "amend", "assign", "acknowledge", "retire", "migrate", "impact", "behavior", "report", "baseline", "seal", "review", "budget", "recover", "context", "repair_plan", "delivery", "guide", "browser", "execute", "coverage_review", "environment"]),
      root: z.string().optional(), target: z.string().optional(), query: z.string().optional(), maxFiles: z.number().optional(),
      taskId: z.string().optional(), intent: z.string().optional(), nonGoals: z.array(z.string()).optional(),
      revision: z.number().optional(),
      requirements: z.array(requirementSchema).optional(),
      principles: z.array(z.object({ path: z.string(), why: z.string() })).optional(),
      sourceId: z.string().optional(), sourceIds: z.array(z.string()).optional(),
      receiptId: z.string().optional(), cursor: z.number().int().min(0).optional(),
      contractRevision: z.number().int().min(1).optional(), workerId: z.string().optional(),
      assignments: z.array(z.object({ id: z.string(), requirementIds: z.array(z.string()), ownedPaths: z.array(z.string()) })).optional(),
      impact: impactSchema.optional(),
      behavior: behaviorSchema.optional(),
      repairPlan: z.object({
        contractRevision: z.number().int().min(1), findingIds: z.array(z.string()),
        symptom: z.string(), cause: z.string(), evidence: z.array(z.string()),
        change: z.string(), preserves: z.array(z.string()),
        checks: z.array(z.object({ requirementId: z.string(), assertionIds: z.array(z.string()) })),
      }).optional(),
      deployment: z.object({ target: z.string(), revision: z.string(), receiptId: z.string().optional() }).optional(),
      requirementId: z.string().optional(), state: z.enum(["pending", "implemented", "integrated", "verified"]).optional(),
      paths: z.array(z.string()).optional(), links: z.array(linkSchema).optional(), evidence: z.array(z.string()).optional(),
      nextAction: z.string().optional(), deadEnd: z.string().optional(), reason: z.string().optional(),
      decision: z.object({ id: z.string(), choice: z.string(), reason: z.string(), rejected: z.array(z.string()) }).optional(),
      findingId: z.string().optional(), title: z.string().optional(),
      kind: z.enum(["reported", "confirmed", "suspected", "check_failure"]).optional(),
      severity: z.enum(["critical", "high", "normal", "low"]).optional(), relation: z.enum(["causal", "adjacent", "unrelated"]).optional(),
      owner: z.string().optional(), disposition: z.enum(["fix_now", "separate_task", "not_a_bug", "accepted_risk"]).optional(),
      resolved: z.boolean().optional(), followUpTask: z.string().optional(),
      repairNow: z.boolean().optional().describe("triage: explicitly authorize a separate low-risk repair under the standing maintenance policy; final settlement waits for it"),
      command: z.string().optional(), cwd: z.string().optional(), checkKind: z.enum(["command", "test"]).optional(),
      writable: z.array(z.string()).optional().describe("execute: existing task-relative files/directories to mount writable; defaults to read-only."),
      timeoutMs: z.number().int().positive().max(300000).optional(),
      testEnvironment: z.object({
        action: z.enum(["begin", "track", "cleanup", "status"]),
        kind: z.enum(["docker", "compose", "process"]).optional(),
        id: z.string().optional(), pid: z.number().int().min(2).optional(),
      }).optional().describe("Declare ownership before startup; use the issued Docker label/Compose project/process marker. Register actual process leaders before verification. Cleanup never removes data or adopts existing resources."),
      phase: z.enum(["intake", "completion"]).optional(),
      scenario: z.object({
        url: z.string(), viewports: z.array(z.object({ width: z.number().int(), height: z.number().int() })),
        steps: z.array(z.object({
          kind: z.enum(["click", "fill", "press", "visible", "text", "attribute", "count", "before"]),
          selector: z.string(), id: z.string().optional(), value: z.string().optional(),
          name: z.string().optional(), other: z.string().optional(), count: z.number().int().optional(),
        })),
      }).optional(),
      runner: z.object({ name: z.enum(["bun", "node", "pytest", "playwright"]), args: z.array(z.string()).optional() }).optional().describe("Installed runner generates its own machine report. No hand-authored JUnit. Cannot combine with command."),
      evidenceType: z.enum(["test", "integration", "browser", "cli", "external", "build", "typecheck"]).optional(),
      claims: z.array(z.object({ requirementId: z.string(), assertions: z.array(z.string()) })).optional(),
      reportFormat: z.enum(["junit"]).optional(),
      baselineId: z.string().optional(), compareWith: z.string().optional(),
      testPaths: z.array(z.string()).optional(), contractPaths: z.array(z.string()).optional(),
      budget: z.object({
        limits: budgetAmounts,
        completionReserve: budgetAmounts.optional(),
        deadlineAt: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
        unknownRequestDollars: z.number().positive().max(Number.MAX_VALUE).optional(),
      }).optional(),
      purpose: z.enum(["implementation", "integration", "verification", "review"]).optional(),
      section: z.enum(recoverySections).optional(),
      itemId: z.string().optional(), itemIndex: z.number().int().nonnegative().optional(),
      offset: z.number().int().nonnegative().optional(),
  });
  pi.registerTool({
    name: "harness", label: "Harness", loadMode: "discoverable",
    description: "Repository reliability. New here? guide returns exact workflow, prerequisites and runner examples. check runner:{name,args} avoids hand-filled JUnit; diagnostic builds need no report. Native receipts only; guide/status distinguish deployment from acceptance. start before edits; finish after real proof.",
    approval: (args: unknown) => {
      const op = record(args).op;
      return typeof op === "string" && ["guide", "preflight", "map", "status", "capsule", "queue", "source", "report", "recover", "context"].includes(op) ? "read" : "write";
    },
    parameters,
    async execute(callId, rawParams, signal, _onUpdate, ctx) {
      try {
        const params = parameters.parse(rawParams);
        if (isIsolatedReview(ctx)) throw new Error("Independent reviewers receive only explicitly supplied context; harness task memory and mutations are unavailable.");
        bind(ctx);
        if (params.op === "guide") {
          const selected = task(ctx);
          return reply({ ...verificationGuide(selected), executionBoundary: strict || selected?.executionRequired ? "strict" : "legacy", coverageGate: strict || !!selected?.coverageRequired });
        }
        if (params.runner) {
          if (params.op !== "check" || params.command) throw new Error("runner is supported by check only; choose runner or command, not both.");
          params.command = runnerCommand(params.runner.name, params.runner.args);
          params.reportFormat = "junit";
          params.checkKind = "test";
          params.evidenceType ??= params.runner.name === "playwright" ? "browser" : "test";
        }
        if (params.op === "preflight") return reply(inspectProject(ctx.cwd, params.target ?? params.root));
        if (params.op === "map") return reply(await mapProject(params.root ? realpathSync(resolve(ctx.cwd, params.root)) : inspectProject(ctx.cwd).root, { query: params.query, maxFiles: params.maxFiles }));
        if (params.op === "queue") return reply(database().list(params.root ? realpathSync(resolve(ctx.cwd, params.root)) : inspectProject(ctx.cwd).root).filter(item => item.status === "queued" || item.status === "paused").map(item => ({ id: item.id, revision: item.revision, status: item.status, repairAuthorized: item.repairAuthorized === true, intent: item.intent, nextAction: item.nextAction })));
        if (params.op === "start" || params.op === "fork") {
          const previous = task(ctx);
          if (previous?.status === "active" && previous.ownerSessionId === sessionId(ctx)) throw new Error(`Task ${previous.id} is active. Finish or pause it before starting another.`);
          if (ctx.agent.kind === "sub" && previous && inherited) throw new Error("Use the inherited task to report findings and evidence; the parent owns acceptance state.");
          const source = params.op === "fork" ? database().get(params.taskId ?? previous?.id ?? "") : undefined;
          if (params.op === "fork" && !source) throw new Error("fork requires an existing taskId.");
          const root = source?.root ?? realpathSync(params.root ? resolve(ctx.cwd, params.root) : inspectProject(ctx.cwd).root);
          if (!statSync(root).isDirectory()) throw new Error("Task root must be a directory.");
          const intent = (params.intent ?? source?.intent ?? "").trim();
          if (!intent) throw new Error("start requires approved intent, not an inferred replacement for the user request.");
          const requirements: Requirement[] = source ? source.requirements.map(item => ({ ...item, state: "pending", evidence: [], links: item.links.map(link => ({ ...link, state: "pending", evidence: [] })) })) : (params.requirements ?? []).map(item => ({
            ...item, owner: item.owner?.trim() || ctx.agent.id, state: "pending", verification: item.verification ?? "command", evidence: [],
            links: item.links?.map(link => ({ ...link, state: "pending", evidence: [] })) ?? [{ id: `${item.id}-behavior`, description: item.text, paths: item.paths, state: "pending", evidence: [] }],
          }));
          if (!requirements.length || new Set(requirements.map(item => item.id)).size !== requirements.length) throw new Error("Provide a nonempty, unique acceptance ID for every requested behavior.");
          for (const requirement of requirements) {
            if (!requirement.id.trim() || !requirement.text.trim() || !requirement.paths.length) throw new Error("Every acceptance item needs id, text and relevant source/test paths.");
            snapshot(root, requirement.paths);
          }
          const policy = loadPolicy(root);
          const principles = [...new Map([...policy.principles, ...source?.principles ?? [], ...params.principles ?? []].map(item => [item.path, item])).values()];
          for (const principle of principles) {
            const path = localPath(root, principle.path);
            if (!path || !inside(root, path) || !existsSync(path) || !statSync(path).isFile()) throw new Error(`Principle must be an existing project-local file: ${principle.path}`);
          }
          const now = new Date().toISOString();
          const original = source?.contract ? undefined : captureSource(ctx, intent)!;
          const legacy = source && !source.contract ? database().putSource(requestSource(source.ownerSessionId, `legacy-task:${source.id}`, source.intent, "legacy_intent")) : undefined;
          const originals = legacy ? [sourceReference(legacy), ...(original?.kind === "user_message" ? [sourceReference(original)] : [])] : original ? [sourceReference(original)] : [];
          const contract = source?.contract ? {
            ...structuredClone(source.contract), workers: [], receiptRevisions: Object.create(null),
            impactRequired: true as const, behaviorRequired: true as const, behaviors: source.contract.behaviors ?? [],
            baselineRequired: true as const,
            ...(!source.contract.baselineRequired ? { baselineNotApplicableReason: "Continuation of a contract predating baseline enforcement: no pre-implementation roster was captured; historical causality is unavailable." } : {}),
            behaviorEvidence: [], checkSpecifications: Object.create(null), testReports: Object.create(null), comparisons: [],
            candidateRequired: true as const, candidates: [], receiptCandidates: Object.create(null), reviews: [],
            maintainabilityRequired: true as const,
          } : createContract(requirements, originals);
          if (!source) contract.initialSnapshot = snapshot(root, [...new Set(requirements.flatMap(item => item.paths))]);
          else if (!source.contract) contract.baselineNotApplicableReason = "Legacy task predates pre-mutation baseline capture; the original baseline is unavailable, not reconstructed from its current implementation.";
          const current = database().create({
            version: 1, id: randomUUID(), revision: 0, root, ownerSessionId: sessionId(ctx), parentTaskId: source?.id, contract,
            ...(strict || source?.executionRequired ? { executionRequired: true } : {}),
            ...(strict || source?.coverageRequired ? { coverageRequired: true } : {}),
            status: "active", intent, nonGoals: params.nonGoals ?? source?.nonGoals ?? [], requirements,
            principles, decisions: [{ id: "harness-project-policy", choice: JSON.stringify(policy), reason: "Captured before implementation; completion checks both original and current boundaries, so removing a rule cannot erase an obligation.", rejected: [] }, ...source?.decisions.filter(item => item.id !== "harness-project-policy") ?? []],
            findings: source?.findings.filter(item => item.state === "open") ?? [], receipts: [], deadEnds: source?.deadEnds ?? [],
            nextAction: params.nextAction ?? "Inspect applicable principles, entry points, consumers and tests.", createdAt: now, updatedAt: now,
          });
          activate(current.id, ctx);
          return reply(renderCapsule(current));
        }
        if (params.op === "attach") {
          const current = database().get(params.taskId ?? "");
          if (!current) throw new Error("Unknown taskId.");
          if (ctx.agent.kind === "main" && current.ownerSessionId !== sessionId(ctx)) throw new Error("This task belongs to another session. Use fork for an independent continuation; the original remains preserved.");
          const previous = task(ctx);
          if (previous && previous.id !== current.id && previous.status === "active" && (armed || flights.size || pendingVerification(previous, ctx))) throw new Error("Wait for the owned finite verification or explicitly cancel/pause before changing tasks; its services must not be stopped mid-check.");
          if (previous && previous.id !== current.id) await cleanupEnvironments(previous.id,
            activeEnvironmentIds(previous, ctx.agent.kind === "main" && previous.ownerSessionId === sessionId(ctx) ? undefined : sessionId(ctx)));
          activate(current.id, ctx);
          return reply(renderCapsule(current));
        }
        if (params.op === "claim") {
          if (ctx.agent.kind !== "main") throw new Error("Only a top-level owner may explicitly claim a queued or paused task.");
          const previous = task(ctx);
          if (previous?.status === "active" && previous.ownerSessionId === sessionId(ctx)) throw new Error("Pause or finish the current task before claiming another.");
          if (!params.taskId || params.revision === undefined) throw new Error("claim requires taskId and its current revision from status.");
          const claimed = database().claim(params.taskId, params.revision, sessionId(ctx));
          activate(claimed.id, ctx);
          return reply(renderCapsule(claimed));
        }
        await harvest(ctx);
        const selected = task(ctx);
        const mutating = !["status", "capsule", "recover", "context", "source", "report"].includes(params.op);
        if (mutating && params.taskId !== undefined && params.taskId !== selected?.id) {
          throw new Error("taskId does not match the bound task. Check status and explicitly attach the owned task before continuing.");
        }
        const current = params.taskId && ["status", "capsule", "recover", "context"].includes(params.op)
          ? database().get(params.taskId)
          : selected && mutating && (strict || selected.coverageRequired) ? captureAmendmentSource(selected, ctx) : selected;
        if (["status", "capsule"].includes(params.op)) {
          if (!current) return reply("No bound task. Read-only work is unrestricted; start a task before local edits.");
          const compact = () => ({
            taskId: current.id, revision: current.revision, contractRevision: current.contract?.revision, status: current.status,
            delivery: deliveryStatus(current),
            guidance: { operation: "guide", next: assessVerificationReadiness(current) },
            partial: true, capsule: renderFocusedContext(current, ctx.agent.kind === "sub" ? ctx.agent.id : undefined, 4000),
            sections: recoverySections, recovery: "Use recover with section and cursor for bounded indexes; pin revision when reconstructing details. No omitted obligation is waived.",
            receiptCount: current.receipts.length,
          });
          if (current.receipts.length > 5 || current.requirements.length > 10 || JSON.stringify(current).length > 6000) return reply(compact());
          const view = {
            ...(params.op === "status" ? { task: current } : {}),
            capsule: renderFocusedContext(current, ctx.agent.kind === "sub" ? ctx.agent.id : undefined),
            taskId: current.id, revision: current.revision, contractRevision: current.contract?.revision, status: current.status,
            receipts: current.receipts.map(item => ({ id: item.id, kind: item.kind, outcome: item.outcome, summary: item.summary, outputPath: item.outputPath, fresh: receiptFresh(item) })),
          };
          return reply(JSON.stringify(view).length <= 12000 ? view : compact());
        }
        if (!current) throw new Error("No bound task; start or attach first.");
        if (params.op === "recover") {
          const section = params.section ?? "requirements";
          const page = recoveryPage(current, section, section === "sources" ? { ...params, offset: 0 } : params);
          if (section === "sources" && "itemIndex" in page) {
            const source = database().getSource(current.contract!.sources[page.itemIndex].id);
            if (!source) throw new Error("Captured original source is unavailable; do not substitute an interpretation.");
            return reply({ ...page, ...recoveryChunk(source, params.offset) });
          }
          return reply(page);
        }
        if (params.op === "context") {
          const text = focusedBlock(current, ctx);
          const estimate = record(ctx).estimateTokens;
          if (contextCache!.estimate === undefined && typeof estimate === "function") contextCache!.estimate = estimate.call(ctx, text);
          return reply({ taskId: current.id, revision: current.revision, role: ctx.agent.kind, text,
            estimate: contextCache!.estimate ?? { unavailable: "Native tokenizer measurement is unavailable in this binary." },
            note: "Estimate covers only this harness system-prompt block, not tools, full context, provider cache hits or billed tokens. Actual usage remains native session telemetry." });
        }
        if (params.op === "budget") {
          const gate = budgetControls(ctx, true)!;
          if (params.budget || params.purpose) {
            requireTask(ctx, true);
            if (ctx.agent.kind !== "main") throw new Error("Only the root integration owner configures allocations or changes protected-work purpose.");
            if (params.budget) {
              if (Object.keys(params.budget.limits).length && !params.budget.completionReserve) throw new Error("Declare completionReserve explicitly for resource limits. Use measured expected completion work or a deliberate configured amount; the harness does not invent a percentage.");
              gate.configureTask(current.id, params.budget);
            }
            if (!gate.taskBudget(current.id)) throw new Error("Configure this task's native allocation before changing purpose.");
            gate.bindTask(sessionId(ctx), current.id, params.purpose ?? "implementation");
          }
          return reply({
            taskId: current.id, budget: gate.taskBudget(current.id) ?? null,
            note: "Spent is observed native usage. Reserved is conservative estimated in-flight usage; protectedRemaining is held for integration, verification and review. Provider actuals can exceed estimates. Abandoned billing stays uncertain, not free capacity. No implicit token or wall-time cap is added.",
          });
        }
        if (params.op === "report") {
          if (!params.receiptId || !current.contract?.testReports?.[params.receiptId]) throw new Error("Report is not part of this task.");
          const report = database().getTestReport(current.id, params.receiptId);
          if (!report) throw new Error("Native report artifact is unavailable; do not replace it with a summary.");
          const cases = params.query ? report.cases.filter(item => item.id.includes(params.query!)) : report.cases;
          const start = params.cursor ?? 0;
          return reply({
            receiptId: params.receiptId, ...current.contract.testReports[params.receiptId],
            cases: cases.slice(start, start + 50).map(item => ({ id: item.id, testId: { suite: item.suite, name: item.name }, outcome: item.outcome, ...(item.file ? { file: item.file } : {}) })),
            ...(start + 50 < cases.length ? { nextCursor: start + 50 } : {}),
            rawArtifact: current.contract.checkSpecifications?.[params.receiptId]?.reportPath,
          });
        }
        if (params.op === "source") {
          if (!params.sourceId || !current.contract?.sources.some(item => item.id === params.sourceId)) throw new Error("Source is not part of the selected task.");
          const source = database().getSource(params.sourceId);
          if (!source) throw new Error("Captured request source is unavailable; do not substitute an interpretation.");
          return reply(source);
        }
        if (params.op === "acknowledge") {
          if (params.contractRevision === undefined) throw new Error("Provide the assigned contractRevision from the task capsule.");
          const updated = database().mutate(current.id, current.revision, draft => acknowledgeWorker(draft, ctx.agent.id, sessionId(ctx), params.contractRevision!));
          return reply({ acknowledged: true, workerId: ctx.agent.id, assignment: updated.contract?.workers.find(item => item.id === ctx.agent.id) });
        }
        if (params.op === "finding") {
          if (!params.title?.trim() || !params.evidence?.length) throw new Error("A finding needs a title and evidence references. Preserve user reports as reported, not suspected.");
          const finding: Finding = { id: randomUUID(), title: params.title, origin: sessionId(ctx), kind: params.kind ?? "suspected", severity: params.severity ?? "normal", relation: params.relation ?? "unrelated", evidence: params.evidence, state: "open" };
          addFinding(current.id, finding);
          if (finding.severity === "critical") ctx.ui.notify(`Critical finding ${finding.id}: ${finding.title}`, "error");
          return reply(finding);
        }
        if (params.op === "environment") {
          const input = params.testEnvironment;
          if (!input) throw new Error("environment requires testEnvironment.action.");
          if (ctx.agent.kind === "sub") {
            const problem = workerAccessProblem(current, ctx.agent.id, sessionId(ctx));
            if (problem) throw new Error(problem);
          } else requireTask(ctx, true);
          const actor = sessionId(ctx);
          const eligible = (current.testEnvironments ?? []).filter(item => ctx.agent.kind === "main" || item.ownerSessionId === actor);
          if (input.action === "status") return reply({
            environments: eligible.filter(item => input.id ? item.id === input.id : item.state !== "cleaned"),
            cleaned: eligible.filter(item => item.state === "cleaned").length,
          });
          if (input.action === "begin") {
            if (current.status !== "active" || !input.kind) throw new Error("Begin requires an active task and an explicit environment kind.");
            if (activeEnvironmentIds(current, actor).length >= 16) throw new Error("Clean existing owned test environments before starting more.");
            const lease = await testEnvironments.begin(input.kind, actor);
            database().mutate(current.id, current.revision, draft => { (draft.testEnvironments ??= []).push(lease); });
            environmentSessions.add(actor);
            return reply({ environment: lease, startup: testEnvironments.startup(lease),
              lifecycle: "Apply this ownership before startup; the next finite native check automatically stops its attached resources on success/failure/cancellation. Pause/finish/session exit also clean. Do not reuse a cleaned lease." });
          }
          const lease = input.id ? eligible.find(item => item.id === input.id) : undefined;
          if (input.id && !lease) throw new Error("Unknown or foreign environment ownership ID.");
          if (input.action === "track") {
            if (!lease || input.pid === undefined) throw new Error("Track requires the issued process environment ID and actual new session/group leader PID.");
            const group = testEnvironments.track(lease, input.pid);
            database().mutate(current.id, current.revision, draft => {
              const owned = draft.testEnvironments!.find(item => item.id === lease.id)!;
              if (!owned.processGroups!.some(item => item.pid === group.pid)) owned.processGroups!.push(group);
            });
            return reply({ environmentId: lease.id, processGroup: group });
          }
          const ids = lease ? [lease.id] : eligible.filter(item => item.state !== "cleaned").map(item => item.id);
          const errors = await cleanupEnvironments(current.id, ids);
          return { ...reply({ environmentIds: ids, cleanupComplete: !errors.length, errors }), ...(errors.length ? { isError: true } : {}) };
        }
        if (params.op === "check") {
          if (current.status !== "active") throw new Error("Resume the task before collecting new evidence.");
          if (ctx.agent.kind !== "sub" && current.ownerSessionId !== sessionId(ctx)) throw new Error("Task ownership changed; fork or explicitly claim paused work rather than collecting another owner's evidence.");
          if (ctx.agent.kind === "sub") {
            const problem = workerAccessProblem(current, ctx.agent.id, sessionId(ctx));
            if (problem) throw new Error(problem);
          }
          if (armed || flights.size) throw new Error("An evidence check is already armed/in flight. Complete it or cancel_check with a reason.");
          budgetPhase(current, ctx, "verification");
          if (!params.command?.trim()) throw new Error("check requires the exact native bash command.");
          if (params.claims?.length) {
            const issues = assessVerificationReadiness(current, params.claims.map(c => c.requirementId));
            if (issues.length) return { ...reply({ ready: false, issues, nextAction: "Complete the listed prerequisites, then retry check. Use guide for examples; do not fabricate artifacts or relabel the surface." }), isError: true };
          }
          if (params.compareWith && (!current.contract?.baselines?.some(item => item.id === params.compareWith) || !params.reportFormat || params.checkKind !== "test")) throw new Error("A regression comparison needs an existing immutable baseline and a native JUnit test check.");
          const paths = [...new Set([...(params.paths ?? current.requirements.flatMap(item => item.paths)), ...current.principles.map(item => item.path), ".omp/reliability.json"])];
          if (!paths.length) throw new Error("Declare the relevant source/test paths before collecting evidence.");
          snapshot(current.root, paths);
          const cwd = realpathSync(resolve(current.root, params.cwd ?? "."));
          if (!inside(current.root, cwd)) throw new Error("Verification cwd must be within the task root.");
          let revisions = current.contract ? contractRevisions(current.contract) : undefined;
          if (revisions && ctx.agent.kind === "sub") {
            const assignment = current.contract!.workers.find(item => item.id === ctx.agent.id);
            revisions = Object.fromEntries(Object.entries(revisions).filter(([id]) => assignment?.requirementIds.includes(id)));
          }
          let command = params.command;
          let reportPath: string | undefined;
          if (params.reportFormat) {
            if (!command.includes("{{report}}")) throw new Error("A JUnit check command must include {{report}} for its private, unique runner artifact path.");
            const reportDir = join(stateDir, "reports");
            mkdirSync(reportDir, { recursive: true, mode: 0o700 });
            reportPath = join(reportDir, `${randomUUID()}.xml`);
            command = command.replaceAll("{{report}}", `'${reportPath.replaceAll("'", "'\\''")}'`);
          } else if (command.includes("{{report}}")) throw new Error("Select reportFormat:junit before using {{report}}.");
          let specification: CheckSpecification | undefined;
          if (params.evidenceType || params.reportFormat || params.claims?.length) {
            if (!current.contract) throw new Error("Migrate legacy work before collecting typed behavioral proof.");
            const kind = params.evidenceType ?? (params.checkKind === "test" ? "test" : "build");
            if (["test", "integration", "browser"].includes(kind) && (params.checkKind !== "test" || !reportPath)) throw new Error("Typed test/integration/browser evidence needs checkKind:test and a fresh JUnit report.");
            const claims = compileBehaviorClaims(current, params.claims ?? [], kind, command);
            if (claims.some(claim => revisions?.[claim.requirementId] === undefined)) throw new Error("A worker cannot collect proof for unassigned acceptance.");
            const browserTestIds = kind === "browser" ? [...new Set(claims.flatMap(claim => {
              const plan = current.contract!.behaviors!.find(item => item.requirementId === claim.requirementId)!;
              return plan.assertions.filter(item => claim.assertions.includes(item.id)).map(item => item.testId!);
            }))] : undefined;
            specification = { kind, claims, environment: JSON.stringify({
              platform: process.platform, arch: process.arch, hostRuntime: process.versions,
              variables: Object.fromEntries(["CI", "NODE_ENV", "TZ", "LANG", "LC_ALL", "BUN_ENV"].map(key => [key, process.env[key] ?? null])),
            }), ...(params.compareWith ? { compareWith: params.compareWith } : {}), ...(reportPath ? { reportPath } : {}), ...(browserTestIds ? { browserTestIds } : {}) };
          }
          const candidate = current.contract?.candidates?.at(-1);
          if (params.claims?.length && current.contract?.candidateRequired && candidate && !candidateCurrent(current, candidate)) throw new Error("The assembled candidate changed. Seal it again before collecting integrated proof.");
          armed = { taskId: current.id, command, cwd, paths, kind: params.checkKind ?? "command", revisions, specification, testEnvironmentIds: activeEnvironmentIds(current, sessionId(ctx)), ...(candidate && candidateCurrent(current, candidate) ? { candidateId: candidate.id } : {}) };
          return reply({ instruction: "Execute this exact native bash command/cwd. {{report}} has been expanded to a unique private path; let the native test runner write it. No self-authored success JSON. Existing approvals and publication hooks remain in control. No concurrent edits. Background completion is harvested, never inferred from start notices.", command: armed.command, cwd: armed.cwd, ...(reportPath ? { reportPath } : {}) });
        }
        if (params.op === "cancel_check") {
          if (!params.reason?.trim()) throw new Error("Cancellation needs a reason; it is not successful evidence.");
          const errors = await cleanupEnvironments(current.id, activeEnvironmentIds(current, sessionId(ctx)));
          armed = undefined;
          flights.clear();
          database().mutate(current.id, undefined, draft => draft.deadEnds.push(`Check cancelled: ${params.reason}`));
          return reply(`Check cancelled without a pass receipt.${errors.length ? ` Owned environment cleanup INCOMPLETE: ${errors.join("; ")}` : ""}`);
        }
        if (params.op === "execute") {
          if (!params.command || current.status !== "active") throw new Error("execute requires an active task and a command.");
          const cwd = physical(resolve(current.root, params.cwd ?? "."));
          if (!inside(current.root, cwd)) throw new Error("Sandbox cwd must be within the task root.");
          const writable = (params.writable ?? []).map(path => resolve(current.root, path));
          const allowed = [...new Set(current.requirements.flatMap(item => item.paths))].map(path => physical(resolve(current.root, path))).filter(existsSync);
          if (allowed.some(path => !inside(current.root, path))) throw new Error("Execution scope escapes the task root.");
          if (ctx.agent.kind === "sub") {
            const problem = workerAccessProblem(current, ctx.agent.id, sessionId(ctx), writable.map(physical));
            if (problem) throw new Error(problem);
          } else requireTask(ctx, true);
          if (writable.length) mutationPreconditions(current);
          const result = await runScopedExecution({ command: params.command, cwd, writable, timeoutMs: params.timeoutMs }, allowed, [stateDir, join(current.root, ".git"), join(current.root, ".omp"), resolve(import.meta.dir), join(dirname(import.meta.dir), "tooling")], signal);
          return { ...reply(result), ...(result.exitCode === 0 && !result.timedOut ? {} : { isError: true }) };
        }
        if (params.op === "coverage_review") {
          requireTask(ctx, true);
          if (!current.contract || current.status !== "active") throw new Error("Coverage review requires an active versioned task.");
          const phase = params.phase ?? "intake";
          const candidate = current.contract.candidates?.at(-1);
          if (phase === "completion" && (!candidate || !candidateCurrent(current, candidate))) throw new Error("Seal current sources before a completion coverage review.");
          const sources = originalSources(current);
          if (!sources.length || sources.some(s => s.kind !== "user_message")) throw new Error("Coverage needs original user messages, not reconstructed intent.");
          const binding = coverageBinding(current, sources, phase);
          const attempts = current.coverageReviews?.filter(r => r.binding === binding && r.phase === phase) ?? [];
          if (attempts.some(r => !r.finishedAt) || attempts.length >= 3) throw new Error("Coverage review of these inputs is pending or its retries are exhausted.");
          const id = randomUUID(), packetPath = join(stateDir, "reviews", `${id}.json`);
          mkdirSync(dirname(packetPath), { recursive: true, mode: 0o700 });
          const packet = { id, binding, phase, sources, requirements: current.requirements, nonGoals: current.nonGoals, findings: current.findings, ...(phase === "completion" ? { candidate, behaviors: current.contract.behaviors, comparisons: current.contract.comparisons, observations: current.contract.behaviorEvidence, receipts: current.receipts } : {}) };
          writeFileSync(packetPath, JSON.stringify(packet), { encoding: "utf8", mode: 0o600, flag: "wx" });
          database().mutate(current.id, current.revision, draft => { (draft.coverageReviews ??= []).push({ id, binding, phase, packetPath, requestedAt: new Date().toISOString() }); });
          return reply({ id, phase, packetPath, context: "Independent review of the supplied packet only; no implementation narrative.", task: { agent: "harness-reviewer", name: `Coverage${id.slice(0, 8)}`, solutionSpace: "Identify omissions in raw request coverage and regression intake", task: `HARNESS_COVERAGE:${id}\nRead only ${packetPath} and follow the coverage response contract.` } });
        }
        requireTask(ctx, true);
        if (params.op === "browser") {
          if (current.status !== "active" || !params.claims?.length || armed || flights.size) throw new Error("Browser acceptance requires an active owner task, planned claims and no in-flight checks.");
          const scenario = validateBrowserScenario(record(rawParams).scenario);
          const claims = compileBehaviorClaims(current, params.claims, "browser", "");
          const issues = assessVerificationReadiness(current, claims.map(claim => claim.requirementId));
          if (issues.length) throw new Error(issues.map(issue => `${issue.operation}: ${issue.problem}`).join("\n"));
          const candidate = current.contract!.candidates?.at(-1);
          if (!candidate || !candidateCurrent(current, candidate)) throw new Error("Seal the candidate before executing browser acceptance.");
          for (const claim of claims) {
            const plan = current.contract!.behaviors!.find(p => p.requirementId === claim.requirementId)!;
            if (plan.url !== scenario.url || claim.assertions.some(id => !scenario.steps.some(s => s.id && JSON.stringify(["harness-browser", s.id]) === plan.assertions.find(a => a.id === id)?.testId))) throw new Error("Scenario URL or native assertion IDs differ from the behavior plan.");
          }
          const id = randomUUID(), startedAt = new Date().toISOString();
          const testEnvironmentIds = activeEnvironmentIds(current, sessionId(ctx));
          const result = await runBrowserScenario(scenario, join(stateDir, "browser", id), { signal }).catch(async (error: unknown) => {
            await cleanupEnvironments(current.id, testEnvironmentIds); throw error;
          });
          const latest = database().get(current.id);
          const after = snapshot(current.root, candidate.snapshot.paths);
          const unchanged = latest?.revision === current.revision && latest.status === "active" && snapshotEqual(candidate.snapshot, after);
          const output = JSON.stringify({ scenario, observations: result.observations, screenshots: result.screenshots });
          const receipt: Receipt = { id, toolCallId: callId, sessionId: sessionId(ctx), command: `harness browser ${scenario.url}`, cwd: current.root, kind: "test", outcome: unchanged ? result.passed ? "passed" : "failed" : "changed_during_run", exitCode: result.passed ? 0 : 1, summary: `Browser: ${result.report.cases.filter(c => c.outcome === "passed").length}/${result.report.cases.length} assertions passed across all viewports`, startedAt, finishedAt: new Date().toISOString(), before: candidate.snapshot, after, outputPath: saveOutput(id, output) };
          if (testEnvironmentIds.length) receipt.testEnvironmentIds = testEnvironmentIds;
          await cleanupCompletedResources(current.id, receipt);
          appendReceipt(current.id, { receipt, output, report: result.report, screenshots: result.screenshots }, contractRevisions(current.contract!), { kind: "browser", claims, browserRunner: true }, candidate.id);
          return { ...reply({ receiptId: id, outcome: receipt.outcome, observations: result.observations, screenshots: result.screenshots, source: after.digest }), ...(receipt.outcome === "passed" ? {} : { isError: true }) };
        }
        if (params.op === "repair_plan") {
          if (!params.repairPlan) throw new Error("repair_plan requires symptom, cause/evidence, proposed change, preserved state and planned acceptance assertions.");
          const problems = repairPlanProblems(current, params.repairPlan);
          if (problems.length) throw new Error(problems.join("\n"));
          const updated = database().mutate(current.id, current.revision, draft => { draft.repairPlan = params.repairPlan; });
          return reply({ repairPlan: updated.repairPlan, note: "A causal hypothesis is not proof or authorization to change saved content." });
        }
        if (params.op === "delivery") {
          if (!params.deployment) return reply(deliveryStatus(current));
          const deployment = params.deployment;
          if (!deployment.target.trim() || !deployment.revision.trim()) throw new Error("deployment needs a target and deployed revision.");
          const receipt = deployment.receiptId ? current.receipts.find(r => r.id === deployment.receiptId) : undefined;
          if (deployment.receiptId && (!receipt || receipt.outcome !== "passed" || !receiptFresh(receipt))) throw new Error("Deployment execution needs a current passed native receipt.");
          const updated = database().mutate(current.id, current.revision, draft => {
            (draft.deployments ??= []).push({ ...deployment, state: receipt ? "execution_recorded" : "reported", at: new Date().toISOString() });
          });
          return reply({ ...deliveryStatus(updated), note: "Deployment is separately reported; a command receipt is not proof of production health or formal acceptance." });
        }
        if (params.op === "migrate") {
          if (current.contract) return reply(renderCapsule(current));
          const source = database().putSource(requestSource(current.ownerSessionId, `legacy-task:${current.id}`, current.intent, "legacy_intent"));
          const amendment = captureSource(ctx);
          const updated = database().mutate(current.id, current.revision, draft => {
            draft.contract = createContract(draft.requirements, [sourceReference(source)]);
            if (amendment && amendment.id !== source.id) draft.contract.sources.push(sourceReference(amendment));
            draft.contract.baselineNotApplicableReason = "Explicit migration of a legacy task: no pre-implementation native baseline was recorded; original causality is unavailable.";
            for (const item of draft.requirements) {
              item.state = "pending"; item.evidence = [];
              for (const link of item.links) { link.state = "pending"; link.evidence = []; }
            }
          });
          return reply(renderCapsule(updated));
        }
        if (params.op === "seal") {
          if (armed || flights.size) throw new Error("Wait for or cancel armed/in-flight checks before sealing.");
          budgetPhase(current, ctx, "integration");
          const updated = database().mutate(current.id, current.revision, draft => { sealCandidate(draft); });
          return reply({ candidate: updated.contract!.candidates!.at(-1), instruction: "Run integrated native checks against this assembled candidate. Later input edits revoke its proof and review." });
        }
        if (params.op === "review") {
          const candidate = current.contract?.candidates?.at(-1);
          if (!candidate || !candidateCurrent(current, candidate)) throw new Error("Seal the current assembled candidate before requesting independent acceptance.");
          if (candidateProblems(current).some(problem => problem.includes("no integration-owner native evidence"))) throw new Error("Collect and associate owner-run integrated candidate checks before review.");
          const attempts = current.contract!.reviews?.filter(item => item.candidateId === candidate.id) ?? [];
          if (attempts.some(item => !item.finishedAt)) throw new Error("A review of this candidate is already pending.");
          if (attempts.length >= 3) throw new Error("Three reviews exhausted for this unchanged candidate. Repair the findings or pause; do not retry unchanged work until a model accepts.");
          budgetPhase(current, ctx, "review");
          const reviewId = randomUUID(), packetPath = join(stateDir, "reviews", `${reviewId}.json`);
          mkdirSync(dirname(packetPath), { recursive: true, mode: 0o700 });
          const allowed = [...candidate.snapshot.paths, ...current.receipts.filter(item => current.contract!.receiptCandidates?.[item.id] === candidate.id).map(item => item.outputPath)];
          const packet = { reviewId, taskId: current.id, root: current.root, candidate,
            sources: current.contract!.sources.map(item => database().getSource(item.id)),
            requirements: current.requirements, impacts: current.contract!.impacts, behaviors: current.contract!.behaviors,
            baselines: current.contract!.baselines, comparisons: current.contract!.comparisons,
            maintainabilityCriteria: current.contract!.maintainabilityRequired ? maintainabilityCriteria : [],
            receipts: current.receipts.filter(item => current.contract!.receiptCandidates?.[item.id] === candidate.id),
            allowedPaths: allowed, instruction: "Fresh acceptance review only. Inspect the candidate and native evidence. Return exactly the profile JSON result; no mutation, commands, memory or implementation narrative." };
          writeFileSync(packetPath, JSON.stringify(packet), { encoding: "utf8", mode: 0o600, flag: "wx" });
          database().mutate(current.id, current.revision, draft => { (draft.contract!.reviews ??= []).push({ id: reviewId, candidateId: candidate.id, requestedAt: new Date().toISOString(), packetPath }); });
          return reply({ reviewId, packetPath, context: "Independently review only the sealed candidate, original requirements and runtime evidence in the supplied packet. No implementation narrative or automatic task memory.", task: { agent: "harness-reviewer", name: `Review${reviewId.slice(0, 8)}`,
            solutionSpace: "Acceptance verdict for one sealed candidate; identify concrete gaps without changing it",
            task: `HARNESS_REVIEW:${reviewId}\nRead ${packetPath}. Inspect only its explicitly allowed sources/evidence. Follow harness-reviewer output contract. Do not read automatic task memory or any implementation narrative.` } });
        }
        if (params.op === "baseline") {
          const contract = current.contract;
          if (!contract || params.contractRevision !== contract.revision) throw new Error("baseline requires the current contractRevision.");
          if (contract.implementationStartedAt || contract.baselineNotApplicableReason) throw new Error("Baseline assessment is already frozen; a repair cannot start a replacement baseline.");
          if (!contract.initialSnapshot || !snapshotEqual(contract.initialSnapshot, snapshot(current.root, contract.initialSnapshot.paths))) throw new Error("Task inputs already changed or their original snapshot is unavailable; never normalize that implementation as a pre-change baseline.");
          if (params.reason) {
            if (contract.baselines?.length || params.receiptId || !params.reason.trim()) throw new Error("A captured baseline cannot be waived; use a concrete reason only when no pre-existing relevant test surface applies.");
            if (params.baselineId !== undefined || params.testPaths?.length || params.contractPaths?.length) throw new Error("reason declares that no pre-existing test surface applies; it cannot accompany baselineId, testPaths or contractPaths. To capture a baseline, run a native JUnit check, then provide its receiptId and testPaths without reason. No assessment was recorded.");
            const updated = database().mutate(current.id, current.revision, draft => { draft.contract!.baselineNotApplicableReason = params.reason!.trim(); });
            return reply({ baselineNotApplicableReason: updated.contract!.baselineNotApplicableReason });
          }
          const receipt = current.receipts.find(item => item.id === params.receiptId);
          const spec = receipt && contract.checkSpecifications?.[receipt.id];
          const report = receipt && database().getTestReport(current.id, receipt.id);
          if (!receipt || !spec?.reportPath || !spec.environment || !report?.cases.length || report.errors || !["passed", "failed"].includes(receipt.outcome) || !snapshotEqual(receipt.after, snapshot(current.root, receipt.after.paths)) || !snapshotEqual(receipt.before, receipt.after)) throw new Error("Capture an unchanged, completed native JUnit baseline; an empty/skipped-only/collection-error or stale observation is not a baseline.");
          if (report.cases.every(item => item.outcome === "skipped")) throw new Error("All-skipped output is not an exercised baseline.");
          if (!params.testPaths?.length) throw new Error("baseline requires the relevant existing test source/config paths.");
          const testPaths = [...new Set(params.testPaths)].sort(), contractPaths = [...new Set(params.contractPaths ?? [])].sort();
          for (const path of [...testPaths, ...contractPaths]) if (!contract.initialSnapshot.paths.some(watched => inside(resolve(current.root, watched), resolve(current.root, path)))) throw new Error(`Declare baseline input ${path} in task acceptance paths at start; its pre-change snapshot cannot be invented later.`);
          for (const path of [...testPaths, ...contractPaths]) if (!receipt.before.paths.some(watched => inside(resolve(current.root, watched), resolve(current.root, path)))) throw new Error(`Baseline input ${path} was not watched by its native receipt.`);
          const id = params.baselineId ?? randomUUID();
          if (contract.baselines?.some(item => item.id === id)) throw new Error("Baseline IDs are immutable; a repair cannot replace the original roster.");
          const existingSelections = contract.baselines ?? [];
          if (existingSelections.some(item => item.command === regressionCommand(receipt, spec.reportPath!) && item.cwd === receipt.cwd)) throw new Error("This runner selection already has its original baseline; use compareWith instead of recording a later roster.");
          const updated = database().mutate(current.id, current.revision, draft => {
            (draft.contract!.baselines ??= []).push({ id, taskId: current.id, receiptId: receipt.id, command: regressionCommand(receipt, spec.reportPath!), cwd: receipt.cwd,
              environment: spec.environment!, paths: receipt.before.paths, testPaths, contractPaths, capturedAt: new Date().toISOString(),
              before: receipt.before, testSnapshot: snapshot(current.root, testPaths), ...(contractPaths.length ? { contractSnapshot: snapshot(current.root, contractPaths) } : {}) });
          });
          return reply({ baseline: updated.contract!.baselines!.find(item => item.id === id), report: contract.testReports?.[receipt.id] });
        }
        if (params.op === "amend" || params.op === "assign" || params.op === "retire") {
          const grounded = captureAmendmentSource(current, ctx);
          if (!grounded.contract) throw new Error("Use migrate to enable a versioned contract on a legacy task.");
          if (params.contractRevision !== grounded.contract.revision) throw new Error(`Current contractRevision is ${grounded.contract.revision}; read the contract before changing it.`);
          const updated = database().mutate(grounded.id, grounded.revision, draft => {
            if (params.op === "assign") assignWorkers(draft, params.assignments ?? []);
            else if (params.op === "retire") {
              const worker = draft.contract!.workers.find(item => item.id === params.workerId);
              if (!worker || !params.reason?.trim()) throw new Error("Retire needs an assigned workerId and a concrete reason.");
              worker.retiredReason = params.reason;
              draft.contract!.revision++;
            } else {
              if (!params.reason?.trim()) throw new Error("Amendment needs a reason and recorded request source IDs.");
              const updates: Requirement[] = (params.requirements ?? []).map(item => {
                const existing = draft.requirements.find(requirement => requirement.id === item.id);
                return { ...item, owner: item.owner ?? existing?.owner ?? ctx.agent.id, state: "pending", verification: item.verification ?? existing?.verification ?? "command",
                  evidence: [], links: item.links?.map(link => ({ ...link, state: "pending", evidence: [] })) ??
                    existing?.links.map(link => ({ ...link, state: "pending", evidence: [] })) ??
                    [{ id: `${item.id}-behavior`, description: item.text, paths: item.paths, state: "pending", evidence: [] }] };
              });
              for (const item of updates) snapshot(draft.root, item.paths);
              const sourceIds = params.sourceIds ?? [draft.contract!.sources.at(-1)!.id];
              amendRequirements(draft, updates, sourceIds, params.reason);
            }
          });
          return reply(renderCapsule(updated));
        }
        if (params.op === "behavior") {
          if (!current.contract || params.contractRevision !== current.contract.revision || !params.behavior) throw new Error("behavior needs the current contractRevision and a current requirement plan.");
          const behavior = { ...params.behavior, assertions: params.behavior.assertions.map(({ testId, ...assertion }) => ({ ...assertion, ...(testId !== undefined ? { testId: normalizeTestIdentifier(testId) } : {}) })) };
          const updated = database().mutate(current.id, current.revision, draft => setBehaviorPlan(draft, behavior));
          return reply({ behavior: updated.contract!.behaviors!.find(item => item.requirementId === params.behavior!.requirementId) });
        }
        if (params.op === "impact") {
          if (!current.contract) throw new Error("impact needs a versioned task contract; migrate the legacy task first.");
          if (params.contractRevision !== current.contract.revision) {
            throw new Error(`impact needs contractRevision ${current.contract.revision}; received ${params.contractRevision ?? "missing"}.`);
          }
          if (!params.impact) {
            throw new Error("Missing nested impact object. Keep contractRevision at the top level; put requirementId, revision, scope, reason, stages, contracts and lifecycle inside impact. Local scope still requires a reason and may use empty arrays.");
          }
          const updated = database().mutate(current.id, current.revision, draft => setImpact(draft, params.impact!));
          return reply({ impact: updated.contract!.impacts!.find(item => item.requirementId === params.impact!.requirementId) });
        }
        if (params.op === "update") {
          if (!params.requirementId || !params.state) throw new Error("update needs requirementId and state.");
          const updated = database().mutate(current.id, current.revision, draft => {
            const item = draft.requirements.find(entry => entry.id === params.requirementId);
            if (!item) throw new Error("Unknown acceptance ID; requirements cannot silently disappear.");
            item.state = params.state!;
            if (params.evidence) item.evidence = params.evidence;
            if (params.paths) { snapshot(current.root, params.paths); item.paths = [...new Set([...item.paths, ...params.paths])]; }
            if (params.links) {
              for (const old of item.links) if (!params.links.some(link => link.id === old.id)) throw new Error(`Cannot drop integration obligation ${old.id}; mark not_applicable with a reason.`);
              item.links = params.links.map(link => ({ ...link, state: link.state ?? "pending", evidence: link.evidence ?? [] }));
            }
          });
          return reply(renderCapsule(updated));
        }
        if (params.op === "note") {
          const updated = database().mutate(current.id, current.revision, draft => {
            if (params.nextAction) draft.nextAction = params.nextAction;
            if (params.deadEnd) draft.deadEnds.push(params.deadEnd);
            if (params.decision) {
              if (params.decision.id === "harness-project-policy") throw new Error("The captured policy cannot be overwritten by a task note.");
              if (draft.decisions.some(item => item.id === params.decision!.id)) throw new Error("Decision IDs are immutable; record a superseding decision with a new ID.");
              draft.decisions.push(params.decision);
            }
          });
          return reply(renderCapsule(updated));
        }
        if (params.op === "triage") {
          const finding = current.findings.find(item => item.id === params.findingId);
          if (!finding || !params.owner?.trim() || !params.disposition || !params.reason?.trim()) throw new Error("Triage needs findingId, owner, disposition and a reason.");
          if (finding.kind === "reported" && params.disposition === "not_a_bug") throw new Error("A user report cannot be dismissed by model-authored approval prose. Preserve it as reported; only an explicit operator decision can establish that it is not a bug.");
          if (params.repairNow && (params.disposition !== "separate_task" || current.repairAuthorized || finding.kind === "suspected" || finding.severity === "critical" || finding.severity === "high")) throw new Error("Automatic maintenance is a bounded pass for evidence-backed low-risk defects. Escalate high-risk/uncertain work; newly discovered defects during a repair stay owned in the queue rather than recursively expanding the pass.");
          let followUpTask = params.followUpTask;
          if (params.disposition === "separate_task" && !followUpTask) {
            if (!params.paths?.length) throw new Error("A repair task needs relevant paths; a backlog title alone is not a repair plan.");
            snapshot(current.root, params.paths);
            const now = new Date().toISOString();
            const repairIntent = `Repair ${finding.id}: ${finding.title}`;
            const repairRequirements: Requirement[] = [{ id: "FIX-1", text: finding.title, owner: params.owner, state: "pending", verification: "test", paths: params.paths, links: [{ id: "regression", description: "Observed defect no longer occurs and the relevant consumer remains correct.", paths: params.paths, state: "pending", evidence: [] }], evidence: [] }];
            const originals = current.contract?.sources ?? [sourceReference(captureSource(ctx, repairIntent)!)];
            const follow = database().create({
              version: 1, id: randomUUID(), revision: 0, root: current.root, ownerSessionId: sessionId(ctx), parentTaskId: current.id, status: "queued", intent: repairIntent, nonGoals: ["Do not expand the originating feature task or weaken its acceptance checks."],
              repairAuthorized: params.repairNow === true,
              requirements: repairRequirements, contract: { ...createContract(repairRequirements, originals), initialSnapshot: snapshot(current.root, [...new Set(repairRequirements.flatMap(item => item.paths))]) },
              principles: current.principles, decisions: [current.decisions.find(item => item.id === "harness-project-policy")!], findings: [], receipts: [], deadEnds: [], nextAction: `Investigate recorded evidence: ${finding.evidence.join(", ")}. Fix as a separate authorized task; retain regression evidence.`, createdAt: now, updatedAt: now,
            });
            followUpTask = follow.id;
          }
          if (params.disposition === "separate_task") {
            const follow = database().get(followUpTask ?? "");
            if (!follow || follow.id === current.id || follow.root !== current.root) throw new Error("Follow-up must be a real, distinct task in the same repository.");
            if (params.repairNow) {
              if (follow.ownerSessionId !== sessionId(ctx) || follow.status !== "queued") throw new Error("Only this owner's queued repair can be authorized for this maintenance pass.");
              if (!follow.repairAuthorized) database().mutate(follow.id, follow.revision, draft => { draft.repairAuthorized = true; });
            }
          }
          if (params.resolved && params.disposition === "separate_task") {
            const follow = database().get(followUpTask ?? "");
            if (follow && (follow.status !== "complete" || (await problems(follow)).length)) throw new Error("Follow-up repair proof is stale or incomplete; collect current evidence before resolution.");
            if (follow?.status !== "complete") throw new Error("Cannot resolve a finding with queued/incomplete follow-up work. Finish its repair task first.");
          }
          if (params.resolved && params.disposition === "fix_now") {
            const proof = params.evidence ?? [];
            const verified = proof.some(id => current.receipts.some(r => r.id === id && r.outcome === "passed" && receiptFresh(r)) && current.contract?.behaviorEvidence?.some(e => {
              const plan = current.contract?.behaviors?.find(p => p.requirementId === e.requirementId);
              return e.receiptId === id && !e.incompleteReason && e.assertions.length > 0 && plan && plan.revision === e.revision && behaviorDigest(plan) === e.planDigest;
            }));
            if (!verified) {
              const details: string[] = [];
              for (const id of proof.slice(0, 8)) {
                const receipt = current.receipts.find(item => item.id === id);
                if (!receipt) { details.push(`${id}: receipt not found`); continue; }
                if (receipt.outcome !== "passed") { details.push(`${id}: native execution is ${receipt.outcome} (${receipt.summary.slice(0, 512)})`); continue; }
                if (!receiptFresh(receipt)) { details.push(`${id}: source inputs changed; collect current proof`); continue; }
                const observations = current.contract?.behaviorEvidence?.filter(item => item.receiptId === id) ?? [];
                if (!observations.length) details.push(`${id}: no collected behavioral claims; use check claims for the planned assertions`);
                for (const observation of observations.slice(0, 8)) {
                  const plan = current.contract?.behaviors?.find(item => item.requirementId === observation.requirementId);
                  const reason = !plan ? "behavior plan is missing"
                    : plan.revision !== observation.revision || behaviorDigest(plan) !== observation.planDigest ? "behavior plan changed after verification"
                    : observation.incompleteReason ?? "no proven behavioral assertions";
                  details.push(`${id} / ${observation.requirementId}: ${reason.slice(0, 4096)}`);
                }
              }
              throw new Error(`Resolving fix_now requires current native behavioral evidence. ${details.length ? details.join("; ") : "Cite completed native receipt IDs in evidence."} Use report with receiptId to inspect actual test identities; do not amend acceptance or rerun blindly.`);
            }
          }
          database().mutate(current.id, current.revision, draft => {
            const item = draft.findings.find(entry => entry.id === finding.id)!;
            Object.assign(item, { owner: params.owner, disposition: params.disposition, reason: params.reason, followUpTask, state: params.resolved ? "resolved" : "open" });
            if (params.relation) item.relation = params.relation;
            if (params.evidence) item.evidence = [...new Set([...item.evidence, ...params.evidence])];
          });
          return reply({ findingId: finding.id, disposition: params.disposition, followUpTask, state: params.resolved ? "resolved" : "open", note: params.resolved ? "Finding resolved with the recorded disposition and evidence." : followUpTask ? "Repair queued, not fixed; claim and complete the follow-up task." : "Finding remains open under its assigned owner." });
        }
        if (params.op === "pause" || params.op === "resume") {
          if (params.op === "pause" && !params.reason?.trim()) throw new Error("Pause requires a concrete blocker/progress reason; it does not complete the task.");
          const cleanupErrors = params.op === "pause" ? await cleanupEnvironments(current.id, activeEnvironmentIds(current)) : [];
          const ready = database().get(current.id)!;
          const updated = database().mutate(ready.id, ready.revision, draft => {
            draft.status = params.op === "pause" ? "paused" : "active";
            draft.pauseReason = params.op === "pause" ? `${params.reason}${cleanupErrors.length ? `; owned environment cleanup INCOMPLETE: ${cleanupErrors.join("; ")}` : ""}` : undefined;
            if (params.nextAction) draft.nextAction = params.nextAction;
          });
          // Status/reason/nextAction are lifecycle metadata, not a new authorized invocation.
          carryMutationApprovals(ready, updated, ctx);
          settlementRequired = params.op === "resume";
          return reply(params.op === "pause" ? `Task ${current.id} paused, NOT complete. Requirements and findings remain durable.` : `Task ${current.id} resumed.`);
        }
        if (params.op === "finish") {
          settlementRequired = true;
          if (armed || flights.size || pendingVerification(current, ctx)) throw new Error("A check is armed or in flight; no completion before its actual terminal native result.");
          await cleanupEnvironments(current.id, activeEnvironmentIds(current));
          const ready = database().get(current.id)!;
          const failures = await problems(ready);
          if (failures.length) return { ...reply({ complete: false, problems: failures }), isError: true };
          const updated = database().mutate(ready.id, ready.revision, draft => { draft.status = "complete"; draft.nextAction = "Complete; unresolved separately owned repairs remain in the queue."; });
          if (updated.parentTaskId) {
            const parent = database().get(updated.parentTaskId);
            if (parent?.findings.some(item => item.followUpTask === updated.id)) database().mutate(parent.id, undefined, draft => {
              for (const finding of draft.findings) if (finding.disposition === "separate_task" && finding.followUpTask === updated.id) {
                finding.state = "resolved";
                finding.reason = `${finding.reason} Repair verified by task ${updated.id}.`;
                finding.evidence = [...new Set([...finding.evidence, `task:${updated.id}`])];
              }
            });
          }
          const repairs = database().list(current.root).filter(item => item.ownerSessionId === sessionId(ctx) && item.repairAuthorized && ["queued", "active"].includes(item.status));
          return reply({ complete: true, taskId: updated.id, revision: updated.revision, authorizedRepairsRemaining: repairs.map(item => ({ taskId: item.id, revision: item.revision, intent: item.intent })), note: repairs.length ? "Feature proof is complete; claim and execute the authorized repair tasks before settling. Pause explicitly if a newly discovered risk needs operator input." : "No authorized repair remains pending." });
        }
        throw new Error(`Unsupported operation ${params.op}`);
      } catch (error) {
        return { ...reply(`${error instanceof Error ? error.message : String(error)}\nUse harness guide for current prerequisites and executable examples. Do not hand-fill reports or bypass a failed check.`), isError: true };
      }
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (isIsolatedReview(ctx)) {
      const active = pi.getActiveTools();
      if (active.includes("harness")) await pi.setActiveTools(active.filter(name => name !== "harness"));
      if (/^(?:_r\.)?harness-reviewer(?:\.|$)/.test(ctx.agent.name ?? "")) {
        await pi.setActiveTools(active.filter(name => ["read", "grep", "glob", "yield"].includes(name)));
        try {
          if ((await ctx.memory?.status())?.backend !== "off") throw new Error("Automatic native memory is active or its isolation is unavailable. A clean memory-off reviewer session is required; no independent acceptance can be claimed.");
          bindReview(ctx, event.prompt);
        }
        catch (error) { reviewBinding = undefined; return { message: { customType: "omp.reliability.review-blocked", content: `Review unavailable: ${String(error)}. Return incomplete; do not inspect the target.`, display: false } }; }
      }
      return;
    }
    bind(ctx);
    await harvest(ctx);
    const selected = task(ctx);
    const current = selected ? captureAmendmentSource(selected, ctx) : undefined;
    // Capturing the continuation prompt preserves provenance but doesn't edit the paused task's contract.
    if (selected?.status === "paused" && current && current.revision !== selected.revision) {
      carryMutationApprovals(selected, current, ctx, true);
    }
    if (event.reason !== "revive") settlementRequired = current?.ownerSessionId === sessionId(ctx) && (current.status === "active" || database().list(current.root).some(item => item.ownerSessionId === sessionId(ctx) && item.repairAuthorized && ["queued", "active"].includes(item.status)));
    return { systemPrompt: [...event.systemPrompt.filter(part => !part.startsWith(CONTEXT_MARKER)), focusedBlock(current, ctx)] };
  });
  pi.on("session.compacting", (_event, ctx) => {
    if (isIsolatedReview(ctx)) return;
    const current = task(ctx);
    if (current) return { context: [renderFocusedContext(current, ctx.agent.kind === "sub" ? ctx.agent.id : undefined)], preserveData: { harnessTaskId: current.id } };
  });
  pi.on("session_clear", () => { contextCache = undefined; reads.clear(); armed = undefined; flights.clear(); navigationFlights.clear(); renameFlights.clear(); renamePreviews.clear(); pendingMutations.clear(); });
  pi.on("session_compact", () => { contextCache = undefined; reads.clear(); });
  pi.on("tool_call", (event, ctx) => {
    try {
    const probe = nativeApproval.harnessProbeReply(liveSession(ctx), event);
    if (probe) return probe;
    if (isIsolatedReview(ctx)) {
      if (!/^(?:_r\.)?harness-reviewer(?:\.|$)/.test(ctx.agent.name ?? "")) return event.toolName === "harness" ? { block: true, reason: "Independent reviewers may not access automatic task memory or mutating harness tools." } : undefined;
      if (!reviewBinding || !["read", "grep", "glob", "yield"].includes(event.toolName)) return { block: true, reason: "Acceptance reviewers are restricted to explicit candidate/packet reads; no mutation, commands, devices or delegation." };
      if (event.toolName === "yield") return;
      const input = record(event.input);
      const paths = typeof input.path === "string" ? input.path.split(";") : [];
      if (!paths.length || paths.some(path => {
        const target = localPath(ctx.cwd, path);
        return !target || !reviewBinding!.allowed.some(allowed => inside(allowed, target));
      })) return { block: true, reason: "Read only exact explicitly allowed packet/source/evidence paths; automatic memory and unrelated files are excluded." };
      return;
    }
    const selected = task(ctx);
    const current = selected && (strict || selected.coverageRequired) && selected.status === "active" ? captureAmendmentSource(selected, ctx) : selected;
    const input = record(event.input);
    const restricted = strict || current?.executionRequired;
    const sessionApproval = ctx.agent.kind === "main" ? approvalSessions.get(sessionId(ctx)) : undefined;
    // Check remote data/state writes before the local-file-only mutation gate.
    const ownCheck = event.toolName === "bash" && armed && input.command === armed.command;
    const guardedInput = ownCheck && armed?.specification?.reportPath && typeof input.command === "string" ? { ...input, command: input.command.replaceAll(armed.specification.reportPath, "<allocated-runner-report>") } : input;
    const detected = evaluateMutation(event.toolName, guardedInput, [stateDir, "~/.omp/agent/reliability", ".omp/agent/reliability"]);
    if (detected.allowed && event.toolName === "bash" && needsBaseline(current) && typeof input.command === "string" && writesLabConversion(input.command)) {
      return { block: true, reason: "PDF conversion writes files. Before running it, record a pre-change harness baseline or concrete no-test-surface reason. If you already armed this converter as a check, cancel that check before recording the baseline." };
    }
    const device = event.toolName === "write" && typeof input.path === "string" ? input.path : "";
    if (restricted && event.toolName === "lsp" && input.action === "request") return { block: true, reason: "Opaque LSP requests are disabled in strict mode; use named navigation or refactor operations." };
    const unbounded = restricted && (["bash", "eval", "debug", "zen_browser"].includes(event.toolName) || /^xd:\/\/(?:eval|bash|debug|zen_browser)(?:$|[/:])/.test(device));
    const mutation = detected.allowed && unbounded ? { allowed: false, kind: "unknown_remote", reason: "Unbounded execution has no task filesystem/network boundary. Use harness execute for scoped work or request exact operator approval." } : detected;
    if (!mutation.allowed) {
      if (mutation.kind === "protected_state" || mutation.kind === "local_write") return { block: true, reason: mutation.reason };
      if (!current || current.status !== "active" || ctx.agent.kind !== "main" || current.ownerSessionId !== sessionId(ctx)) return { block: true, reason: `${mutation.reason} Only an active task owner may request operator approval.` };
      const forbidden = current.nonGoals.some(goal => /(?:data|content|catalog|database|production)/i.test(goal) && /(?:no |not |never |changing|editing|overwrit)/i.test(goal));
      if (forbidden && mutation.kind === "data_write") return { block: true, reason: `${mutation.reason} This conflicts with task non-goals. Obtain a user-approved scope amendment first; a deployment request is insufficient.` };
      const planProblems = repairPlanProblems(current);
      if (planProblems.length) return { block: true, reason: planProblems.join("\n") };
      const gaps = coverageGate(current, "intake");
      if (gaps.length && !ownCheck) return { block: true, reason: gaps.join("\n") };
      const binding = mutationBinding(current, ctx);
      const key = computeMutationDigest(event.toolName, input, binding);
      const rule = sessionApproval?.harness;
      const bindEffective = (accept: () => boolean) => nativeApproval.bindHarness(liveSession(ctx), event, effective => {
        const updated = task(ctx);
        return updated?.id === current.id && updated.revision === current.revision &&
          mutationBinding(updated, ctx) === binding && computeMutationDigest(event.toolName, record(effective), binding) === key &&
          accept();
      });
      const broad = sessionApproval?.all;
      const autoMatches = (state: SessionApproval | undefined) => state?.harness === rule &&
        (rule === undefined ? !!broad && state?.all === broad : !!rule && allowsHarness(rule, event.toolName, input));
      const matches = !unbounded && autoMatches(sessionApproval) && bindEffective(() => {
        if (!autoMatches(approvalSessions.get(sessionId(ctx)))) return false;
        pendingMutations.delete(key);
        return true;
      });
      if (!matches) {
        let approval = pendingMutations.get(key);
        if (!approval || !mutationMatches(approval, current, binding)) {
          for (const [queuedKey, queued] of pendingMutations) {
            if (!mutationMatches(queued, current, binding)) pendingMutations.delete(queuedKey);
          }
          approval = {
            token: createHash("sha256").update(key).update(randomUUID()).digest("hex"),
            revision: current.revision, binding, reason: mutation.reason,
            operation: JSON.stringify({ tool: event.toolName, input }), state: "pending",
          };
          pendingMutations.set(key, approval);
        }
        if (approval.state !== "approved") return { block: true, reason: `${mutation.reason} Operator-only: /harness approve-mutation ${approval.token}. Approval is exact and single-use; task/context changes or restart invalidate it. The agent cannot grant it through tool calls.` };
        const approved = approval;
        if (!bindEffective(() => {
          if (pendingMutations.get(key) !== approved) return false;
          pendingMutations.delete(key);
          return true;
        })) return { block: true, reason: "Exact Harness approval cannot be bound to the effective request in this runtime." };
      }
    }
    if (event.toolName === "lsp" && input.action === "references" && current?.contract && typeof input.file === "string" && typeof input.symbol === "string") {
      const file = localPath(ctx.cwd, input.file);
      if (file && inside(current.root, file)) {
        const scoped = relative(current.root, file).split(sep).join("/");
        navigationFlights.set(event.toolCallId, { taskId: current.id, file: scoped, symbol: input.symbol, before: snapshot(current.root, [scoped]) });
      }
    }
    if (event.toolName === "lsp" && ["rename", "rename_file"].includes(String(input.action)) && input.apply === false && current?.contract && typeof input.file === "string") {
      const file = localPath(ctx.cwd, input.file);
      if (file && inside(current.root, file)) {
        const key = renameKey(input, ctx, current.id);
        renamePreviews.delete(key);
        renameFlights.set(event.toolCallId, { taskId: current.id, key, source: snapshot(current.root, [relative(current.root, file)]) });
      }
    }
    if (event.toolName === "bash" && armed && input.command === armed.command) {
      if (!current || current.id !== armed.taskId || current.status !== "active") return { block: true, reason: "The armed task is no longer active; cancel and re-arm verification under the selected task." };
      if (ctx.agent.kind !== "sub" && current.ownerSessionId !== sessionId(ctx)) return { block: true, reason: "Task ownership changed after this check was armed." };
      if (ctx.agent.kind === "sub") {
        const problem = workerAccessProblem(current, ctx.agent.id, sessionId(ctx));
        if (problem) return { block: true, reason: problem };
      }
      const cwd = realpathSync(resolve(ctx.cwd, typeof input.cwd === "string" ? input.cwd : ctx.cwd));
      if (cwd !== armed.cwd) return { block: true, reason: "Armed evidence cwd mismatch; use the exact cwd returned by harness check." };
      if (input.name || input.ready) return { block: true, reason: "Service readiness is not finite verification. Use a finite check command." };
      const currentRevisions = current.contract ? contractRevisions(current.contract) : undefined;
      if (!!armed.revisions !== !!currentRevisions || armed.revisions && Object.entries(armed.revisions).some(([id, revision]) => currentRevisions?.[id] !== revision)) {
        return { block: true, reason: "Acceptance changed after arming; cancel_check and re-arm a check for the current contract." };
      }
      if (armed.candidateId) {
        const candidateId = armed.candidateId;
        const candidate = current.contract?.candidates?.find(item => item.id === candidateId);
        if (!candidate || !candidateCurrent(current, candidate)) return { block: true, reason: "The sealed candidate changed after arming; cancel and reseal before verification." };
      }
      for (const claim of armed.specification?.claims ?? []) {
        const plan = current.contract?.behaviors?.find(item => item.requirementId === claim.requirementId);
        if (!plan || behaviorDigest(plan) !== claim.planDigest) return { block: true, reason: "Behavioral acceptance changed after arming; cancel_check and re-arm for its current plan." };
      }
      flights.set(event.toolCallId, { ...armed, testEnvironmentIds: [...new Set([...(armed.testEnvironmentIds ?? []), ...activeEnvironmentIds(current, sessionId(ctx))])], before: snapshot(current.root, armed.paths), startedAt: new Date().toISOString(), sessionId: sessionId(ctx) });
      armed = undefined;
    }
    const action = typeof input.action === "string" ? input.action : "";
    const mutatingLsp = event.toolName === "lsp" && (["rename", "rename_file"].includes(action) && input.apply !== false || action === "code_actions" && input.apply === true);
    if (!["write", "edit", "apply_patch", "ast_edit"].includes(event.toolName) && !mutatingLsp) {
      // Only untracked ordinary Bash rewrites can be reclassified without re-running
      // task, navigation, file-scope or evidence admission against different arguments.
      const allowsRewrite = event.toolName === "bash" && !ownCheck && !restricted && mutation.allowed
        ? (effective: Record<string, unknown>) =>
          evaluateMutation("bash", effective, [stateDir, "~/.omp/agent/reliability", ".omp/agent/reliability"]).allowed &&
          !(needsBaseline(current) && typeof effective.command === "string" && writesLabConversion(effective.command))
        : undefined;
      return grantAdmittedTool(ctx, event, device, allowsRewrite, !mutation.allowed || ownCheck ? current : undefined,
        event.toolName === "bash" && mutation.allowed);
    }
    const names = [...(Array.isArray(input.paths) ? input.paths : []), ...(Array.isArray(input.files) ? input.files : []), input.path, ...(mutatingLsp ? [input.file, ...(action === "rename_file" ? [input.new_name] : [])] : [])].filter((value): value is string => typeof value === "string");
    if (event.toolName === "edit" && !names.length) {
      for (const match of String(input.patch ?? input.content ?? "").matchAll(/^\[([^\r\n]+)#[A-F0-9]{4}\]/gm)) names.push(match[1]);
    }
    const targets = names.map(name => localPath(ctx.cwd, name)).filter((value): value is string => !!value);
    if (!targets.length) return grantAdmittedTool(ctx, event, device);
    if (targets.some(path => inside(stateDir, path))) return { block: true, reason: "Task records and evidence are owned by the harness; use its operations rather than rewriting state files." };
    if (!current || current.status !== "active") return { block: true, reason: "Before local edits, start/resume a harness task with approved acceptance criteria and relevant paths. Read-only investigation is unrestricted." };
    if (ctx.agent.kind !== "sub" && current.ownerSessionId !== sessionId(ctx)) return { block: true, reason: "Task ownership changed; the current owner or an explicitly assigned worker must make this edit." };
    if (targets.some(path => !inside(current.root, path))) return { block: true, reason: `Edit target is outside task root ${current.root}; correct the task scope rather than modifying another repository implicitly.` };
    if (restricted && mutatingLsp && action === "code_actions") return { block: true, reason: "Opaque code actions cannot be scoped. Use native rename preview or harness execute." };
    budgetPhase(current, ctx, "implementation");
    let affected = targets;
    if (mutatingLsp && current.contract && ["rename", "rename_file"].includes(action)) {
      const key = renameKey(input, ctx, current.id);
      const preview = renamePreviews.get(key);
      if (!preview || !snapshotEqual(preview, snapshot(current.root, preview.paths))) return { block: true, reason: "Preview this exact native refactor with apply:false first. Its complete affected paths must remain unchanged before application." };
      affected = preview.paths.map(item => physical(resolve(current.root, item)));
      if (affected.some(item => !inside(current.root, item))) return { block: true, reason: "Refactor preview includes physically out-of-root targets." };
      renamePreviews.delete(key);
    }
    if (ctx.agent.kind === "sub") {
      if (mutatingLsp && action === "code_actions" && current.contract) return { block: true, reason: "Native code actions can issue opaque workspace commands. The integration owner must inspect/apply them; their affected paths cannot be inferred from the input file." };
      const problem = workerAccessProblem(current, ctx.agent.id, sessionId(ctx), affected);
      if (problem) return { block: true, reason: problem };
    }
    if (restricted && affected.some(path => !current.requirements.some(r => r.paths.some(p => inside(physical(resolve(current.root, p)), path))))) return { block: true, reason: "Native edit target is outside declared task acceptance paths." };
    mutationPreconditions(current);
    grantAdmittedTool(ctx, event, device, undefined, current);
    } catch (error) {
      return { block: true, reason: `Harness could not validate this action: ${error instanceof Error ? error.message : String(error)}. No action was approved; repair the state or scope first.` };
    }
  });
  pi.on("tool_result", async (event, ctx) => {
    if (isIsolatedReview(ctx)) return;
    const current = task(ctx);
    if (event.toolName === "read" && !event.isError && current && typeof event.input.path === "string") {
      const path = localPath(ctx.cwd, event.input.path);
      if (path && inside(current.root, path) && current.principles.some(item => localPath(current.root, item.path) === path)) reads.set(path, snapshot(current.root, [relative(current.root, path)]).digest);
    }
    const rename = renameFlights.get(event.toolCallId);
    if (rename) {
      renameFlights.delete(event.toolCallId);
      const selected = database().get(rename.taskId);
      if (selected?.contract) {
        const input = record(event.input);
        const initial = [input.file, ...(input.action === "rename_file" ? [input.new_name] : [])].filter((item): item is string => typeof item === "string");
        const parsed = parseRenamePaths(textOf(event), ctx.cwd, selected.root, initial, input.action === "rename_file");
        if (!event.isError && record(event.details).success === true && !parsed.reason && snapshotEqual(rename.source, snapshot(selected.root, rename.source.paths))) {
          renamePreviews.set(rename.key, snapshot(selected.root, parsed.paths));
        }
      }
    }
    const navigation = navigationFlights.get(event.toolCallId);
    if (navigation) {
      navigationFlights.delete(event.toolCallId);
      const selected = database().get(navigation.taskId);
      if (selected?.contract) {
        const output = textOf(event);
        const parsed = parseReferencePaths(output, ctx.cwd, selected.root);
        let reason = parsed.reason;
        if (event.isError || record(event.details).success !== true) reason = "Native LSP failed or did not establish a successful result.";
        if (!snapshotEqual(navigation.before, snapshot(selected.root, navigation.before.paths))) reason = "The queried declaration changed while native navigation ran.";
        const observed: NavigationObservation = {
          id: randomUUID(), toolCallId: event.toolCallId, sessionId: sessionId(ctx), file: navigation.file, symbol: navigation.symbol,
          action: "references", status: reason ? "incomplete" : "complete", paths: reason ? [] : parsed.paths,
          snapshot: navigation.before, outputPath: saveOutput(randomUUID(), output), ...(reason ? { reason } : {}),
        };
        database().mutate(selected.id, selected.revision, draft => { (draft.contract!.navigation ??= []).push(observed); });
        return { additionalContext: `Harness navigation ${observed.id}: ${observed.status}${reason ? `; ${reason}` : `; ${observed.paths.length} observed file(s)`}. Native locations are not a proof that dynamic/runtime consumers do not exist.` };
      }
    }
    if (event.toolName !== "bash") return;
    const flight = flights.get(event.toolCallId);
    if (!flight) return;
    flights.delete(event.toolCallId);
    const details = record(event.details);
    const asyncDetails = record(details.async);
    const id = randomUUID();
    const provisional: Receipt = {
      id, toolCallId: event.toolCallId, sessionId: flight.sessionId, command: flight.command, cwd: flight.cwd, kind: flight.kind,
      outcome: "incomplete", exitCode: null, summary: "Awaiting a finite native result", startedAt: flight.startedAt,
      finishedAt: new Date().toISOString(), before: flight.before, after: flight.before, outputPath: "",
      ...(typeof asyncDetails.jobId === "string" ? { jobId: asyncDetails.jobId } : {}),
      ...(flight.testEnvironmentIds?.length ? { testEnvironmentIds: flight.testEnvironmentIds } : {}),
    };
    const specification = flight.specification ? { ...flight.specification, browserRunner: nativeBrowserRunner(event.details), testRunner: nativeTestRunner(event.details) } : undefined;
    const completed = await finishReceipt(provisional, event, ctx, specification);
    await cleanupCompletedResources(flight.taskId, completed.receipt);
    appendReceipt(flight.taskId, completed, flight.revisions, specification, flight.candidateId);
    return { additionalContext: `Harness receipt ${id}: ${completed.receipt.outcome}. ${completed.receipt.summary}. Execution facts and typed behavioral observations are distinct; associate only current relevant proof with acceptance/integration links.` };
  });
  pi.on("agent_end", async (event, ctx) => {
    if (!isIsolatedReview(ctx) && ctx.agent.kind === "sub" && !event.willContinue && !event.awaitingAsyncWork) await cleanupSessionResources(ctx);
    if (!reviewBinding || event.willContinue || event.awaitingAsyncWork || !isIsolatedReview(ctx)) return;
    const current = database().get(reviewBinding.taskId);
    if (reviewBinding.coverage) {
      const review = current?.coverageReviews?.find(item => item.id === reviewBinding!.reviewId);
      if (!current || !review || review.finishedAt || review.reviewerSessionId !== sessionId(ctx) || review.reviewerId !== ctx.agent.id) return;
      const assistant = [...event.messages].reverse().find(message => message.role === "assistant");
      let assessment: CoverageReview["assessment"];
      try {
        const sources = originalSources(current);
        if (assistant && (await ctx.memory?.status())?.backend === "off" && review.binding === coverageBinding(current, sources, review.phase)) assessment = parseCoverageAssessment(textOf(assistant), current, sources);
      } catch { /* A malformed or stale response cannot authorize work. */ }
      database().mutate(current.id, current.revision, draft => {
        Object.assign(draft.coverageReviews!.find(item => item.id === review.id)!, { ...(assessment ? { assessment } : {}), finishedAt: new Date().toISOString() });
      });
      return;
    }
    const review = current?.contract?.reviews?.find(item => item.id === reviewBinding!.reviewId);
    if (!current || !review || review.finishedAt || review.reviewerSessionId !== sessionId(ctx) || review.reviewerId !== ctx.agent.id) return;
    const candidate = current.contract!.candidates!.find(item => item.id === review.candidateId)!;
    let assessment: ReviewAssessment = { verdict: "incomplete", findings: [] };
    const assistant = [...event.messages].reverse().find(message => message.role === "assistant");
    try {
      if (assistant && (await ctx.memory?.status())?.backend === "off" && candidateCurrent(current, candidate)) {
        assessment = parseReviewResult(textOf(assistant), candidate.snapshot.paths, current.contract!.maintainabilityRequired === true);
      }
    } catch { /* Invalid/missing/stale output remains incomplete, never an acceptance. */ }
    database().mutate(current.id, current.revision, draft => {
      Object.assign(draft.contract!.reviews!.find(item => item.id === review.id)!, assessment, { finishedAt: new Date().toISOString(), ...(assistant && typeof assistant.provider === "string" && typeof assistant.model === "string" && assistant.provider && assistant.model ? { reviewerModel: `${assistant.provider}/${assistant.model}` } : {}) });
      for (const [index, finding] of assessment.findings.entries()) draft.findings.push({
        id: `review-${review.id}-${index}`, title: finding.issue, origin: ctx.agent.id, kind: "suspected", severity: "normal", relation: "causal",
        evidence: [finding.path, finding.evidence, finding.simplification], state: "open",
      });
    });
  });
  pi.on("tool_approval_resolved", async (event) => {
    if (event.approved) return;
    const flight = flights.get(event.toolCallId);
    flights.delete(event.toolCallId);
    if (flight) await cleanupEnvironments(flight.taskId, flight.testEnvironmentIds ?? []);
  });
  pi.on("turn_start", async (_event, ctx) => { if (!isIsolatedReview(ctx)) await harvest(ctx); });
  pi.on("session_stop", async (_event, ctx) => {
    if (isIsolatedReview(ctx) || ctx.agent.kind !== "main") return;
    try {
    await harvest(ctx);
    const checking = task(ctx);
    if (checking?.status === "active" && (armed || flights.size || pendingVerification(checking, ctx))) return {
      decision: "block" as const, reason: "An owned finite verification is still pending. Await its actual native result or explicitly cancel/pause; its test services remain running until that boundary.",
    };
    const cleanupErrors: string[] = [];
    for (const actor of new Set([sessionId(ctx), ...environmentSessions])) cleanupErrors.push(...await cleanupSessionResources(ctx, actor));
    const current = task(ctx);
    if (!current || current.ownerSessionId !== sessionId(ctx) || current.status === "paused" || current.status === "queued") return;
    if (current.status === "complete" && !settlementRequired) return;
    if (cleanupErrors.length) return { decision: "block" as const, reason: `Owned test environment cleanup remains incomplete: ${cleanupErrors.join("; ")}. Repair it or explicitly pause; no successful completion was recorded.` };
    const repairs = database().list(current.root).filter(item => item.ownerSessionId === sessionId(ctx) && item.repairAuthorized && item.id !== current.id && ["queued", "active"].includes(item.status));
    if (repairs.length) return { decision: "block" as const, reason: `Authorized repairs may not be silently skipped. Claim and execute: ${repairs.map(item => `${item.id} (revision ${item.revision})`).join(", ")}. If investigation reveals higher risk, explicitly pause with the blocker; queued is not fixed.` };
    const failures = await problems(current);
    if (current.status !== "complete" || failures.length || armed || flights.size) return {
      decision: "block" as const,
      reason: `Harness task ${current.id} is not verified complete. ${failures.slice(0, 8).join("; ") || "Use harness finish after associating current native evidence."} Continue required work, or explicitly pause with a concrete blocker/progress reason; paused is NOT complete.`,
    };
    } catch (error) {
      return { decision: "block" as const, reason: `Harness verification failed closed: ${error instanceof Error ? error.message : String(error)}. Repair the state or explicitly pause with the blocker; do not claim completion.` };
    }
  });
  const harnessApprovalUnavailable = "Exact and automatic Harness approvals require an OMP runtime with effective-input binding.";
  pi.on("session_switch", async (_event, ctx) => {
    if (boundSession && boundSession !== sessionId(ctx)) await cleanupSessionResources(ctx, boundSession);
    for (const draft of approvalDrafts.values()) draft.abort();
    approvalDrafts.clear();
    pendingMutations.clear();
    nativeApproval.close();
    const state = approvalSessions.get(sessionId(ctx));
    if ((state?.all || state?.harness) && !await verifyHarnessApproval(ctx)) {
      ctx.ui.notify(`Stored Harness auto-approvals are inactive. ${harnessApprovalUnavailable}`, "warning");
    }
    if (state?.all && (!connectNativeApproval(ctx) || !nativeApproval.bindWrappers(liveSession(ctx)))) {
      ctx.ui.notify("Stored broad native auto-approval is inactive on this runtime; use manual approval.", "warning");
    }
    if (state?.task && !await bindTaskApproval(ctx)) {
      ctx.ui.notify("Stored /taskapprove rule is inactive on this runtime; use manual approval.", "warning");
    }
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    try {
      for (const actor of new Set([sessionId(ctx), ...environmentSessions])) await cleanupSessionResources(ctx, actor);
    } catch (error) {
      ctx.ui.notify(`Owned test environment cleanup could not be verified: ${error instanceof Error ? error.message : String(error)}. Task remains incomplete.`, "error");
    } finally {
      try { testEnvironments.close(); }
      finally {
        environmentCleanups.clear(); environmentReceipts.clear(); environmentSessions.clear();
        store?.close(); store = undefined; flights.clear(); navigationFlights.clear(); renameFlights.clear(); renamePreviews.clear(); pendingMutations.clear(); armed = undefined;
        approvalSessions.clear();
        for (const draft of approvalDrafts.values()) draft.abort();
        approvalDrafts.clear();
        nativeApproval.close();
      }
    }
  });
  async function confirmMutations(ctx: ExtensionContext, token?: string): Promise<void> {
    const operatorTask = () => {
      if (!ctx.hasUI || ctx.agent.kind !== "main") return;
      const current = task(ctx);
      if (current?.ownerSessionId === sessionId(ctx) && (current.status === "active" || current.status === "paused")) return current;
    };
    const batch = token === undefined;
    const current = operatorTask();
    const entries: [string, PendingMutation][] = [];
    if (current) {
      const binding = mutationBinding(current, ctx);
      for (const [key, pending] of pendingMutations) {
        if (pending.state !== "pending" || !mutationMatches(pending, current, binding) || !batch && pending.token !== token) continue;
        entries.push([key, pending]);
        if (!batch) break;
      }
    }
    if (!entries.length) {
      ctx.ui.notify(batch && current ? "No current mutation requests to approve." : "No current matching pending mutation, interactive operator UI or owner authority. Retry the blocked operation on the active task to request a current code.", batch && current ? "info" : "error");
      return;
    }
    const compatible = await verifyHarnessApproval(ctx);
    if (!compatible) {
      ctx.ui.notify(`${harnessApprovalUnavailable} Nothing was approved.`, "warning");
      return;
    }
    if (!entries.every(([key, pending]) => pendingMutations.get(key) === pending && pending.state === "pending")) return;
    for (const [, pending] of entries) pending.state = "confirming";
    try {
      const operations = entries.map(([, pending], index) =>
        `${batch ? `${index + 1}. ` : ""}${pending.reason}\nOperation (review before approving):\n${pending.operation}\nDigest: ${pending.token}`,
      ).join("\n\n");
      if (batch && await ctx.ui.editor("Review exact requests (PgUp/PgDn scroll, Enter continues, Esc cancels)", operations, undefined, { promptStyle: true }) !== operations) {
        ctx.ui.notify("Batch cancelled or review text changed. Nothing was approved.", "info");
        return;
      }
      if (!await ctx.ui.confirm(
        batch ? `Authorize ${entries.length} exact mutation request${entries.length === 1 ? "" : "s"}?` : "Authorize one exact mutation?",
        `${batch ? "Authorize only the operations you just reviewed, one retry each." : operations}\n\nThis does not waive publication protections or authorize any other operation.`,
      )) {
        if (batch) ctx.ui.notify("Batch declined. Nothing was approved.", "info");
        return;
      }
      if (!await verifyHarnessApproval(ctx)) {
        ctx.ui.notify(`${harnessApprovalUnavailable} Nothing was approved.`, "warning");
        return;
      }
      const updated = operatorTask();
      const binding = updated ? mutationBinding(updated, ctx) : "";
      if (!updated || !entries.every(([key, pending]) => pendingMutations.get(key) === pending && mutationMatches(pending, updated, binding))) {
        ctx.ui.notify("Mutation request or its context changed during confirmation; nothing was approved.", "error");
        return;
      }
      for (const [, pending] of entries) pending.state = "approved";
      const count = batch ? `${entries.length} exact mutation request${entries.length === 1 ? "" : "s"} approved, one retry each.` : "Approval recorded for one exact retry.";
      ctx.ui.notify(`${count} Nothing has run. Continue in this session; task/context changes or restart invalidate approval.`, "info");
    } finally {
      for (const [key, pending] of entries) {
        if (pending.state !== "approved" && pendingMutations.get(key) === pending) pendingMutations.delete(key);
      }
    }
  }
  const isApprovalOperator = (ctx: ExtensionContext) => ctx.hasUI && ctx.mode === "tui" && ctx.agent.kind === "main" && !isIsolatedReview(ctx);
  for (const domain of ["harness", "task"] as const) {
    pi.registerCommand(`${domain}approve`, {
      description: `Set a reviewed auto-approval condition for ${domain === "task" ? "native task launches" : "Harness requests"}; use off for manual approval.`,
      async handler(args, ctx) {
        if (!isApprovalOperator(ctx)) return;
        const condition = args.trim();
        const id = sessionId(ctx);
        const state = approvals(ctx);
        if (!condition) {
          if (state[domain]) {
            const active = domain === "task" ? await bindTaskApproval(ctx) : await verifyHarnessApproval(ctx);
            if (sessionId(ctx) !== id) return;
            if (!active) {
              const next = domain === "task" ? "Use manual native approval." : harnessApprovalUnavailable;
              ctx.ui.notify(`Stored /${domain}approve rule is inactive. ${next} ${JSON.stringify(state[domain])}`, "warning");
              return;
            }
          }
          ctx.ui.notify(state[domain] ? JSON.stringify(state[domain]) : state[domain] === null ? "Manual approval only." : "No override; /approveall controls this category.", "info");
          return;
        }
        approvalDrafts.get(id)?.abort();
        if (condition.toLowerCase() === "off") {
          approvalDrafts.delete(id);
          state[domain] = null;
          ctx.ui.notify(`${domain} auto-approval is off; normal manual approval still applies.`, "info");
          return;
        }
        const controller = new AbortController();
        approvalDrafts.set(id, controller);
        const current = () => !controller.signal.aborted && approvalDrafts.get(id) === controller && sessionId(ctx) === id && isApprovalOperator(ctx);
        try {
          const policy = await compileApprovalCondition(domain, condition, ctx, controller.signal);
          if (!current()) return;
          const preview = JSON.stringify(policy, null, 2);
          if (await ctx.ui.editor(`Review /${domain}approve rule (PgUp/PgDn scroll, Enter continues, Esc cancels)`, preview, { signal: controller.signal }, { promptStyle: true }) !== preview || !current()) return;
          const missing = domain === "task" ? " An omitted field that could match a deny requires manual approval." : "";
          if (!await ctx.ui.confirm(`Install /${domain}approve for this session?`, `Only exact matches to the reviewed rule are auto-approved. Deny wins.${missing} Existing safeguards and manual grants stay in force.`, { signal: controller.signal }) || !current()) return;
          if (domain === "task") {
            const compatible = await bindTaskApproval(ctx);
            if (!current()) return;
            if (!compatible) {
              ctx.ui.notify("This OMP runtime does not expose a compatible native task approval binding; rule not installed.", "warning");
              return;
            }
          }
          if (domain === "harness") {
            const compatible = await verifyHarnessApproval(ctx);
            if (!current()) return;
            if (!compatible) {
              ctx.ui.notify(`${harnessApprovalUnavailable} Rule not installed.`, "warning");
              return;
            }
          }
          state[domain] = policy;
          ctx.ui.notify(`${domain} approval rule installed for this session.`, "info");
        } catch (error) {
          if (current()) ctx.ui.notify(`Rule not installed; previous approvals unchanged. ${error instanceof Error ? error.message : String(error)}`, "warning");
        } finally {
          if (approvalDrafts.get(id) === controller) approvalDrafts.delete(id);
        }
      },
    });
  }
  async function compileApprovalCondition(domain: ApprovalDomain, condition: string, ctx: ExtensionContext, signal: AbortSignal): Promise<ApprovalPolicy> {
    if (condition.length > 4_096) throw new Error("Condition is too long.");
    if (condition.startsWith("{")) return parseApprovalPolicy(condition, domain);
    if (!ctx.runEphemeralTurn) throw new Error("A connected model is required for free-form rules; an explicit JSON condition also works.");
    const { replyText } = await ctx.runEphemeralTurn({
      promptText: approvalCompilerPrompt(domain, condition), tools: false, replyMaxBytes: 8_192,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    return parseApprovalPolicy(replyText.trim(), domain);
  }
  pi.registerCommand("approveall", {
    description: "Toggle broad session auto-approval; /approveall review approves an exact batch.",
    async handler(args, ctx) {
      if (!isApprovalOperator(ctx)) {
        ctx.ui.notify("Only the main interactive operator can use /approveall.", "error");
        return;
      }
      const action = args.trim();
      if (action === "review") { await confirmMutations(ctx); return; }
      if (action) { ctx.ui.notify("Usage: /approveall or /approveall review.", "error"); return; }
      const state = approvals(ctx);
      if (state.all) {
        state.all = undefined;
        ctx.ui.notify("Session auto-approval is off. Conditional rules and independent manual approvals are unchanged.", "info");
        return;
      }
      const session = liveSession(ctx);
      if (!await verifyHarnessApproval(ctx)) {
        ctx.ui.notify("Session auto-approval not enabled: this OMP runtime cannot bind effective inputs.", "warning");
        return;
      }
      const native = connectNativeApproval(ctx) && nativeApproval.bindWrappers(session);
      state.all = {};
      ctx.ui.notify(native
        ? "Session auto-approval is on for eligible Harness and native tool requests where bindings are available. Category overrides and safeguards still apply."
        : "Session auto-approval is on for eligible Harness requests only; native tool binding is unavailable.", native ? "info" : "warning");
    },
  });
  pi.registerCommand("harness-approve", {
    description: "Approve one exact pending Harness mutation or review the current batch.",
    async handler(args, ctx) {
      if (!isApprovalOperator(ctx)) {
        ctx.ui.notify("Only the main interactive operator can approve Harness mutations.", "error");
        return;
      }
      await confirmMutations(ctx, args.trim() || undefined);
    },
  });
  pi.registerCommand("harness", {
    description: "Show durable task state; /harness preflight, queue, or status. Agent operations use xd://harness.",
    handler: async (args, ctx) => {
      if (isIsolatedReview(ctx)) return;
      const action = args.trim();
      if (action.startsWith("approve-mutation ")) {
        await confirmMutations(ctx, action.slice("approve-mutation ".length).trim());
        return;
      }
      if (action === "guide") { ctx.ui.notify(JSON.stringify(verificationGuide(task(ctx)), null, 2), "info"); return; }
      const value = action === "preflight" ? inspectProject(ctx.cwd) : action === "queue" ? database().list(inspectProject(ctx.cwd).root).filter(item => item.status === "queued" || item.status === "paused").map(item => `${item.id}: ${item.intent}`).join("\n") : task(ctx) ? renderCapsule(task(ctx)!) : "No bound task.";
      ctx.ui.notify(typeof value === "string" ? value : JSON.stringify(value, null, 2), "info");
    },
  });
}
