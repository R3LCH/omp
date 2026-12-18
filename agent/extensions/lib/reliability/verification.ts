import type { TaskRecord } from "./types.ts";
import { candidateCurrent, candidateProblems, candidateReviewReasons } from "./candidate.ts";
import { contractRevisions } from "./contracts.ts";
import { resolve, sep } from "node:path";
import { receiptFresh } from "./evidence.ts";

export interface TestIdentifier { suite: string; name: string }

/** Input convenience only; persisted identities remain compatible with existing runner reports. */
export function normalizeTestIdentifier(input: string | TestIdentifier): string {
  let pair: unknown = input;
  if (typeof input === "string") {
    try { pair = JSON.parse(input); }
    catch { throw new Error('testId must be {suite:"runner suite",name:"test name"} or an encoded [suite,name] pair. New tests may declare planned identities before execution; use harness report to discover existing identities. A plan is not evidence; never invent runner XML.'); }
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
  // Completion obligations are visible early, but must never become prerequisites
  // for running the very check that will collect their evidence.
  const completion: Array<{ requirementId?: string; operation: "check" | "update" | "review"; problem: string }> = [];
  if (task?.contract) {
    const candidate = task.contract.candidates?.at(-1);
    for (const requirement of task.requirements) {
      const primary = task.receipts.filter(receipt => receipt.kind === requirement.verification &&
        receipt.outcome === "passed" && receipt.exitCode === 0 && receiptFresh(receipt) &&
        (!task.contract!.candidateRequired || candidate && task.contract!.receiptCandidates?.[receipt.id] === candidate.id) &&
        requirement.paths.every(entry => receipt.before.paths.some(watched => {
          const target = resolve(task.root, entry), source = resolve(receipt.before.root, watched);
          return target === source || target.startsWith(source + sep);
        })));
      if (!primary.some(receipt => requirement.evidence.includes(receipt.id))) completion.push({
        requirementId: requirement.id, operation: primary.length ? "update" : "check",
        problem: primary.length
          ? `Associate applicable primary ${requirement.verification} evidence: ${primary.map(receipt => receipt.id).join(", ")}.`
          : `Completion requires a current primary ${requirement.verification} receipt, even when supplemental behavioral observations pass.`,
      });
      const impact = task.contract.impacts?.find(item => item.requirementId === requirement.id);
      for (const stage of impact?.stages ?? []) {
        if (!stage.path || stage.notApplicableReason) continue;
        const link = requirement.links.find(item => item.id === stage.linkId);
        if (!link?.paths.includes(stage.path)) completion.push({ requirementId: requirement.id, operation: "update",
          problem: `${stage.role} stage ${stage.path} needs coverage in integration link ${stage.linkId ?? "(missing)"}. Include the actual consumer path before associating its proof.` });
      }
    }
    const reasons = candidateReviewReasons(task);
    if ((!candidate || !candidateCurrent(task, candidate)) && reasons.length) completion.push({ operation: "review",
      problem: `After sealing and integrated verification, independent restricted acceptance review is required: ${reasons.join("; ")}. Inline-only work cannot self-certify this review.` });
    else for (const problem of candidateProblems(task).filter(item => item.includes("review required"))) {
      completion.push({ operation: "review", problem: `${problem}. Inline-only work cannot self-certify this review.` });
    }
  }
  return {
    taskId: task?.id,
    contractRevision: task?.contract?.revision,
    mode: "Exploration is unrestricted read-only work. Build/typecheck/diagnosis checks do not require JUnit or a seal. Acceptance checks use current plans, impact and a sealed candidate.",
    next: task ? assessVerificationReadiness(task) : [{ operation: "start", problem: "Record approved intent, acceptance items and source/test paths before changing files." }],
    completion,
    workflow: ["start → read principles → baseline (or concrete inapplicability)", "behavior + impact (+ repair_plan for causal repairs) → implement → seal → check → execute exact native bash → associate receipt with update → finish"],
    testResults: {
      explanation: "JUnit is a test-runner result format, not a testing framework and not a form to fill. Use check runner:{name,args}; the installed runner writes the report. Existing exact commands remain supported.",
      example: { op: "check", runner: { name: "bun", args: ["path/to/consumer.test.ts"] }, evidenceType: "test", claims: [{ requirementId: "AC-1", assertions: ["consumer-result"] }] },
      planning: "For a new test, declare the intended exact {suite,name} in behavior before creating its file or running it, then bind repair_plan to its assertion IDs. No prior report is required for planning. Implement the test with that identity; only a completed native run with matching results and required artifacts can prove acceptance.",
      discover: "For existing tests whose identities are unknown, run a real diagnostic test check, then use report receiptId to discover {suite,name}. This is optional discovery, not a prerequisite for planning new tests. A diagnostic receipt is not acceptance proof.",
      alternatives: "Command/CLI/external observations do not need JUnit. Select the real surface; do not mislabel browser behavior as a command to avoid artifacts.",
    },
    testEnvironments: {
      begin: { op: "environment", testEnvironment: { action: "begin", kind: "docker" } },
      startup: "Before startup, persist a lease and apply its issued dockerLabel, composeProject (-p), or OMP_HARNESS_TEST_ENV marker. For processes, start a new session/group and track its leader PID before verification. Never adopt existing services by name.",
      track: { op: "environment", testEnvironment: { action: "track", id: "<issued-process-lease>", pid: 12345 } },
      cleanup: { op: "environment", testEnvironment: { action: "cleanup", id: "<issued-lease>" } },
      lifecycle: "The next finite check attaches the current owner's leases without wrapping its native runner. Success/failure/cancellation, pause, finish and session shutdown stop only issued resources; background starts do not. Cleanup errors remain durable and block completion, independently of genuine test results. Foreign services, containers, volumes and images are preserved.",
      limits: "Selected local Docker Unix daemon only. Process groups require Linux 6.9+ pidfd group signaling and libc; missing support fails explicitly. This is cooperative ownership, not hostile-program attribution or an uncatchable SIGKILL/power-loss guarantee; durable records support explicit recovery.",
    },
    browser: {
      native: { op: "browser", scenario: { url: "http://127.0.0.1:4173/", viewports: [{ width: 390, height: 844 }], steps: [{ kind: "visible", id: "summary-visible", selector: "#summary" }] }, claims: [{ requirementId: "AC-1", assertions: ["summary-visible"] }] },
      nativeSetup: "Use a disposable loopback fixture and a sealed candidate. The planned testId is {suite:'harness-browser',name:'summary-visible'}. The browser operation captures real viewport PNGs and writes its own receipt; no XML or author-supplied success.",
      runner: "Existing Playwright test runner (installed project version); runner:{name:'playwright',args:['tests/feature.spec.ts']}. No automatic dependency installation.",
      states: "Primary and success require actual browser proof. Add loading/error/recovery/keyboard/responsive when relevant; do not create six meaningless inapplicability entries for a static layout change.",
      artifacts: ["Annotate the tested URL with testInfo.annotations.push({type:'url',description:testedUrl}); set Playwright JUnit embedAnnotationsAsProperties:true.", "Take fresh PNGs with page.screenshot({path}); console.log('[[ATTACHMENT|' + absolutePath + ']]') in the actual test so the native reporter records each image.", "A keyboard assertion annotates input=keyboard; responsive assertions record screenshots at two viewport widths. Keep screenshot output outside watched source paths, but inside the task root."],
      limit: "Interactive eval/browser observations are useful diagnostics but are not native acceptance receipts. Never synthesize report XML/JSON to turn them into one.",
    },
    guardrails: ["A repair plan names observed cause, preserved data and acceptance assertions; it is not authorization to edit product data.", "Known state/report tampering is blocked at tool entry. Eligible mutation requests use exact, single-use operator approval by default. Interactive /approveall toggles broad session approval; /harnessapprove can set a reviewed condition. Neither waives hard denials or strict execution boundaries. /approveall review keeps exact batch approval.", "Pause is incomplete, never a substitute for finish. Do not claim verified/deployed from plans, prose or a build alone."],
    scopedExecution: "Use execute {command,cwd,writable} for offline code-driven edits. Pick a common task root and declare source directories in acceptance; undeclared paths remain out of scope. Linux Bubblewrap and seccomp are required. Omit writable for diagnostics.",
    strictMode: "Operator starts OMP with OMP_HARNESS_STRICT=1. Use coverage_review phase:intake before mutations and phase:completion after sealed checks are associated. Spawn only the returned fresh read-only harness-reviewer request; report its findings and correct the original contract, not the verdict.",
    limits: "Tool-level best-effort checks, not an OS sandbox. Arbitrary programs, dynamic shell/eval and dishonest test implementations require external sandbox/review for stronger isolation.",
  };
}
