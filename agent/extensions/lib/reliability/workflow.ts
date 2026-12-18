import path from "node:path";
import type { Finding, IntegrationLink, Receipt, Requirement, TaskRecord } from "./types";
import { contractProblems } from "./contracts.ts";
import { behaviorReceiptApplies } from "./behavior.ts";

type FreshCheck = (receipt: Receipt) => boolean;
type FollowUpCheck = (id: string) => boolean;

const DISPOSITIONS: Record<string, true> = { fix_now: true, separate_task: true, not_a_bug: true, accepted_risk: true };
const USER_DECISION = /user-decision:\s*\S+/i;

function isBlank(value: unknown): boolean {
  return typeof value !== "string" || value.trim() === "";
}

function list<T>(value: T[] | undefined | null): T[] {
  return Array.isArray(value) ? value : [];
}

/** Fail closed: only a literal `true` counts; a throw counts as `false`. */
function safeCheck<T>(check: (arg: T) => boolean, arg: T): boolean {
  try {
    return check(arg) === true;
  } catch {
    return false;
  }
}

function quote(value: unknown): string {
  return JSON.stringify(typeof value === "string" ? value : String(value));
}

function duplicateIds(items: Array<{ id: string }>): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const item of items) {
    if (isBlank(item?.id)) continue;
    if (seen.has(item.id)) dupes.add(item.id);
    seen.add(item.id);
  }
  return [...dupes];
}

function indexReceipts(task: TaskRecord): Map<string, Receipt[]> {
  const index = new Map<string, Receipt[]>();
  for (const receipt of list(task.receipts)) {
    if (isBlank(receipt?.id)) continue;
    const bucket = index.get(receipt.id);
    if (bucket) bucket.push(receipt);
    else index.set(receipt.id, [receipt]);
  }
  return index;
}

/**
 * Reasons a receipt fails the shared success definition; empty means success.
 * `fresh === undefined` skips the freshness clause (the caller reports that separately).
 */
function receiptFailures(receipt: Receipt, fresh: FreshCheck | undefined): string[] {
  const reasons: string[] = [];
  if (receipt.outcome !== "passed") reasons.push(`outcome is ${quote(receipt.outcome)}`);
  if (receipt.exitCode !== 0) reasons.push(`exit code is ${receipt.exitCode === null ? "null" : String(receipt.exitCode)}`);
  const before = receipt.before?.digest;
  const after = receipt.after?.digest;
  if (isBlank(before) || isBlank(after)) reasons.push("workspace digest is missing");
  else if (before !== after) reasons.push("workspace digest changed during the run");
  if (fresh && !safeCheck(fresh, receipt)) reasons.push("receipt is stale");
  return reasons;
}

/** A duplicated id is ambiguous, so every copy must pass. */
function citedFailures(copies: Receipt[], fresh: FreshCheck | undefined): string[] {
  const reasons = new Set<string>();
  for (const copy of copies) for (const reason of receiptFailures(copy, fresh)) reasons.add(reason);
  return [...reasons];
}

/** Absolute paths a receipt's before-snapshot vouches for. */
function receiptCoverage(receipt: Receipt): string[] {
  const root = receipt.before?.root;
  if (isBlank(root) || !path.isAbsolute(root)) return [];
  return list(receipt.before.paths)
    .filter(entry => !isBlank(entry))
    .map(entry => path.resolve(root, entry));
}

/** Component-wise prefix match: "/a/b" covers "/a/b" and "/a/b/c", never "/a/bc". */
function isCovered(target: string, coverage: string[]): boolean {
  return coverage.some(prefix => {
    if (target === prefix) return true;
    const base = prefix.endsWith(path.sep) ? prefix : prefix + path.sep;
    return target.startsWith(base);
  });
}

/** Checks cited receipt ids; returns the union of coverage from cited receipts that pass. */
function checkEvidence(
  subject: string,
  evidence: string[],
  receipts: Map<string, Receipt[]>,
  fresh: FreshCheck,
  expectedKind: Receipt["kind"] | undefined,
  problems: string[],
  supplementalKind?: (receipt: Receipt) => boolean,
): string[] {
  const coverage: string[] = [];
  for (const id of evidence) {
    if (isBlank(id)) {
      problems.push(`${subject}: evidence contains a blank receipt id`);
      continue;
    }
    const copies = receipts.get(id);
    if (!copies) {
      problems.push(`${subject}: evidence receipt ${id} is unknown`);
      continue;
    }
    const failures = citedFailures(copies, fresh);
    if (failures.length > 0) problems.push(`${subject}: evidence receipt ${id} did not succeed (${failures.join("; ")})`);
    const wrongKind = expectedKind === undefined ? undefined : copies.find(copy => copy.kind !== expectedKind && !supplementalKind?.(copy));
    if (wrongKind) {
      problems.push(`${subject}: evidence receipt ${id} has kind ${quote(wrongKind.kind)}, expected ${quote(expectedKind)}`);
    }
    if (failures.length === 0 && !wrongKind) for (const copy of copies) coverage.push(...receiptCoverage(copy));
  }
  return coverage;
}

