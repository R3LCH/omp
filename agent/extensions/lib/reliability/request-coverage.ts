import { createHash } from "node:crypto";
import type { RequestSource, TaskRecord } from "./types.ts";

export interface CoverageAssessment {
  verdict: "covered" | "gaps";
  sources: Array<{ sourceId: string; digest: string; items: Array<{ quote: string; disposition: "requirement" | "context" | "constraint" | "regression"; requirementIds: string[]; findingIds: string[]; reason: string }> }>;
  gaps: Array<{ sourceId: string; quote: string; issue: string }>;
}
export interface CoverageReview {
  id: string;
  binding: string;
  phase: "intake" | "completion";
  requestedAt: string;
  packetPath: string;
  reviewerId?: string;
  reviewerSessionId?: string;
  finishedAt?: string;
  assessment?: CoverageAssessment;
}

/** Acceptance, all raw source digests, findings and regressions are immutable review inputs. */
export function coverageBinding(task: TaskRecord, sources: RequestSource[], phase: CoverageReview["phase"]): string {
  return createHash("sha256").update(JSON.stringify({
    task: task.id, owner: task.ownerSessionId, revision: task.contract?.revision,
    sources: sources.map(s => [s.id, s.digest]), nonGoals: task.nonGoals,
    requirements: task.requirements.map(r => [r.id, r.text, r.paths, r.verification, r.links.map(l => [l.id, l.description, l.paths])]),
    findings: task.findings.map(f => [f.id, f.title, f.kind, f.relation, f.evidence]), phase,
    ...(phase === "completion" ? { candidate: task.contract?.candidates?.at(-1)?.id, receipts: task.receipts.map(r => [r.id, r.outcome]), behaviors: task.contract?.behaviors, evidence: task.contract?.behaviorEvidence, comparisons: task.contract?.comparisons, links: task.requirements.map(r => [r.id, r.evidence, r.links]), intake: task.coverageReviews?.filter(r => r.phase === "intake" && r.finishedAt).at(-1)?.id } : {}),
  })).digest("hex");
}

export function parseCoverageAssessment(input: string, task: TaskRecord, sources: RequestSource[]): CoverageAssessment {
  const raw: unknown = JSON.parse(input);
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");
  if (!object(raw) || !["covered", "gaps"].includes(String(raw.verdict)) || !Array.isArray(raw.sources) || !Array.isArray(raw.gaps) || Object.keys(raw).some(k => !["verdict", "sources", "gaps"].includes(k))) throw new Error("Coverage reviewer must return verdict, sources and gaps only");
  if (raw.sources.length !== sources.length) throw new Error("Every original source must be independently reviewed");
  const seen = new Set<string>();
  if (raw.verdict === "covered" && (!sources.length || sources.some(s => !s.text.trim() || s.kind !== "user_message"))) throw new Error("Original request text is incomplete; cannot certify coverage.");
  for (const entry of raw.sources) {
    if (!object(entry) || typeof entry.sourceId !== "string" || seen.has(entry.sourceId)) throw new Error("Invalid/duplicate reviewed source");
    const source = sources.find(s => s.id === entry.sourceId);
    if (!source || entry.digest !== source.digest || !Array.isArray(entry.items) || (!entry.items.length && source.text.trim())) throw new Error("Source omitted, stale or empty coverage mapping");
    seen.add(entry.sourceId);
    let offset = 0;
    for (const item of entry.items) {
      if (!object(item) || typeof item.quote !== "string" || !item.quote || !source.text.includes(item.quote) || typeof item.reason !== "string" || !item.reason.trim() || !strings(item.requirementIds) || !strings(item.findingIds)) throw new Error("Coverage items need exact source quotes, reasons and mapping IDs");
      if (!["requirement", "context", "constraint", "regression"].includes(String(item.disposition))) throw new Error("Unknown coverage disposition");
      if (raw.verdict === "covered") {
        const start = source.text.indexOf(item.quote, offset);
        if (start < 0 || source.text.slice(offset, start).trim()) throw new Error("Coverage quotes must account for all original text in order.");
        offset = start + item.quote.length;
      }
      if (item.requirementIds.some(id => !task.requirements.some(r => r.id === id)) || item.findingIds.some(id => !task.findings.some(f => f.id === id))) throw new Error("Coverage references unknown acceptance/finding IDs");
      if (item.disposition === "requirement" && !item.requirementIds.length) throw new Error("Actionable original request lacks acceptance mapping");
      if (item.disposition === "regression" && !item.findingIds.length) throw new Error("Reported regression lacks durable finding intake");
    }
    if (raw.verdict === "covered" && source.text.slice(offset).trim()) throw new Error("Unreviewed trailing request text");
  }
  for (const gap of raw.gaps) if (!object(gap) || typeof gap.sourceId !== "string" || typeof gap.quote !== "string" || !sources.some(s => s.id === gap.sourceId && s.text.includes(String(gap.quote))) || typeof gap.issue !== "string" || !gap.issue.trim()) throw new Error("Coverage gaps need source-backed evidence");
  if (raw.verdict === "gaps" && !raw.gaps.length) throw new Error("Gaps verdict needs at least one concrete gap.");
  if (raw.verdict === "covered" && raw.gaps.length) throw new Error("Covered verdict cannot contain omitted requirements or regressions");
  return raw as unknown as CoverageAssessment;
}

/** The owner cannot submit a self-authored verdict: only the adapter's fresh native reviewer can bind it. */
export function coverageProblems(task: TaskRecord, sources: RequestSource[], phase: CoverageReview["phase"]): string[] {
  if (!task.coverageRequired) return [];
  const binding = coverageBinding(task, sources, phase);
  const review = task.coverageReviews?.filter(r => r.phase === phase && r.binding === binding).at(-1);
  if (review?.assessment?.verdict === "gaps" && review.finishedAt && review.assessment.gaps.length) return review.assessment.gaps.map(gap => `Independent ${phase} gap: ${gap.issue} (${gap.sourceId})`);
  if (!review?.finishedAt || !review.reviewerId || !review.reviewerSessionId || review.reviewerSessionId === task.ownerSessionId || review.assessment?.verdict !== "covered") return [`Independent ${phase} coverage review is missing, stale or reports gaps. Use coverage_review; compare original requests and regression observations, not an owner-authored completeness claim.`];
  try { parseCoverageAssessment(JSON.stringify(review.assessment), task, sources); } catch (error) { return [String(error)]; }
  return [];
}
