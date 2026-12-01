import type { MaintainabilityArea, MaintainabilityCheck, ReviewAssessment } from "./types.ts";
import { impactPath } from "./impact.ts";

/** Source-backed review questions, not arbitrary line-count or complexity scores. */
export const maintainabilityCriteria: ReadonlyArray<{ area: MaintainabilityArea; question: string }> = [
  { area: "duplication", question: "Does the candidate duplicate an existing algorithm, convention or control plane? Cite both owners and propose reuse where it preserves the contract." },
  { area: "state_ownership", question: "Is authoritative state still owned once? Trace persistence, restart and consumers; flag a new parallel cache/store that can diverge." },
  { area: "dependency_surface", question: "Are new dependencies, configuration, exported APIs and schemas necessary for the original request, with every actual consumer accounted for? Prefer the existing supported mechanism." },
  { area: "error_handling", question: "Do failures remain observable and recoverable? Flag catch-and-success, suppressed errors, invented defaults or fake fallbacks that hide a failed user operation." },
  { area: "migration_cleanup", question: "Are superseded branches, callers and accidental compatibility shims removed? Preserve explicitly required legacy data readability; do not confuse that obligation with a stale migration shim." },
  { area: "test_integrity", question: "Do changed tests prove consumer behavior and preserve meaningful old checks? Identify removed/skipped/weakened assertions and tests pinned to wording, wiring or incidental defaults." },
  { area: "proportionality", question: "Is there concrete avoidable complexity, copying or allocation compared with an existing simpler design? A line count alone is never a defect." },
];

export function validateMaintainability(value: unknown, assessment: Pick<ReviewAssessment, "verdict" | "findings">, allowedPaths: string[]): asserts value is MaintainabilityCheck[] {
  function ensure(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(`Invalid maintainability review: ${message}`); }
  ensure(Array.isArray(value), "provide the complete source-backed checklist");
  const seen = new Set<string>();
  for (const item of value) {
    ensure(item !== null && typeof item === "object" && !Array.isArray(item), "invalid checklist entry");
    const check = item as Record<string, unknown>;
    ensure(Object.keys(check).every(key => ["area", "status", "paths", "evidence"].includes(key)), "unknown checklist field");
    ensure(typeof check.area === "string" && maintainabilityCriteria.some(item => item.area === check.area) && !seen.has(check.area), "unknown or duplicate review area");
    seen.add(check.area);
    ensure(["clear", "finding", "not_applicable"].includes(String(check.status)), "invalid check status");
    ensure(typeof check.evidence === "string" && !!check.evidence.trim() && Array.isArray(check.paths), "checks require concrete source evidence or an inapplicability rationale");
    const paths = check.paths;
    for (const target of check.paths) {
      impactPath(target);
      ensure(allowedPaths.some(allowed => target === allowed || target.startsWith(`${allowed}/`)), "check evidence outside the sealed candidate");
    }
    if (check.status !== "not_applicable") ensure(check.paths.length > 0, "applicable checks need actual candidate paths");
    if (check.status === "finding") {
      ensure(assessment.verdict !== "accepted" && assessment.findings.some(finding => paths.includes(finding.path)), "a detected problem needs a corresponding concrete repair finding and cannot be accepted");
    }
  }
  ensure(seen.size === maintainabilityCriteria.length, "every review area must be assessed or explicitly inapplicable");
}
