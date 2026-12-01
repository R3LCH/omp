import { expect, test } from "bun:test";
import { maintainabilityCriteria, validateMaintainability } from "../maintainability.ts";
import { parseReviewResult } from "../candidate.ts";
import type { MaintainabilityCheck } from "../types.ts";

const accepted = { verdict: "accepted" as const, findings: [] };
const checks = (): MaintainabilityCheck[] => maintainabilityCriteria.map(item => ({ area: item.area, status: "clear", paths: ["src/api.ts"], evidence: "src/api.ts:1 uses the existing owner" }));

test("a complete source-backed checklist accepts an ordinary implementation, not a line-count score", () => {
  const entries = checks();
  entries.find(item => item.area === "proportionality")!.evidence = "src/api.ts:1-30 uses explicit existing flow; line count alone is not a defect";
  expect(() => validateMaintainability(entries, accepted, ["src"])).not.toThrow();
  expect(parseReviewResult(JSON.stringify({ ...accepted, checks: entries }), ["src"], true).checks).toEqual(entries);
});

test("missing, duplicate, unknown and ungrounded checks cannot produce acceptance", () => {
  const incomplete = checks(); incomplete.pop();
  const duplicate = checks(); duplicate[1] = duplicate[0];
  const unknown = checks(); unknown[0] = { ...unknown[0], area: "invented" as typeof unknown[0]["area"] };
  const outside = checks(); outside[0].paths = ["other/private.ts"];
  const empty = checks(); empty[0].paths = [];
  for (const value of [incomplete, duplicate, unknown, outside, empty]) expect(() => validateMaintainability(value, accepted, ["src"])).toThrow();
  expect(() => parseReviewResult(JSON.stringify(accepted), ["src"], true)).toThrow();
  expect(parseReviewResult(JSON.stringify(accepted), ["src"], false).verdict).toBe("accepted");
});

test("findings need matching grounded repair and cannot be accepted", () => {
  const entries = checks(); entries[0].status = "finding";
  const finding = { path: "src/api.ts", issue: "Duplicate owner", evidence: "src/api.ts:1 and 3", simplification: "Use the existing owner" };
  expect(() => validateMaintainability(entries, accepted, ["src"])).toThrow();
  expect(() => validateMaintainability(entries, { verdict: "changes_required", findings: [] }, ["src"])).toThrow();
  expect(() => validateMaintainability(entries, { verdict: "changes_required", findings: [finding] }, ["src"])).not.toThrow();
});