function checkPaths(subject: string, entries: string[], problems: string[]): void {
  entries.forEach((entry, i) => {
    if (isBlank(entry)) problems.push(`${subject}: path #${i + 1} is blank`);
  });
}

function checkCoverage(task: TaskRecord, subject: string, entries: string[], coverage: string[], problems: string[]): void {
  if (isBlank(task.root) || !path.isAbsolute(task.root)) return; // Reported once as a task problem.
  for (const entry of entries) {
    if (isBlank(entry)) continue;
    if (!isCovered(path.resolve(task.root, entry), coverage)) {
      problems.push(`${subject}: path ${quote(entry)} is not covered by its successful evidence receipts`);
    }
  }
}

function checkRequirement(
  task: TaskRecord,
  requirement: Requirement,
  index: number,
  receipts: Map<string, Receipt[]>,
  fresh: FreshCheck,
  duplicateReqIds: Set<string>,
  problems: string[],
): void {
  const blankId = isBlank(requirement?.id);
  const subject = blankId ? `requirement #${index + 1}` : `requirement ${requirement.id}`;
  if (blankId) problems.push(`${subject}: id is blank`);
  else if (duplicateReqIds.has(requirement.id)) problems.push(`${subject}: duplicate requirement id`);
  if (isBlank(requirement?.owner)) problems.push(`${subject}: owner is blank`);
  if (isBlank(requirement?.text)) problems.push(`${subject}: text is blank`);
  if (requirement?.state !== "verified") {
    problems.push(`${subject}: state is ${quote(requirement?.state)}, expected "verified" (prose is not proof)`);
  }

  const paths = list(requirement?.paths);
  if (paths.length === 0) problems.push(`${subject}: paths are empty`);
  checkPaths(subject, paths, problems);

  const evidence = list(requirement?.evidence);
  if (evidence.length === 0) problems.push(`${subject}: evidence is empty`);
  const coverage = checkEvidence(subject, evidence, receipts, fresh, requirement?.verification, problems,
    receipt => behaviorReceiptApplies(task, requirement, receipt));
  if (evidence.length > 0 && requirement?.verification !== undefined &&
    !evidence.some(id => receipts.get(id)?.some(receipt => receipt.kind === requirement.verification))) {
    problems.push(`${subject}: evidence needs its primary ${quote(requirement.verification)} receipt as well as any supplemental typed observations`);
  }
  if (evidence.length > 0) checkCoverage(task, subject, paths, coverage, problems);

  const links = list(requirement?.links);
  if (links.length === 0) problems.push(`${subject}: has no integration link`);
  links.forEach((link, i) => {
    const linkSubject = isBlank(link?.id) ? `link #${i + 1} of ${subject}` : `link ${link.id}`;
    checkLink(task, linkSubject, link, receipts, fresh, problems);
  });
}

function checkLink(
  task: TaskRecord,
  subject: string,
  link: IntegrationLink,
  receipts: Map<string, Receipt[]>,
  fresh: FreshCheck,
  problems: string[],
): void {
  if (isBlank(link?.id)) problems.push(`${subject}: id is blank`);
  const linkPaths = list(link?.paths);
  checkPaths(subject, linkPaths, problems);
  switch (link?.state) {
    case "pending":
      problems.push(`${subject}: state is "pending"`);
      break;
    case "not_applicable":
      if (isBlank(link.reason)) problems.push(`${subject}: "not_applicable" needs a nonblank reason`);
      break;
    case "verified": {
      const evidence = list(link.evidence);
      if (evidence.length === 0) problems.push(`${subject}: "verified" needs evidence`);
      const coverage = checkEvidence(subject, evidence, receipts, fresh, undefined, problems);
      if (evidence.length > 0) checkCoverage(task, subject, linkPaths, coverage, problems);
      break;
    }
    default:
      problems.push(`${subject}: unknown state ${quote(link?.state)}`);
  }
}

