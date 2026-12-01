import type { TaskRecord } from "./types.ts";
import { receiptFresh } from "./evidence.ts";
import { behaviorDigest } from "./behavior.ts";

export interface RepairPlan {
  contractRevision: number;
  findingIds: string[];
  symptom: string;
  cause: string;
  evidence: string[];
  change: string;
  preserves: string[];
  checks: Array<{ requirementId: string; assertionIds: string[] }>;
}

/** Plans bind the proposed cause to actual acceptance, not an editable replacement for it. */
export function repairPlanProblems(task: TaskRecord, plan = task.repairPlan): string[] {
  const findings = task.findings.filter(f => f.state === "open" && f.relation === "causal" && (f.kind === "reported" || f.kind === "confirmed"));
  if (!findings.length && !plan) return [];
  if (!plan) return ["Record repair_plan before mutation: symptom, observed cause/evidence, proposed change, preserved content and acceptance assertions."];
  const problems: string[] = [];
  if (plan.contractRevision !== task.contract?.revision) problems.push("repair_plan is stale; bind it to the current contract revision.");
  for (const key of ["symptom", "cause", "change"] as const) if (!plan[key]?.trim()) problems.push(`repair_plan needs ${key}.`);
  if (!plan.evidence?.length || plan.evidence.some(e => !e.trim())) problems.push("repair_plan needs observed evidence, not only a hypothesized cause.");
  if (!plan.preserves?.length || plan.preserves.some(e => !e.trim())) problems.push("repair_plan must name content/state that the fix preserves.");
  for (const f of findings) if (!plan.findingIds.includes(f.id)) problems.push(`repair_plan does not cover causal finding ${f.id}.`);
  for (const id of plan.findingIds) if (!task.findings.some(f => f.id === id)) problems.push(`Unknown repair finding ${id}.`);
  for (const requirement of task.requirements) {
    const check = plan.checks.find(c => c.requirementId === requirement.id);
    const behavior = task.contract?.behaviors?.find(b => b.requirementId === requirement.id);
    if (!check?.assertionIds.length || !behavior || check.assertionIds.some(id => !behavior.assertions.some(a => a.id === id))) problems.push(`repair_plan needs planned observable assertions for ${requirement.id}; record behavior first.`);
  }
  return problems;
}

/** Independent dimensions: reported deployment never becomes formal acceptance. */
export function deliveryStatus(task: TaskRecord) {
  const passed = task.receipts.filter(r => r.outcome === "passed" && receiptFresh(r));
  const behavior = task.contract?.behaviorEvidence ?? [];
  return {
    implementation: task.requirements.every(r => r.state !== "pending") ? "recorded" : "pending",
    execution: { currentPassedReceipts: passed.map(r => r.id) },
    browser: { recordedEvidence: behavior.filter(e => {
      const plan = task.contract?.behaviors?.find(p => p.requirementId === e.requirementId);
      return e.kind === "browser" && !e.incompleteReason && e.assertions.length > 0 && plan && plan.revision === e.revision && behaviorDigest(plan) === e.planDigest && passed.some(r => r.id === e.receiptId);
    }).map(e => ({ receiptId: e.receiptId, requirementId: e.requirementId, assertions: e.assertions })) },
    deployment: task.deployments ?? [],
    acceptance: task.status === "complete" ? "complete" : "incomplete",
    taskStatus: task.status,
  };
}
