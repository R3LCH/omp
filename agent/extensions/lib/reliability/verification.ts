import type { TaskRecord } from "./types.ts";
import { candidateCurrent } from "./candidate.ts";
import { contractRevisions } from "./contracts.ts";

export interface TestIdentifier { suite: string; name: string }

/** Input convenience only; persisted identities remain compatible with existing runner reports. */
export function normalizeTestIdentifier(input: string | TestIdentifier): string {
  let pair: unknown = input;
  if (typeof input === "string") {
    try { pair = JSON.parse(input); }
    catch { throw new Error('testId must be {suite:"actual runner suite",name:"actual test name"}; use harness report to discover identities. Do not invent or hand-fill XML.'); }
  } else if (input && typeof input === "object") pair = [input.suite, input.name];
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string" || !pair[1].trim()) throw new Error("testId needs a suite string (empty is valid) and a nonempty test name.");
  return JSON.stringify(pair);
}

export interface VerificationIssue {
  requirementId?: string;
  operation: "behavior" | "impact" | "seal" | "resume";
  problem: string;
}

/** Prerequisites, not completion problems: a check must not require evidence it is about to collect. */
export function assessVerificationReadiness(task: TaskRecord, ids = task.requirements.map(r => r.id)): VerificationIssue[] {
  const issues: VerificationIssue[] = [];
  if (task.status !== "active") issues.push({ operation: "resume", problem: "Resume paused work before collecting acceptance evidence." });
  const contract = task.contract;
  if (!contract) return issues;
  const revisions = contractRevisions(contract);
  for (const id of ids) {
    if (contract.behaviorRequired && !contract.behaviors?.some(b => b.requirementId === id && b.revision === revisions[id])) issues.push({ requirementId: id, operation: "behavior", problem: "Record the observable consumer result and how it will be exercised." });
    if (contract.impactRequired && !contract.impacts?.some(i => i.requirementId === id && i.revision === revisions[id])) issues.push({ requirementId: id, operation: "impact", problem: "Assess local/cross-component/public impact before acceptance verification." });
  }
  const candidate = contract.candidates?.at(-1);
  if (contract.candidateRequired && (!candidate || !candidateCurrent(task, candidate))) issues.push({ operation: "seal", problem: "Seal the current assembled source before acceptance verification; edits invalidate the seal." });
  return issues;
}

export type Runner = "bun" | "node" | "pytest" | "playwright";
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Let installed runners generate artifacts. Never generate successful test results ourselves. */
export function runnerCommand(runner: Runner, args: string[] = []): string {
  if (args.some(a => a.includes("{{report}}") || /^(?:--reporter|--junit|--test-reporter)/.test(a))) throw new Error("The runner adapter owns report flags. Supply only test paths, filters and normal runner arguments.");
  const tail = args.map(quote).join(" ");
  switch (runner) {
    case "bun": return `bun test --reporter=junit --reporter-outfile {{report}}${tail ? ` ${tail}` : ""}`;
    case "node": return `node --test --test-reporter=junit --test-reporter-destination={{report}}${tail ? ` ${tail}` : ""}`;
    case "pytest": return `python -m pytest --junitxml={{report}}${tail ? ` ${tail}` : ""}`;
    case "playwright": return `PLAYWRIGHT_JUNIT_OUTPUT_FILE={{report}} ./node_modules/.bin/playwright test --reporter=junit${tail ? ` ${tail}` : ""}`;
  }
}

export function verificationGuide(task?: TaskRecord) {
  return {
    taskId: task?.id,
    contractRevision: task?.contract?.revision,
    mode: "Exploration is unrestricted read-only work. Build/typecheck/diagnosis checks do not require JUnit or a seal. Acceptance checks use current plans, impact and a sealed candidate.",
    next: task ? assessVerificationReadiness(task) : [{ operation: "start", problem: "Record approved intent, acceptance items and source/test paths before changing files." }],
    workflow: ["start → read principles → baseline (or concrete inapplicability)", "behavior + impact → implement → seal → check → execute exact native bash → associate receipt with update → finish"],
    testResults: {
      explanation: "JUnit is a test-runner result format, not a testing framework and not a form to fill. Use check runner:{name,args}; the installed runner writes the report. Existing exact commands remain supported.",
      example: { op: "check", runner: { name: "bun", args: ["path/to/consumer.test.ts"] }, evidenceType: "test", claims: [{ requirementId: "AC-1", assertions: ["consumer-result"] }] },
      discover: "Run a real diagnostic test check, then report receiptId to discover exact {suite,name} identities before recording behavior. A diagnostic receipt is not acceptance proof.",
      alternatives: "Command/CLI/external observations do not need JUnit. Select the real surface; do not mislabel browser behavior as a command to avoid artifacts.",
    },
    browser: {
      native: { op: "browser", scenario: { url: "http://127.0.0.1:4173/", viewports: [{ width: 390, height: 844 }], steps: [{ kind: "visible", id: "summary-visible", selector: "#summary" }] }, claims: [{ requirementId: "AC-1", assertions: ["summary-visible"] }] },
      nativeSetup: "Use a disposable loopback fixture and a sealed candidate. The planned testId is {suite:'harness-browser',name:'summary-visible'}. The browser operation captures real viewport PNGs and writes its own receipt; no XML or author-supplied success.",
      runner: "Existing Playwright test runner (installed project version); runner:{name:'playwright',args:['tests/feature.spec.ts']}. No automatic dependency installation.",
      states: "Primary and success require actual browser proof. Add loading/error/recovery/keyboard/responsive when relevant; do not create six meaningless inapplicability entries for a static layout change.",
      artifacts: ["Annotate the tested URL with testInfo.annotations.push({type:'url',description:testedUrl}); set Playwright JUnit embedAnnotationsAsProperties:true.", "Take fresh PNGs with page.screenshot({path}); console.log('[[ATTACHMENT|' + absolutePath + ']]') in the actual test so the native reporter records each image.", "A keyboard assertion annotates input=keyboard; responsive assertions record screenshots at two viewport widths. Keep screenshot output outside watched source paths, but inside the task root."],
      limit: "Interactive eval/browser observations are useful diagnostics but are not native acceptance receipts. Never synthesize report XML/JSON to turn them into one.",
    },
    guardrails: ["A repair plan names observed cause, preserved data and acceptance assertions; it is not authorization to edit product data.", "Known state/report tampering and remote data mutations are blocked at tool entry. Operator approvals are exact and single-use, with no wall-clock expiration; genuine task/context changes, cleanup/restart and use invalidate them, but pause/resume metadata alone does not.", "Pause is incomplete, never a substitute for finish. Do not claim verified/deployed from plans, prose or a build alone."],
    scopedExecution: "Use execute {command,cwd,writable} for offline code-driven edits. Pick a common task root and declare source directories in acceptance; undeclared paths remain out of scope. Linux Bubblewrap and seccomp are required. Omit writable for diagnostics.",
    strictMode: "Operator starts OMP with OMP_HARNESS_STRICT=1. Use coverage_review phase:intake before mutations and phase:completion after sealed checks are associated. Spawn only the returned fresh read-only harness-reviewer request; report its findings and correct the original contract, not the verdict.",
    limits: "Tool-level best-effort checks, not an OS sandbox. Arbitrary programs, dynamic shell/eval and dishonest test implementations require external sandbox/review for stronger isolation.",
  };
}