/** Problems that block closing `task`; an empty array means it may be closed. */
export function completionProblems(
  task: TaskRecord,
  receiptIsFresh: (receipt: Receipt) => boolean,
  followUpExists?: (id: string) => boolean,
): string[] {
  const problems: string[] = [];
  if (task.status === "paused") {
    const reason = isBlank(task.pauseReason) ? "no pause reason recorded" : `pause reason: ${task.pauseReason}`;
    problems.push(`task: status is "paused"; a pause is not completion (${reason})`);
  }
  if (isBlank(task.root) || !path.isAbsolute(task.root)) {
    problems.push(`task: root ${quote(task.root)} is not an absolute path, so paths cannot be checked`);
  }
  for (const environment of task.testEnvironments ?? []) {
    if (environment.state !== "cleaned") problems.push(`owned test environment ${environment.id}: ${environment.state}; finish requires actual successful cleanup`);
  }
  const allReceipts = list(task.receipts);
  for (const id of duplicateIds(allReceipts)) problems.push(`task: duplicate receipt id ${id}`);
  if (allReceipts.some(receipt => isBlank(receipt?.id))) problems.push("task: a receipt has a blank id");

  const requirements = list(task.requirements);
  if (requirements.length === 0) problems.push("task: has no requirements");
  const receipts = indexReceipts(task);
  const duplicateReqIds = new Set(duplicateIds(requirements));
  requirements.forEach((requirement, i) =>
    checkRequirement(task, requirement, i, receipts, receiptIsFresh, duplicateReqIds, problems),
  );
  const allLinks = requirements.flatMap(requirement => list(requirement?.links));
  for (const id of duplicateIds(allLinks)) problems.push(`link ${id}: duplicate link id`);

  problems.push(...triageProblems(task, followUpExists, receiptIsFresh));
  problems.push(...contractProblems(task));
  return problems;
}

function checkFinding(
  task: TaskRecord,
  finding: Finding,
  index: number,
  receipts: Map<string, Receipt[]>,
  followUpExists: FollowUpCheck | undefined,
  fresh: FreshCheck | undefined,
  problems: string[],
): void {
  const subject = isBlank(finding?.id) ? `finding #${index + 1}` : `finding ${finding.id}`;
  if (isBlank(finding?.id)) problems.push(`${subject}: id is blank`);
  if (isBlank(finding?.owner)) problems.push(`${subject}: owner is blank`);
  if (isBlank(finding?.reason)) problems.push(`${subject}: reason is blank`);
  const disposition = finding?.disposition;
  if (disposition === undefined || !DISPOSITIONS[disposition]) {
    problems.push(`${subject}: disposition is missing or unknown (${quote(disposition)})`);
    return;
  }

  switch (disposition) {
    case "fix_now": {
      if (finding.state !== "resolved") {
        problems.push(`${subject}: fix_now finding is ${quote(finding.state)}, expected "resolved"`);
      }
      // Keep original source/output references alongside post-fix receipt IDs.
      // Only known, successful receipts count as execution proof.
      let successful = 0;
      const unsuccessful: string[] = [];
      for (const id of list(finding.evidence)) {
        const copies = isBlank(id) ? undefined : receipts.get(id);
        if (!copies) continue;
        const failures = citedFailures(copies, fresh);
        if (failures.length > 0) unsuccessful.push(`${id}: ${failures.join("; ")}`);
        else successful++;
      }
      if (successful === 0) {
        const detail = unsuccessful.length > 0 ? ` (cited: ${unsuccessful.join(" | ")})` : "";
        problems.push(`${subject}: fix_now needs evidence citing at least one successful receipt${detail}`);
      }
      if (!fresh) problems.push(`${subject}: resolution cannot be verified without a receipt freshness check`);
      break;
    }
    case "not_a_bug":
      if (finding.kind === "reported" && !USER_DECISION.test(finding.reason ?? "")) {
        problems.push(`${subject}: reported bugs need an explicit user decision (reason must cite "user-decision: <ref>")`);
      }
      break;
    case "separate_task": {
      const followUp = finding.followUpTask;
      if (followUp === undefined || isBlank(followUp)) problems.push(`${subject}: separate_task needs a followUpTask`);
      else if (followUp === task.id) problems.push(`${subject}: followUpTask ${followUp} refers to this task itself`);
      else if (!followUpExists) problems.push(`${subject}: cannot verify follow-up task ${followUp} (no lookup provided)`);
      else if (!safeCheck(followUpExists, followUp)) problems.push(`${subject}: follow-up task ${followUp} does not exist`);
      break;
    }
    case "accepted_risk":
      break;
  }
}

