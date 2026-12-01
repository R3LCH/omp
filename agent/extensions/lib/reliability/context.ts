import path from "node:path";
import type { TaskRecord } from "./types.ts";
import { renderCapsule } from "./workflow.ts";
import { workerContractContext } from "./contracts.ts";

export const recoverySections = ["task", "requirements", "behaviors", "impacts", "workers", "findings", "decisions", "sources", "receipts", "principles", "history", "navigation", "baselines", "comparisons", "candidates", "reviews", "checks"] as const;
export type RecoverySection = typeof recoverySections[number];
const short = (value: unknown, size = 80): string => String(value ?? "").replace(/\s+/g, " ").slice(0, size);

function entries(task: TaskRecord, section: RecoverySection): unknown[] {
  switch (section) {
    case "task": return [task];
    case "requirements": return task.requirements;
    case "findings": return task.findings;
    case "decisions": return task.decisions;
    case "receipts": return task.receipts;
    case "principles": return task.principles;
    case "checks": return Object.entries(task.contract?.checkSpecifications ?? {}).map(([id, value]) => ({ id, ...value }));
    default: return task.contract?.[section] ?? [];
  }
}
function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

/** A chunk is part of serialized JSON, not a complete object; concatenate before parsing. */
export function recoveryChunk(value: unknown, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Recovery offset must be a nonnegative integer.");
  const serialized = JSON.stringify(value);
  if (offset > serialized.length) throw new Error("Recovery offset is outside this item.");
  const end = Math.min(serialized.length, offset + 1000);
  return { encoding: "json-text-fragment", offset, text: serialized.slice(offset, end), totalChars: serialized.length,
    ...(end < serialized.length ? { nextOffset: end } : {}) };
}

export function recoveryPage(task: TaskRecord, section: RecoverySection, options: { cursor?: number; itemId?: string; itemIndex?: number; offset?: number; revision?: number } = {}) {
  if (options.revision !== undefined && options.revision !== task.revision) throw new Error(`Task revision changed to ${task.revision}; restart recovery rather than combining different snapshots.`);
  const items = entries(task, section);
  const header = { taskId: task.id, revision: task.revision, contractRevision: task.contract?.revision, section, total: items.length };
  if (options.itemId !== undefined || options.itemIndex !== undefined) {
    const index = options.itemIndex ?? items.findIndex(item => {
      const value = fields(item);
      return (value.id ?? value.requirementId ?? value.path) === options.itemId;
    });
    if (!Number.isSafeInteger(index) || index < 0 || index >= items.length) throw new Error("Unknown recovery item; list its section first.");
    return { ...header, itemIndex: index, ...recoveryChunk(items[index], options.offset) };
  }
  const cursor = options.cursor ?? 0;
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > items.length) throw new Error("Recovery cursor is outside this section.");
  return { ...header, items: items.slice(cursor, cursor + 10).map((item, position) => {
    const value = fields(item);
    return { index: cursor + position, id: short(value.id ?? value.requirementId ?? value.path),
      state: short(value.state ?? value.status), owner: short(value.owner), summary: short(value.text ?? value.title ?? value.journey ?? value.choice ?? value.kind ?? value.command, 120) };
  }), ...(cursor + 10 < items.length ? { nextCursor: cursor + 10 } : {}) };
}

function pathScope(root: string, value: string): { absolute: string; prefix: string } {
  const absolute = path.resolve(root, value);
  return { absolute, prefix: absolute.endsWith(path.sep) ? absolute : absolute + path.sep };
}

function overlaps(left: ReturnType<typeof pathScope>, right: ReturnType<typeof pathScope>): boolean {
  return left.absolute === right.absolute || left.absolute.startsWith(right.prefix) || right.absolute.startsWith(left.prefix);
}

/** Scope only delivery. The authoritative task, obligations and completion rules never shrink. */
export function renderFocusedContext(task: TaskRecord, workerId?: string, maxChars = 6500): string {
  maxChars = Math.max(4000, Number.isFinite(maxChars) ? Math.floor(maxChars) : 6500);
  const assignment = workerId ? task.contract?.workers.find(item => item.id === workerId) : undefined;
  const selected = workerId ? task.requirements.filter(item => assignment?.requirementIds.includes(item.id))
    : [...task.requirements.filter(item => item.state !== "verified"), ...task.requirements.filter(item => item.state === "verified")].slice(0, 3);
  const selectedIds = new Set(selected.map(item => item.id));
  const owned = assignment?.ownedPaths ?? selected.flatMap(item => item.paths);
  const ownedScopes = owned.map(value => pathScope(task.root, value));
  const dependencies = task.requirements.filter(item => !selectedIds.has(item.id) && item.links.some(link => link.paths.some(target => {
    const scope = pathScope(task.root, target);
    return ownedScopes.some(ownedScope => overlaps(ownedScope, scope));
  })));
  const focusedIds = new Set([...selectedIds, ...dependencies.map(item => item.id)]);
  const evidence = new Set(task.requirements.filter(item => focusedIds.has(item.id)).flatMap(item => [...item.evidence, ...item.links.flatMap(link => link.evidence)]));
  const focus: TaskRecord = { ...task, requirements: task.requirements.filter(item => focusedIds.has(item.id)),
    findings: task.findings.filter(item => !workerId || item.owner === workerId || item.severity === "high" || item.severity === "critical" || item.evidence.some(reference => owned.some(target => reference.includes(target)))),
    receipts: task.receipts.filter(item => evidence.has(item.id)).slice(-3) };
  const index = task.requirements.slice(0, 20).map(item => `${short(item.id, 40)}:${item.state}`).join(" ");
  const role = workerId ? workerContractContext(task, workerId) || `Worker ${short(workerId)}: legacy task; no invented assignment provenance.` : "Integration owner";
  const risks = task.findings.filter(item => item.state === "open" && (item.severity === "high" || item.severity === "critical"));
  const candidate = task.contract?.candidates?.at(-1);
  const acceptance = `High/critical open findings: ${risks.length} (${risks.slice(0, 5).map(item => short(item.id, 40)).join(", ")}); recover findings for all. Candidate: ${short(candidate?.id) || "unsealed"}; recover candidates/reviews for current integration acceptance.`;
  const recovery = `Recovery: harness recover section requirements lists ALL ${task.requirements.length} obligations in pages of 10. Pin revision ${task.revision}; use itemIndex + offset/nextOffset to reconstruct full JSON. Sections behaviors/impacts recover exact journeys, UX states, test IDs and consumer/lifecycle links by requirement ID. sources indexes original source IDs; source retrieves originals. Nothing outside this focused view is waived.`;
  const prefix = `${role}\nGlobal obligation index (first ${Math.min(20, task.requirements.length)}/${task.requirements.length}): ${index}${task.requirements.length > 20 ? "; remaining IDs: recover requirements cursor 20" : ""}\n${acceptance}\n${recovery}\n`;
  return prefix + renderCapsule(focus, { maxChars: Math.max(400, maxChars - prefix.length) });
}
