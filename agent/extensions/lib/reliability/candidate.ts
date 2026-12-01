import { randomUUID } from "node:crypto";
import type { ReviewAssessment, SealedCandidate, TaskRecord } from "./types.ts";
import { snapshot, snapshotEqual } from "./evidence.ts";
import { impactPath } from "./impact.ts";
import { validateMaintainability } from "./maintainability.ts";

function ensure(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(`Invalid candidate contract: ${message}`); }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function text(value: unknown): value is string { return typeof value === "string" && !!value.trim(); }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(text); }
function exact(value: Record<string, unknown>, keys: string[]): void { ensure(Object.keys(value).every(key => keys.includes(key)), "unknown field"); }

export function candidatePaths(task: TaskRecord): string[] {
  return [...new Set([...task.requirements.flatMap(item => [...item.paths, ...item.links.flatMap(link => link.paths)]), ...task.principles.map(item => item.path), ".omp/reliability.json"])].sort();
}
export function candidateCurrent(task: TaskRecord, candidate: SealedCandidate): boolean {
  return candidate.contractRevision === task.contract?.revision && JSON.stringify(candidate.snapshot.paths) === JSON.stringify(candidatePaths(task)) && snapshotEqual(candidate.snapshot, snapshot(task.root, candidate.snapshot.paths));
}
export function candidateReviewReasons(task: TaskRecord): string[] {
  const reasons: string[] = [];
  if (task.contract?.impacts?.some(item => item.scope !== "local")) reasons.push("changed public/architectural contract or cross-component feature path");
  if (task.contract?.comparisons?.some(item => item.changedTests)) reasons.push("changed test source or runner configuration: verify assertions and selection were not weakened");
  if (task.findings.some(item => item.severity === "high" || item.severity === "critical")) reasons.push("recorded high-risk finding");
  return reasons;
}
export function sealCandidate(task: TaskRecord): SealedCandidate {
  ensure(task.contract, "migrate legacy work before sealing");
  const current = task.contract.candidates?.at(-1);
  const reasons = candidateReviewReasons(task);
  if (current && candidateCurrent(task, current) && JSON.stringify(current.reviewReasons) === JSON.stringify(reasons)) return current;
  const candidate: SealedCandidate = { id: randomUUID(), snapshot: snapshot(task.root, candidatePaths(task)), contractRevision: task.contract.revision, sealedAt: new Date().toISOString(), reviewReasons: reasons };
  (task.contract.candidates ??= []).push(candidate);
  return candidate;
}
export function candidateProblems(task: TaskRecord): string[] {
  if (!task.contract?.candidateRequired) return [];
  const candidate = task.contract.candidates?.at(-1);
  if (!candidate) return ["task: seal the assembled candidate before integrated verification"];
  if (!candidateCurrent(task, candidate)) return ["task: assembled candidate changed; seal it again and rerun affected verification/review"];
  const problems: string[] = [];
  for (const requirement of task.requirements) {
    if (!requirement.evidence.some(id => task.contract!.receiptCandidates?.[id] === candidate.id && task.receipts.some(receipt => receipt.id === id && receipt.outcome === "passed" && receipt.sessionId === task.ownerSessionId))) problems.push(`requirement ${requirement.id}: no integration-owner native evidence against the assembled candidate`);
  }
  const reasons = [...new Set([...candidate.reviewReasons, ...candidateReviewReasons(task)])];
  if (reasons.length) {
    const review = task.contract.reviews?.filter(item => item.candidateId === candidate.id).at(-1);
    if (!review || review.verdict !== "accepted" || !review.finishedAt || review.findings?.length !== 0 || !review.reviewerId || review.reviewerSessionId === task.ownerSessionId) problems.push(`candidate ${candidate.id}: fresh restricted acceptance review required: ${reasons.join("; ")}`);
    if (review?.verdict === "accepted" && task.contract.maintainabilityRequired) {
      try { validateMaintainability(review.checks, { verdict: review.verdict, findings: review.findings ?? [] }, candidate.snapshot.paths); }
      catch (error) { problems.push(`candidate ${candidate.id}: ${String(error)}`); }
    }
  }
  return problems;
}

