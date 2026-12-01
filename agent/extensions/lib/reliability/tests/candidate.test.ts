import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateProblems, parseReviewResult, sealCandidate } from "../candidate.ts";
import { createContract, requestSource, sourceReference } from "../contracts.ts";
import type { Receipt, Requirement, TaskRecord } from "../types.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-candidate-"))); roots.push(root);
  writeFileSync(join(root, "source.ts"), "export const value = 1;\n");
  writeFileSync(join(root, "consumer.ts"), "import { value } from './source';\n");
  writeFileSync(join(root, "unrelated.ts"), "leave alone\n");
  const requirement: Requirement = { id: "A", text: "Consumer observes value", owner: "owner", state: "verified", verification: "test", paths: ["source.ts"], links: [{ id: "consumer", description: "Consumer", paths: ["consumer.ts"], state: "verified", evidence: ["proof"] }], evidence: ["proof"] };
  const source = requestSource("session", "entry", "Preserve consumer", "user_message");
  const task: TaskRecord = { version: 1, id: "task", revision: 0, root, ownerSessionId: "session", status: "active", intent: "Preserve", nonGoals: [], requirements: [requirement], principles: [], decisions: [], findings: [], receipts: [], deadEnds: [], nextAction: "Verify", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", contract: createContract([requirement], [sourceReference(source)]) };
  return { root, task };
}
function proof(task: TaskRecord, sessionId = "session", outcome: Receipt["outcome"] = "passed") {
  const candidate = task.contract!.candidates!.at(-1)!;
  task.receipts.push({ id: "proof", toolCallId: "call", sessionId, command: "bun test", cwd: task.root, kind: "test", outcome, exitCode: outcome === "passed" ? 0 : 1, summary: outcome, startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z", before: candidate.snapshot, after: candidate.snapshot, outputPath: join(task.root, "proof") });
  task.contract!.receiptCandidates!["proof"] = candidate.id;
}

test("sealing includes consumer inputs and reuses only the unchanged candidate", () => {
  const { root, task } = fixture();
  expect(candidateProblems(task)[0]).toContain("seal");
  const first = sealCandidate(task);
  expect(first.snapshot.paths).toContain("consumer.ts");
  expect(sealCandidate(task).id).toBe(first.id);
  proof(task);
  expect(candidateProblems(task)).toEqual([]);
  writeFileSync(join(root, "unrelated.ts"), "unrelated change\n");
  expect(sealCandidate(task).id).toBe(first.id);
  expect(candidateProblems(task)).toEqual([]);
  writeFileSync(join(root, "consumer.ts"), "export const broken = true;\n");
  expect(candidateProblems(task)[0]).toContain("changed");
  const second = sealCandidate(task);
  expect(second.id).not.toBe(first.id);
  expect(candidateProblems(task).some(item => item.includes("owner"))).toBe(true);
});

test.each([ ["worker", "passed"], ["session", "failed"], ["session", "incomplete"] ] as const)("%s %s evidence cannot replace the owner's passing integrated check", (session, outcome) => {
  const { task } = fixture(); sealCandidate(task); proof(task, session, outcome);
  expect(candidateProblems(task).some(item => item.includes("owner"))).toBe(true);
});

test("review output rejects malformed, out-of-scope and contradictory acceptance", () => {
  expect(parseReviewResult('{"verdict":"accepted","findings":[]}', ["source.ts"]).verdict).toBe("accepted");
  for (const result of ["not json", '{"verdict":"accepted","findings":[{"path":"source.ts","issue":"broken","evidence":"line 1","simplification":"repair"}]}', '{"verdict":"changes_required","findings":[{"path":"unrelated.ts","issue":"broken","evidence":"line 1","simplification":"repair"}]}']) expect(() => parseReviewResult(result, ["source.ts"])).toThrow();
});
