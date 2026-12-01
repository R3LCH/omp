import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeTestIdentifier, assessVerificationReadiness, runnerCommand, verificationGuide } from "../verification.ts";
import { createContract, requestSource, sourceReference } from "../contracts.ts";
import { sealCandidate } from "../candidate.ts";
import type { TaskRecord, Requirement } from "../types.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(): TaskRecord {
  const root = mkdtempSync(join(tmpdir(), "omp-readiness-")); roots.push(root);
  writeFileSync(join(root, "source.ts"), "export const result = 1;");
  const requirement: Requirement = { id: "A", text: "Consumer sees result", owner: "Main", state: "pending", verification: "test", paths: ["source.ts"], links: [], evidence: [] };
  return { version: 1, id: "task", revision: 0, root, ownerSessionId: "owner", status: "active", intent: "Consumer result", nonGoals: [], requirements: [requirement], principles: [], decisions: [], findings: [], receipts: [], deadEnds: [], nextAction: "Implement", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", contract: createContract([requirement], [sourceReference(requestSource("owner", "entry", "Consumer sees result", "user_message"))]) };
}

test("structured identities preserve exact runner suite and name including empty suite", () => {
  expect(normalizeTestIdentifier({ suite: "", name: "customer result" })).toBe('["","customer result"]');
  expect(normalizeTestIdentifier(' [ "suite", "customer result" ] ')).toBe(normalizeTestIdentifier({ suite: "suite", name: "customer result" }));
  for (const input of ["not json", '["only"]', '["suite", " "]', '[1,"name"]']) expect(() => normalizeTestIdentifier(input)).toThrow();
});

test("acceptance prerequisites are actionable before execution and stale seals are rejected", () => {
  const task = fixture();
  expect(assessVerificationReadiness(task).map(i => i.operation)).toEqual(["behavior", "impact", "seal"]);
  task.contract!.behaviors = [{ requirementId: "A", revision: 1, surface: "none", journey: "Consumer sees result", assertions: [{ id: "result", kind: "test", description: "Calculated result is correct", testId: '["consumer","result"]' }], states: [] }];
  task.contract!.impacts = [{ requirementId: "A", revision: 1, scope: "local", reason: "Single calculation module", stages: [], contracts: [], lifecycle: [] }];
  sealCandidate(task);
  expect(assessVerificationReadiness(task)).toEqual([]);
  writeFileSync(join(task.root, "source.ts"), "export const result = 2;");
  expect(assessVerificationReadiness(task).map(i => i.operation)).toEqual(["seal"]);
  task.contract!.behaviors![0].revision = 0;
  expect(assessVerificationReadiness(task).some(i => i.operation === "behavior")).toBe(true);
});

test("runner adapter delegates reports to real installed runners and quotes filters literally", () => {
  const path = "tests/consumer's test.ts; echo forged";
  const command = runnerCommand("bun", [path]);
  expect(command).toBe("bun test --reporter=junit --reporter-outfile {{report}} 'tests/consumer'\\''s test.ts; echo forged'");
  expect(runnerCommand("node")).toContain("--test-reporter-destination={{report}}");
  expect(runnerCommand("pytest")).toContain("--junitxml={{report}}");
  expect(runnerCommand("playwright")).toContain("./node_modules/.bin/playwright test");
  expect(() => runnerCommand("bun", ["--reporter-outfile=forged.xml"])).toThrow();
  expect(() => runnerCommand("bun", ["{{report}}"])).toThrow();
});

test("guide distinguishes diagnostics, reports and incomplete delivery", () => {
  const guide = verificationGuide(fixture());
  expect(guide.next.map(i => i.operation)).toEqual(["behavior", "impact", "seal"]);
  expect(guide.testResults.example.runner).toEqual({ name: "bun", args: ["path/to/consumer.test.ts"] });
  expect(guide.browser.limit).toContain("not native acceptance receipts");
});
