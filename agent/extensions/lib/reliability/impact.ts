import * as path from "node:path";
import type { NavigationObservation, Requirement, RequirementImpact, TaskRecord } from "./types.ts";

const roles = ["entry", "application", "state", "consumer", "surface"] as const;
const lifecycleKinds = ["initialization", "restart", "cancellation", "cleanup", "migration"];
function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Invalid impact contract: ${message}`);
}
function nonblank(value: unknown): value is string { return typeof value === "string" && !!value.trim(); }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function fields(value: Record<string, unknown>, allowed: string[]): void {
  ensure(Object.keys(value).every(key => allowed.includes(key)), "unknown field");
}
export function impactPath(value: unknown): asserts value is string {
  ensure(nonblank(value) && !path.isAbsolute(value) && value !== ".." && !value.startsWith("../") && path.posix.normalize(value) === value && !value.includes("\\"), "expected a normalized root-relative path");
}

/** Structural validation only. Native provenance is supplied by the runtime, never this schema. */
export function validateImpact(value: unknown, requirement: Requirement): asserts value is RequirementImpact {
  ensure(record(value), "expected an object");
  fields(value, ["requirementId", "revision", "scope", "reason", "stages", "contracts", "lifecycle"]);
  ensure(value.requirementId === requirement.id && Number.isSafeInteger(value.revision) && Number(value.revision) > 0, "requirement identity/revision");
  ensure(["local", "cross_component", "public_contract"].includes(String(value.scope)) && nonblank(value.reason), "scope and evidence-based rationale required");
  ensure(Array.isArray(value.stages) && Array.isArray(value.contracts) && Array.isArray(value.lifecycle), "stages, contracts and lifecycle must be arrays");
  const links = new Set(requirement.links.map(item => item.id));
  const seen = new Set<string>();
  for (const stage of value.stages) {
    ensure(record(stage), "invalid feature stage");
    fields(stage, ["role", "path", "linkId", "notApplicableReason"]);
    ensure(roles.includes(stage.role as typeof roles[number]) && !seen.has(String(stage.role)), "unknown/duplicate feature role");
    seen.add(String(stage.role));
    if (nonblank(stage.notApplicableReason)) ensure(stage.path === undefined && stage.linkId === undefined, "an inapplicable stage cannot also cite implementation");
    else { impactPath(stage.path); ensure(nonblank(stage.linkId) && links.has(stage.linkId), "feature stage must cite an existing integration link"); }
  }
  if (value.scope !== "local") ensure(roles.every(role => seen.has(role)), "cross-component paths must account for entry, application, state, consumer and surface");
  if (value.scope === "local") ensure(value.contracts.length === 0, "changed public contracts cannot be classified local");
  if (value.scope === "public_contract") ensure(value.contracts.length > 0, "public changes need changed-contract consumer analysis");
  const contractIds = new Set<string>();
  for (const contract of value.contracts) {
    ensure(record(contract), "invalid public contract");
    fields(contract, ["id", "file", "symbol", "navigationId", "consumers"]);
    ensure(nonblank(contract.id) && !contractIds.has(contract.id) && nonblank(contract.symbol) && nonblank(contract.navigationId), "contract identity and native navigation required");
    contractIds.add(contract.id); impactPath(contract.file);
    ensure(Array.isArray(contract.consumers), "consumer dispositions required");
    const consumers = new Set<string>();
    for (const consumer of contract.consumers) {
      ensure(record(consumer), "invalid consumer"); fields(consumer, ["path", "disposition", "linkId", "reason"]);
      impactPath(consumer.path); ensure(!consumers.has(consumer.path), "duplicate consumer"); consumers.add(consumer.path);
      ensure(consumer.disposition === "migrated" || consumer.disposition === "unchanged", "unknown consumer disposition");
      if (consumer.disposition === "migrated") ensure(nonblank(consumer.linkId) && links.has(consumer.linkId), "migrated consumer needs an integration link");
      else ensure(nonblank(consumer.reason), "unchanged consumer needs a compatibility rationale");
    }
  }
  const lifecycle = new Set<string>();
  for (const obligation of value.lifecycle) {
    ensure(record(obligation), "invalid lifecycle obligation"); fields(obligation, ["kind", "linkId"]);
    ensure(lifecycleKinds.includes(String(obligation.kind)) && !lifecycle.has(String(obligation.kind)) && nonblank(obligation.linkId) && links.has(obligation.linkId), "lifecycle obligation needs a unique kind and integration link");
    lifecycle.add(String(obligation.kind));
  }
}

export function validateNavigation(value: unknown): asserts value is NavigationObservation {
  ensure(record(value), "invalid native navigation observation");
  fields(value, ["id", "toolCallId", "sessionId", "file", "symbol", "action", "status", "paths", "snapshot", "outputPath", "reason"]);
  for (const key of ["id", "toolCallId", "sessionId", "file", "symbol", "outputPath"]) ensure(nonblank(value[key]), `navigation ${key} required`);
  impactPath(value.file);
  ensure(["references", "rename", "rename_file"].includes(String(value.action)) && ["complete", "incomplete"].includes(String(value.status)), "navigation action/status");
  ensure(Array.isArray(value.paths), "navigation paths required");
  for (const target of value.paths) impactPath(target);
  ensure(new Set(value.paths).size === value.paths.length, "duplicate navigation paths");
  if (value.status === "incomplete") ensure(nonblank(value.reason), "incomplete analysis needs a reason");
  ensure(record(value.snapshot) && nonblank(value.snapshot.root) && path.isAbsolute(value.snapshot.root) && nonblank(value.snapshot.digest) && Array.isArray(value.snapshot.paths) && value.snapshot.paths.every(nonblank) && Number.isSafeInteger(value.snapshot.files) && Number(value.snapshot.files) >= 0, "navigation snapshot invalid");
}

export function impactProblems(task: TaskRecord): string[] {
  const control = task.contract;
  if (!control) return [];
  const problems: string[] = [];
  const revisions = new Map(control.history.map(item => [item.id, item.revision]));
  for (const requirement of task.requirements) {
    const impact = control.impacts?.find(item => item.requirementId === requirement.id);
    if (!impact) { if (control.impactRequired) problems.push(`${requirement.id}: assess local/cross-component/public impact before completion`); continue; }
    if (impact.revision !== revisions.get(requirement.id)) { problems.push(`${requirement.id}: impact assessment predates the current acceptance revision`); continue; }
    const linkFor = (id: string | undefined) => requirement.links.find(item => item.id === id);
    for (const stage of impact.stages) {
      if (stage.notApplicableReason) continue;
      const link = linkFor(stage.linkId);
      if (link?.state !== "verified" || !link.paths.includes(stage.path!)) problems.push(`${requirement.id}: ${stage.role} stage needs verified integration proof covering ${stage.path}`);
    }
    for (const contract of impact.contracts) {
      const observation = control.navigation?.find(item => item.id === contract.navigationId);
      if (!observation || observation.status !== "complete" || observation.file !== contract.file || observation.symbol !== contract.symbol) {
        problems.push(`${requirement.id}: ${contract.id} has missing, incomplete or mismatched native consumer analysis`); continue;
      }
      const consumers = new Map(contract.consumers.map(item => [item.path, item]));
      for (const target of observation.paths) {
        if (target === contract.file) continue;
        if (!consumers.has(target)) problems.push(`${requirement.id}: ${contract.id} has no disposition for native consumer ${target}`);
      }
      for (const consumer of contract.consumers) {
        if (consumer.disposition === "migrated") {
          const link = linkFor(consumer.linkId);
          if (link?.state !== "verified" || !link.paths.includes(consumer.path)) problems.push(`${requirement.id}: migrated consumer ${consumer.path} needs verified integration proof`);
        }
      }
    }
    for (const obligation of impact.lifecycle) if (linkFor(obligation.linkId)?.state !== "verified") problems.push(`${requirement.id}: ${obligation.kind} lifecycle integration is not verified`);
  }
  return problems;
}

/** Native rendered format v18: count must agree; unknown/truncated layouts remain incomplete. */
export function parseReferencePaths(output: string, cwd: string, root: string): { paths: string[]; reason?: string } {
  const header = /^Found (\d+) reference\(s\):\r?\n/.exec(output);
  if (!header || Number(header[1]) === 0) return { paths: [], reason: "Native reference output is unavailable, empty or unsupported; zero references is not proof of no consumers." };
  const matches = [...output.matchAll(/^  (\S[^\r\n]*?):\d+:\d+\s*$/gm)];
  if (matches.length !== Number(header[1])) return { paths: [], reason: "Native reference count does not match the complete rendered locations." };
  const paths: string[] = [];
  for (const match of matches) {
    const absolute = path.resolve(cwd, match[1].startsWith("~/") ? path.join(process.env.HOME ?? "", match[1].slice(2)) : match[1]);
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return { paths: [], reason: "Native reference analysis includes consumers outside this task root; expand explicit scope." };
    paths.push(relative || ".");
  }
  return { paths: [...new Set(paths)] };
}

export function setImpact(task: TaskRecord, assessment: RequirementImpact): void {
  ensure(task.contract, "migrate legacy work before recording impact");
  const requirement = task.requirements.find(item => item.id === assessment.requirementId);
  ensure(requirement, "unknown requirement");
  validateImpact(assessment, requirement);
  const revision = task.contract.history.filter(item => item.id === requirement.id).at(-1)!.revision;
  ensure(assessment.revision === revision, "assessment must describe the current requirement revision");
  const previous = task.contract.impacts?.find(item => item.requirementId === requirement.id);
  if (previous) {
    const ranks = { local: 0, cross_component: 1, public_contract: 2 };
    ensure(ranks[assessment.scope] >= ranks[previous.scope], "impact scope cannot silently narrow");
    for (const old of previous.contracts) {
      const next = assessment.contracts.find(item => item.id === old.id);
      ensure(next, `cannot drop public contract ${old.id}`);
      for (const consumer of old.consumers) ensure(next.consumers.some(item => item.path === consumer.path), `cannot drop consumer ${consumer.path}`);
    }
    for (const old of previous.lifecycle) ensure(assessment.lifecycle.some(item => item.kind === old.kind), `cannot drop lifecycle obligation ${old.kind}`);
  }
  task.contract.impacts = [...(task.contract.impacts ?? []).filter(item => item.requirementId !== requirement.id), structuredClone(assessment)];
}

/** Conservative v18 preview adapter: unsupported resource operations require owner inspection, not guessed paths. */
export function parseRenamePaths(output: string, cwd: string, root: string, initial: string[], fileRename: boolean): { paths: string[]; reason?: string } {
  const lines = output.split(/\r?\n/).filter(line => line.trim());
  if (!/^Rename preview:(?: |$)/.test(lines[0] ?? "")) return { paths: [], reason: "Run a successful native rename preview first." };
  const targets = [...initial];
  for (const line of lines.slice(1)) {
    const edit = /^\s{2,}(.+): (\d+) edits?$/.exec(line);
    if (edit) { targets.push(edit[1]); continue; }
    if (fileRename && (/^  [^\r\n]+:$/.test(line) || line === "  No LSP edits would be applied") && line !== "  Server notes:") continue;
    return { paths: [], reason: "Preview contains unsupported operations or incomplete server analysis; do not infer its affected paths." };
  }
  if (!targets.length || !fileRename && lines.length < 2) return { paths: [], reason: "Preview established no complete affected-path set." };
  const relativePaths: string[] = [];
  for (const target of targets) {
    const absolute = path.resolve(cwd, target.startsWith("~/") ? path.join(process.env.HOME ?? "", target.slice(2)) : target);
    const relative = path.relative(root, absolute).split(path.sep).join("/") || ".";
    try { impactPath(relative); } catch { return { paths: [], reason: "Preview changes paths outside the task root." }; }
    relativePaths.push(relative);
  }
  return { paths: [...new Set(relativePaths)] };
}