/** Problems in how findings were triaged; an empty array means every finding is settled. */
export function triageProblems(
  task: TaskRecord,
  followUpExists?: (id: string) => boolean,
  receiptIsFresh?: (receipt: Receipt) => boolean,
): string[] {
  const problems: string[] = [];
  const findings = list(task.findings);
  for (const id of duplicateIds(findings)) problems.push(`finding ${id}: duplicate finding id`);
  const receipts = indexReceipts(task);
  findings.forEach((finding, i) => checkFinding(task, finding, i, receipts, followUpExists, receiptIsFresh, problems));
  return problems;
}

const TRUNCATED = "…[truncated]";
const FIELD_CAP = 500;
const COMMAND_CAP = 120;
const SUMMARY_CAP = 160;
const NOTICE_ID_CAP = 120;
const DEFAULT_MAX_CHARS = 6000;
const MIN_MAX_CHARS = 400;

/** One-line, length-capped field value with a visible truncation marker. */
function clip(value: unknown, cap = FIELD_CAP): string {
  const text = (value === undefined || value === null ? "" : String(value)).replace(/\s*[\r\n]+\s*/g, " ");
  if (text.length <= cap) return text;
  return text.slice(0, Math.max(0, cap - TRUNCATED.length)) + TRUNCATED;
}

function joined(values: string[] | undefined): string {
  const items = list(values);
  return items.length === 0 ? "-" : clip(items.join(", "));
}

interface CapsuleSection {
  /** Plural noun used in the omission notice. */
  noun: string;
  title: string;
  items: string[];
}

function capsuleSections(task: TaskRecord): CapsuleSection[] {
  const requirements = list(task.requirements).map(requirement => {
    const lines = [
      `- ${requirement.id} owner=${clip(requirement.owner)} state=${requirement.state} verification=${requirement.verification}`,
      `  text: ${clip(requirement.text)}`,
      `  paths: ${joined(requirement.paths)}`,
      `  evidence: ${joined(requirement.evidence)}`,
    ];
    const behavior = task.contract?.behaviors?.find(item => item.requirementId === requirement.id);
    if (task.contract?.behaviorRequired || behavior) lines.push(behavior
      ? `  behavior revision=${behavior.revision} surface=${behavior.surface} assertions=${joined(behavior.assertions.map(item => `${item.id}:${item.kind}`))}; recover complete journey, states and exact test IDs through status`
      : "  behavior: missing; record observable acceptance before completion");
    const links = list(requirement.links);
    if (links.length === 0) lines.push("  links: none");
    for (const link of links) {
      lines.push(`  link ${link.id} state=${link.state} reason=${isBlank(link.reason) ? "-" : clip(link.reason)}`);
    }
    return lines.join("\n");
  });

  const openFindings = list(task.findings)
    .filter(finding => finding.state === "open" || finding.disposition === undefined)
    .map(
      finding =>
        `- ${finding.id} severity=${finding.severity} kind=${finding.kind} owner=${clip(finding.owner ?? "-")}` +
        ` disposition=${finding.disposition ?? "-"} followUpTask=${finding.followUpTask ?? "-"} state=${finding.state}` +
        `\n  ${clip(finding.title)}`,
    );

  const decisions = list(task.decisions).map(
    decision =>
      `- ${decision.id}: ${clip(decision.choice)}\n  reason: ${clip(decision.reason)}\n  rejected: ${joined(decision.rejected)}`,
  );

  // Latest first by finishedAt; ties keep the later-recorded receipt first.
  const receipts = list(task.receipts)
    .map((receipt, order) => ({ receipt, order }))
    .sort((a, b) => {
      const byTime = String(b.receipt.finishedAt ?? "").localeCompare(String(a.receipt.finishedAt ?? ""));
      return byTime !== 0 ? byTime : b.order - a.order;
    })
    .map(({ receipt }) => {
      const job = isBlank(receipt.jobId) ? "" : ` job=${clip(receipt.jobId)}`;
      const exit = receipt.exitCode === null ? "null" : String(receipt.exitCode);
      return (
        `- ${receipt.id} kind=${receipt.kind} outcome=${receipt.outcome} exit=${exit} finishedAt=${clip(receipt.finishedAt)}${job}` +
        ` cmd=${clip(receipt.command, COMMAND_CAP)} summary=${clip(receipt.summary, SUMMARY_CAP)}`
      );
    });

  return [
    { noun: "non-goals", title: "## Non-goals", items: list(task.nonGoals).map(goal => `- ${clip(goal)}`) },
    { noun: "requirements", title: "## Acceptance criteria", items: requirements },
    { noun: "open findings", title: "## Open findings", items: openFindings },
    ...(task.testEnvironments?.length ? [{ noun: "test environments", title: "## Owned test environments", items: task.testEnvironments.map(item =>
      `- ${item.id} kind=${item.kind} owner=${clip(item.ownerSessionId)} state=${item.state} attempts=${item.attempts.length}` +
      (item.attempts.at(-1)?.errors.length ? ` errors=${joined(item.attempts.at(-1)!.errors)}` : "")) }] : []),
    { noun: "decisions", title: "## Decisions", items: decisions },
    {
      noun: "principles",
      title: "## Principles (references; read the files, contents not inlined)",
      items: list(task.principles).map(principle => `- ${clip(principle.path)}: ${clip(principle.why)}`),
    },
    { noun: "dead ends", title: "## Dead ends", items: list(task.deadEnds).map(deadEnd => `- ${clip(deadEnd)}`) },
    { noun: "receipts", title: "## Receipts (latest first)", items: receipts },
  ];
}