export function parseReviewResult(value: string, allowedPaths: string[], requireChecks = false): ReviewAssessment {
  const result: unknown = JSON.parse(value.trim());
  ensure(object(result), "review must return one JSON object"); exact(result, ["verdict", "findings", "checks"]);
  ensure(["accepted", "changes_required", "incomplete"].includes(String(result.verdict)) && Array.isArray(result.findings), "invalid review verdict/findings");
  for (const finding of result.findings) {
    ensure(object(finding), "invalid review finding"); exact(finding, ["path", "issue", "evidence", "simplification"]);
    impactPath(finding.path);
    const target = finding.path;
    ensure(allowedPaths.some(item => target === item || target.startsWith(`${item}/`)), "review finding outside the candidate");
    for (const key of ["issue", "evidence", "simplification"]) ensure(text(finding[key]), "review findings need source evidence and concrete repair/simplification");
  }
  ensure(result.verdict !== "accepted" || result.findings.length === 0, "an accepted candidate cannot retain findings");
  const assessment = result as unknown as ReviewAssessment;
  if (requireChecks || result.checks !== undefined) validateMaintainability(result.checks, assessment, allowedPaths);
  return assessment;
}
export function validateCandidateState(value: Record<string, unknown>): void {
  if (value.candidateRequired !== undefined) ensure(value.candidateRequired === true, "candidate enforcement cannot be disabled");
  if (value.maintainabilityRequired !== undefined) ensure(value.maintainabilityRequired === true, "maintainability enforcement cannot be disabled");
  if (value.candidates !== undefined) {
    ensure(Array.isArray(value.candidates), "candidates must be an array");
    const ids = new Set<string>();
    for (const candidate of value.candidates) {
      ensure(object(candidate), "invalid candidate"); exact(candidate, ["id", "snapshot", "contractRevision", "sealedAt", "reviewReasons"]);
      ensure(text(candidate.id) && !ids.has(candidate.id) && Number.isSafeInteger(candidate.contractRevision) && Number(candidate.contractRevision) > 0 && text(candidate.sealedAt) && strings(candidate.reviewReasons), "invalid candidate identity"); ids.add(candidate.id);
      const input = candidate.snapshot;
      ensure(object(input) && text(input.root) && strings(input.paths) && text(input.digest) && /^[a-f0-9]{64}$/.test(input.digest) && Number.isSafeInteger(input.files), "invalid candidate snapshot");
      input.paths.forEach(impactPath);
    }
  }
  if (value.receiptCandidates !== undefined) {
    ensure(object(value.receiptCandidates), "invalid receipt candidate bindings");
    for (const id of Object.values(value.receiptCandidates)) ensure(text(id) && (value.candidates as SealedCandidate[] | undefined)?.some(item => item.id === id), "receipt references unknown candidate");
  }
  if (value.reviews !== undefined) {
    ensure(Array.isArray(value.reviews), "reviews must be an array");
    const ids = new Set<string>();
    for (const review of value.reviews) {
      ensure(object(review), "invalid review"); exact(review, ["id", "candidateId", "requestedAt", "packetPath", "reviewerId", "reviewerSessionId", "reviewerModel", "finishedAt", "verdict", "findings", "checks"]);
      ensure(text(review.id) && !ids.has(review.id) && text(review.requestedAt) && text(review.packetPath) && (value.candidates as SealedCandidate[] | undefined)?.some(item => item.id === review.candidateId), "invalid review identity"); ids.add(review.id);
      for (const key of ["reviewerId", "reviewerSessionId", "reviewerModel", "finishedAt"]) if (review[key] !== undefined) ensure(text(review[key]), "invalid native reviewer identity");
      if (review.verdict !== undefined) {
        const candidate = (value.candidates as SealedCandidate[]).find(item => item.id === review.candidateId)!;
        parseReviewResult(JSON.stringify({ verdict: review.verdict, findings: review.findings, ...(review.checks !== undefined ? { checks: review.checks } : {}) }), candidate.snapshot.paths, value.maintainabilityRequired === true && review.verdict === "accepted");
        ensure(text(review.finishedAt) && text(review.reviewerId) && text(review.reviewerSessionId), "review result lacks actual reviewer completion");
      }
    }
  }
}
export function assertCandidateTransition(before: TaskRecord["contract"], after: TaskRecord["contract"]): void {
  if (!before) return;
  ensure(after, "candidate contract disappeared");
  if (before.candidateRequired) ensure(after.candidateRequired, "candidate enforcement disappeared");
  if (before.maintainabilityRequired) ensure(after.maintainabilityRequired, "maintainability enforcement disappeared");
  const prior = before.candidates ?? [], next = after.candidates ?? [];
  ensure(next.length >= prior.length, "candidate history cannot disappear");
  for (let i = 0; i < prior.length; i++) ensure(JSON.stringify(prior[i]) === JSON.stringify(next[i]), "sealed candidate is immutable");
  for (const [id, candidate] of Object.entries(before.receiptCandidates ?? {})) ensure(after.receiptCandidates?.[id] === candidate, "native candidate provenance is immutable");
  for (const review of before.reviews ?? []) {
    const next = after.reviews?.find(item => item.id === review.id);
    ensure(next && next.candidateId === review.candidateId && next.packetPath === review.packetPath && next.requestedAt === review.requestedAt, "review request cannot disappear or change target");
    for (const key of ["reviewerId", "reviewerSessionId", "reviewerModel", "finishedAt", "verdict", "findings", "checks"] as const) if (review[key] !== undefined) ensure(JSON.stringify(review[key]) === JSON.stringify(next[key]), "native reviewer identity/result is immutable");
  }
}