function capsuleHeader(task: TaskRecord): string[] {
  const lines = [
    `TASK ${task.id}`,
    `root: ${clip(task.root)}`,
    `status: ${task.status}  revision: ${task.revision}`,
    `intent: ${clip(task.intent)}`,
    `next action: ${clip(task.nextAction)}`,
  ];
  if (task.contract) {
    lines.push(`contract revision: ${task.contract.revision}`);
    lines.push(`request sources: ${clip(task.contract.sources.map(source => `${source.id} (${source.kind})`).join(", "))}`);
  }
  if (task.deployments?.length) {
    const latest = task.deployments.at(-1)!;
    lines.push(`deployment: ${latest.state} ${clip(latest.target)} @ ${clip(latest.revision)}; formal acceptance: ${task.status === "complete" ? "complete" : "incomplete"}`);
  }
  if (!isBlank(task.pauseReason)) lines.push(`pause reason: ${clip(task.pauseReason)}`);
  return lines;
}

function omissionNotice(taskId: string, omitted: Array<{ noun: string; count: number }>, headerCut: boolean): string {
  const parts = omitted.filter(entry => entry.count > 0).map(entry => `${entry.count} ${entry.noun}`);
  if (headerCut) parts.unshift("part of the header");
  // Only empty "(none)" section headings were dropped; still say so rather than pretend completeness.
  if (parts.length === 0) parts.push("empty section headings");
  const id = taskId.length > NOTICE_ID_CAP ? clip(taskId, NOTICE_ID_CAP) : taskId;
  return `[capsule incomplete: omitted ${parts.join(", ")} — load full task ${id} for the rest]`;
}

/**
 * Plain-text resume capsule, always at most `maxChars` long. Whole items are dropped lowest
 * priority first (and from the end within a section); any omission is announced on the last line.
 */
export function renderCapsule(task: TaskRecord, options?: { maxChars?: number }): string {
  const requested = options?.maxChars;
  const maxChars = Math.max(
    MIN_MAX_CHARS,
    typeof requested === "number" && Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_MAX_CHARS,
  );
  const header = capsuleHeader(task).join("\n");
  const sections = capsuleSections(task);
  const sectionText = (section: CapsuleSection, items: string[]) =>
    `\n\n${section.title}\n${items.length === 0 ? "(none)" : items.join("\n")}`;

  const full = header + sections.map(section => sectionText(section, section.items)).join("");
  if (full.length <= maxChars) return full;

  // Reserve the longest notice this task could need (every item omitted, header cut), so filling never
  // squeezes it out. Fixed text + all section nouns + "part of the header" + NOTICE_ID_CAP stays under
  // MIN_MAX_CHARS, so the budget is always positive.
  const taskId = String(task.id ?? "");
  const worst = omissionNotice(taskId, sections.map(section => ({ noun: section.noun, count: section.items.length })), true);
  const budget = maxChars - worst.length - 1;

  let out = header;
  const headerCut = out.length > budget;
  // The header's first line holds the task id; the notice repeats it, so the id survives any cut.
  if (headerCut) out = budget > TRUNCATED.length ? out.slice(0, budget - TRUNCATED.length) + TRUNCATED : "";

  let stopped = headerCut;
  const omitted = sections.map(section => {
    if (stopped) return { noun: section.noun, count: section.items.length };
    if (section.items.length === 0) {
      const empty = sectionText(section, []);
      if (out.length + empty.length <= budget) out += empty;
      else stopped = true;
      return { noun: section.noun, count: 0 };
    }
    let kept = 0;
    for (const item of section.items) {
      const piece = (kept === 0 ? `\n\n${section.title}\n` : "\n") + item;
      if (out.length + piece.length > budget) {
        stopped = true;
        break;
      }
      out += piece;
      kept++;
    }
    return { noun: section.noun, count: section.items.length - kept };
  });

  return `${out}\n${omissionNotice(taskId, omitted, headerCut)}`;
}
