import { describe, expect, test } from "bun:test";
import type { Finding, IntegrationLink, Receipt, Requirement, TaskRecord } from "../types";
import { completionProblems, renderCapsule, triageProblems } from "../workflow";

const ROOT = "/repo";
const fresh = () => true;
const exists = () => true;

function receipt(id: string, overrides: Partial<Receipt> = {}): Receipt {
  return {
    id,
    toolCallId: `call-${id}`,
    sessionId: "session-1",
    command: `bun test ${id}`,
    cwd: ROOT,
    kind: "test",
    outcome: "passed",
    exitCode: 0,
    summary: `${id} passed`,
    startedAt: "2026-11-17T10:00:00.000Z",
    finishedAt: "2026-11-17T10:00:05.000Z",
    before: { root: ROOT, paths: ["src"], digest: "d1", files: 3 },
    after: { root: ROOT, paths: ["src"], digest: "d1", files: 3 },
    outputPath: `/tmp/out-${id}.txt`,
    ...overrides,
  };
}

function link(id: string, overrides: Partial<IntegrationLink> = {}): IntegrationLink {
  return {
    id,
    description: `observable behavior ${id}`,
    paths: ["src/ui"],
    state: "verified",
    evidence: ["RC-link"],
    ...overrides,
  };
}

function requirement(id: string, overrides: Partial<Requirement> = {}): Requirement {
  return {
    id,
    text: `requirement ${id}`,
    owner: "worker-a",
    state: "verified",
    verification: "test",
    paths: [`src/${id.toLowerCase()}/index.ts`],
    links: [link(`L-${id}`)],
    evidence: [`RC-${id}`],
    ...overrides,
  };
}

function finding(id: string, overrides: Partial<Finding> = {}): Finding {
  return {
    id,
    title: `finding ${id}`,
    origin: "review",
    kind: "confirmed",
    severity: "normal",
    relation: "causal",
    evidence: ["RC-fix"],
    owner: "worker-a",
    disposition: "fix_now",
    reason: "fixed in place",
    state: "resolved",
    ...overrides,
  };
}

/** A valid, fully integrated task: coverage comes from the parent directory "src". */
function validTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    version: 1,
    id: "T-1",
    revision: 3,
    root: ROOT,
    ownerSessionId: "session-1",
    status: "active",
    intent: "ship the feature",
    nonGoals: ["no redesign"],
    requirements: [requirement("R1"), requirement("R2")],
    principles: [{ path: "docs/principles.md", why: "house rules" }],
    decisions: [{ id: "D1", choice: "use sqlite", reason: "bundled", rejected: ["postgres"] }],
    findings: [finding("F1")],
    receipts: [receipt("RC-R1"), receipt("RC-R2"), receipt("RC-link", { kind: "command" }), receipt("RC-fix")],
    deadEnds: ["tried a daemon"],
    nextAction: "close the task",
    createdAt: "2026-11-17T09:00:00.000Z",
    updatedAt: "2026-11-17T10:00:00.000Z",
    ...overrides,
  };
}

function withRequirement(index: number, overrides: Partial<Requirement>): TaskRecord {
  const task = validTask();
  task.requirements[index] = { ...task.requirements[index], ...overrides };
  return task;
}

function withReceipt(id: string, overrides: Partial<Receipt>): TaskRecord {
  const task = validTask();
  task.receipts = task.receipts.map(r => (r.id === id ? { ...r, ...overrides } : r));
  return task;
}

function withFinding(overrides: Partial<Finding>): TaskRecord {
  return validTask({ findings: [finding("F1", overrides)] });
}

function expectProblem(problems: string[], prefix: string, fragment: string | RegExp): void {
  const hit = problems.some(p => p.startsWith(prefix) && (typeof fragment === "string" ? p.includes(fragment) : fragment.test(p)));
  if (!hit) throw new Error(`expected a problem "${prefix}… ${fragment}" in:\n${problems.join("\n")}`);
}

// Spread keeps these compiling whether or not Receipt declares the optional `jobId` field.
const backgroundJob = (jobId: string) => ({ jobId }) as unknown as Partial<Receipt>;

describe("completionProblems: valid task", () => {
  test("a fully integrated task has no problems", () => {
    expect(completionProblems(validTask(), fresh, exists)).toEqual([]);
  });

  test("receipts with a background jobId still count when they passed", () => {
    const task = withReceipt("RC-R1", { ...backgroundJob("bg_1") });
    expect(completionProblems(task, fresh, exists)).toEqual([]);
  });
});

describe("completionProblems: receipts", () => {
  test("failed receipt", () => {
    const problems = completionProblems(withReceipt("RC-R1", { outcome: "failed", exitCode: 1 }), fresh, exists);
    expectProblem(problems, "requirement R1:", "did not succeed");
  });

  test("an unfinished background job receipt is not proof", () => {
    const task = withReceipt("RC-R1", { outcome: "incomplete", exitCode: null, ...backgroundJob("bg_2") });
    expectProblem(completionProblems(task, fresh, exists), "requirement R1:", "did not succeed");
  });

  test("passed outcome with a nonzero exit code", () => {
    const problems = completionProblems(withReceipt("RC-R1", { exitCode: 2 }), fresh, exists);
    expectProblem(problems, "requirement R1:", "exit code is 2");
  });

  test("stale receipt (freshness false)", () => {
    const problems = completionProblems(validTask(), r => r.id !== "RC-R2", exists);
    expectProblem(problems, "requirement R2:", "stale");
  });

  test("stale receipt (freshness throws)", () => {
    const problems = completionProblems(validTask(), () => {
      throw new Error("boom");
    }, exists);
    expectProblem(problems, "requirement R1:", "stale");
    expectProblem(problems, "link L-R1:", "stale");
    expectProblem(problems, "finding F1:", "stale");
  });

  test("unknown receipt id", () => {
    const problems = completionProblems(withRequirement(0, { evidence: ["RC-R1", "RC-ghost"] }), fresh, exists);
    expectProblem(problems, "requirement R1:", "RC-ghost is unknown");
  });

  test("wrong kind", () => {
    const problems = completionProblems(withRequirement(0, { verification: "command" }), fresh, exists);
    expectProblem(problems, "requirement R1:", "kind");
  });

  test("a failing cited receipt is not hidden by another passing one", () => {
    const task = validTask();
    task.receipts.push(receipt("RC-bad", { outcome: "failed", exitCode: 1 }));
    task.requirements[0].evidence = ["RC-R1", "RC-bad"];
    expectProblem(completionProblems(task, fresh, exists), "requirement R1:", "RC-bad did not succeed");
  });

  test("digest changed during the run", () => {
    const task = withReceipt("RC-R1", { after: { root: ROOT, paths: ["src"], digest: "d2", files: 3 } });
    expectProblem(completionProblems(task, fresh, exists), "requirement R1:", "digest changed");
  });

  test("duplicate receipt ids", () => {
    const task = validTask();
    task.receipts.push(receipt("RC-R1"));
    expectProblem(completionProblems(task, fresh, exists), "task:", "duplicate receipt id RC-R1");
  });
});

describe("completionProblems: coverage", () => {
  test("path outside the receipt snapshot is uncovered", () => {
    const problems = completionProblems(withRequirement(0, { paths: ["lib/other.ts"] }), fresh, exists);
    expectProblem(problems, "requirement R1:", '"lib/other.ts" is not covered');
  });

  test('"/a/b" does not cover "/a/bc"', () => {
    const task = validTask({ root: "/a" });
    task.receipts = task.receipts.map(r => ({
      ...r,
      before: { ...r.before, root: "/a", paths: ["b"] },
      after: { ...r.after, root: "/a", paths: ["b"] },
    }));
    task.requirements = task.requirements.map(r => ({ ...r, paths: ["b/x.ts"], links: r.links.map(l => ({ ...l, paths: ["b"] })) }));
    expect(completionProblems(task, fresh, exists)).toEqual([]);
    task.requirements[0].paths = ["bc/x.ts"];
    expectProblem(completionProblems(task, fresh, exists), "requirement R1:", '"bc/x.ts" is not covered');
  });

  test("receipt paths resolve against receipt.before.root, not task.root", () => {
    const task = withReceipt("RC-R1", {
      before: { root: "/elsewhere", paths: ["src"], digest: "d1", files: 3 },
      after: { root: "/elsewhere", paths: ["src"], digest: "d1", files: 3 },
    });
    expectProblem(completionProblems(task, fresh, exists), "requirement R1:", "is not covered");
  });

  test("link paths must be covered by link evidence", () => {
    const task = validTask();
    task.requirements[0].links = [link("L-R1", { paths: ["docs"] })];
    expectProblem(completionProblems(task, fresh, exists), "link L-R1:", '"docs" is not covered');
  });
});

describe("completionProblems: requirements and links", () => {
  test("missing requirements", () => {
    expectProblem(completionProblems(validTask({ requirements: [] }), fresh, exists), "task:", "no requirements");
  });

  test("empty paths", () => {
    expectProblem(completionProblems(withRequirement(0, { paths: [] }), fresh, exists), "requirement R1:", "paths are empty");
  });

  test("blank path entry", () => {
    expectProblem(completionProblems(withRequirement(0, { paths: [" "] }), fresh, exists), "requirement R1:", "path #1 is blank");
  });

  test("requirement not verified, even with prose", () => {
    const task = withRequirement(1, { state: "integrated" });
    task.nextAction = "all verified, just close it";
    expectProblem(completionProblems(task, fresh, exists), "requirement R2:", 'state is "integrated"');
  });

  test("missing evidence", () => {
    expectProblem(completionProblems(withRequirement(0, { evidence: [] }), fresh, exists), "requirement R1:", "evidence is empty");
  });

  test("blank owner and text", () => {
    const problems = completionProblems(withRequirement(0, { owner: "", text: "  " }), fresh, exists);
    expectProblem(problems, "requirement R1:", "owner is blank");
    expectProblem(problems, "requirement R1:", "text is blank");
  });

  test("missing link", () => {
    expectProblem(completionProblems(withRequirement(0, { links: [] }), fresh, exists), "requirement R1:", "no integration link");
  });

  test("pending link", () => {
    const task = withRequirement(0, { links: [link("L-R1", { state: "pending", evidence: [] })] });
    expectProblem(completionProblems(task, fresh, exists), "link L-R1:", "pending");
  });

  test("not_applicable link without reason, and with one", () => {
    const without = withRequirement(0, { links: [link("L-R1", { state: "not_applicable", evidence: [], reason: " " })] });
    expectProblem(completionProblems(without, fresh, exists), "link L-R1:", "nonblank reason");
    const withReason = withRequirement(0, {
      links: [link("L-R1", { state: "not_applicable", evidence: [], reason: "pure refactor, no surface" })],
    });
    expect(completionProblems(withReason, fresh, exists)).toEqual([]);
  });

  test("verified link without evidence", () => {
    const task = withRequirement(0, { links: [link("L-R1", { evidence: [] })] });
    expectProblem(completionProblems(task, fresh, exists), "link L-R1:", "needs evidence");
  });

  test("verified link citing a failed receipt", () => {
    const task = withReceipt("RC-link", { outcome: "failed", exitCode: 1 });
    expectProblem(completionProblems(task, fresh, exists), "link L-R1:", "did not succeed");
  });

  test("duplicate link ids across requirements", () => {
    const task = withRequirement(1, { links: [link("L-R1")] });
    expectProblem(completionProblems(task, fresh, exists), "link L-R1:", "duplicate link id");
  });

  test("duplicate requirement ids", () => {
    const task = withRequirement(1, { id: "R1" });
    expectProblem(completionProblems(task, fresh, exists), "requirement R1:", "duplicate requirement id");
  });

  test("blank requirement id", () => {
    expectProblem(completionProblems(withRequirement(0, { id: "" }), fresh, exists), "requirement #1:", "id is blank");
  });
});

describe("completionProblems: task status", () => {
  test("paused task is not complete and names the pause reason", () => {
    const task = validTask({ status: "paused", pauseReason: "waiting on user" });
    expectProblem(completionProblems(task, fresh, exists), "task:", "waiting on user");
  });
});

describe("triageProblems: findings", () => {
  test("unowned finding", () => {
    expectProblem(triageProblems(withFinding({ owner: undefined }), exists, fresh), "finding F1:", "owner is blank");
  });

  test("missing disposition", () => {
    expectProblem(triageProblems(withFinding({ disposition: undefined }), exists, fresh), "finding F1:", "disposition is missing");
  });

  test("missing reason", () => {
    expectProblem(triageProblems(withFinding({ reason: "" }), exists, fresh), "finding F1:", "reason is blank");
  });

  test("duplicate finding ids", () => {
    const task = validTask({ findings: [finding("F1"), finding("F1")] });
    expectProblem(triageProblems(task, exists, fresh), "finding F1:", "duplicate finding id");
  });

  test("fix_now still open", () => {
    const problems = completionProblems(withFinding({ state: "open" }), fresh, exists);
    expectProblem(problems, "finding F1:", 'expected "resolved"');
  });

  test("fix_now without a successful receipt", () => {
    const unknown = triageProblems(withFinding({ evidence: ["RC-ghost"] }), exists, fresh);
    expectProblem(unknown, "finding F1:", "at least one successful receipt");
    const failed = withReceipt("RC-fix", { outcome: "failed", exitCode: 1 });
    expectProblem(triageProblems(failed, exists, fresh), "finding F1:", "at least one successful receipt");
  });

  test("fix_now may cite the original failing receipt beside fresh post-fix proof", () => {
    const task = validTask();
    task.receipts.push(receipt("RC-orig", { outcome: "failed", exitCode: 1 }));
    task.findings = [finding("F1", { evidence: ["RC-orig", "RC-fix"] })];
    expect(completionProblems(task, fresh, exists)).toEqual([]);
    task.findings = [finding("F1", { evidence: ["RC-orig"] })];
    expectProblem(completionProblems(task, fresh, exists), "finding F1:", "at least one successful receipt");
  });

  test("source and user-report references are retained beside actual fix receipts", () => {
    const task = withFinding({ evidence: ["source.ts:12", "user report", "RC-fix"] });
    expect(completionProblems(task, fresh, exists)).toEqual([]);
  });

  test("fix_now with only a stale fix receipt is rejected", () => {
    const problems = completionProblems(validTask(), r => r.id !== "RC-fix", exists);
    expectProblem(problems, "finding F1:", "at least one successful receipt");
  });

  test("fix_now cannot be verified without a freshness check", () => {
    expectProblem(triageProblems(validTask(), exists), "finding F1:", "cannot be verified");
    expect(triageProblems(validTask(), exists, fresh)).toEqual([]);
  });

  test("accepted_risk with a reason is enough", () => {
    const task = withFinding({ disposition: "accepted_risk", state: "open", evidence: [], reason: "low impact" });
    expect(completionProblems(task, fresh, exists)).toEqual([]);
  });

  test("reported not_a_bug needs a user decision", () => {
    const rejected = withFinding({ kind: "reported", disposition: "not_a_bug", state: "open", reason: "works as designed" });
    expectProblem(completionProblems(rejected, fresh, exists), "finding F1:", "reported bugs need an explicit user decision");
    const accepted = withFinding({
      kind: "reported",
      disposition: "not_a_bug",
      state: "open",
      reason: "works as designed; User-Decision: msg-42",
    });
    expect(completionProblems(accepted, fresh, exists)).toEqual([]);
  });

  test("non-reported not_a_bug only needs a reason", () => {
    const task = withFinding({ kind: "suspected", disposition: "not_a_bug", state: "open", reason: "false alarm" });
    expect(completionProblems(task, fresh, exists)).toEqual([]);
  });

  test("separate_task with an existing follow-up", () => {
    const task = withFinding({ disposition: "separate_task", state: "open", followUpTask: "T-2", reason: "out of scope" });
    expect(completionProblems(task, fresh, id => id === "T-2")).toEqual([]);
  });

  test("separate_task with a fake follow-up", () => {
    const task = withFinding({ disposition: "separate_task", state: "open", followUpTask: "T-fake", reason: "later" });
    expectProblem(completionProblems(task, fresh, () => false), "finding F1:", "does not exist");
    const throwing = completionProblems(task, fresh, () => {
      throw new Error("store down");
    });
    expectProblem(throwing, "finding F1:", "does not exist");
  });

  test("separate_task with a missing callback", () => {
    const task = withFinding({ disposition: "separate_task", state: "open", followUpTask: "T-2", reason: "later" });
    expectProblem(completionProblems(task, fresh), "finding F1:", "cannot verify follow-up");
  });

  test("separate_task referencing itself or blank", () => {
    const self = withFinding({ disposition: "separate_task", state: "open", followUpTask: "T-1", reason: "later" });
    expectProblem(completionProblems(self, fresh, exists), "finding F1:", "this task itself");
    const blank = withFinding({ disposition: "separate_task", state: "open", followUpTask: " ", reason: "later" });
    expectProblem(completionProblems(blank, fresh, exists), "finding F1:", "needs a followUpTask");
  });
});

describe("renderCapsule", () => {
  test("a small task renders every section without an omission line", () => {
    const task = validTask({ status: "paused", pauseReason: "waiting on user" });
    task.findings.push(finding("F2", { disposition: undefined, state: "open", owner: undefined }));
    task.receipts[0] = { ...task.receipts[0], ...backgroundJob("bg_7") };
    const capsule = renderCapsule(task);
    for (const fragment of [
      "TASK T-1",
      "root: /repo",
      "status: paused",
      "revision: 3",
      "intent: ship the feature",
      "next action: close the task",
      "pause reason: waiting on user",
      "## Non-goals",
      "no redesign",
      "## Acceptance criteria",
      "R1 owner=worker-a state=verified verification=test",
      "link L-R1 state=verified",
      "## Open findings",
      "F2 severity=normal",
      "## Decisions",
      "D1: use sqlite",
      "rejected: postgres",
      "## Principles",
      "docs/principles.md: house rules",
      "## Dead ends",
      "tried a daemon",
      "## Receipts",
      "RC-R1 kind=test outcome=passed exit=0",
      "job=bg_7",
    ]) {
      expect(capsule).toContain(fragment);
    }
    expect(capsule).not.toContain("F1 severity"); // resolved and dispositioned
    expect(capsule).not.toContain("/tmp/out-"); // output paths never included
    expect(capsule).not.toContain("capsule incomplete");
  });

  test("receipts are listed latest first", () => {
    const task = validTask({
      receipts: [
        receipt("RC-old", { finishedAt: "2026-11-17T08:00:00.000Z" }),
        receipt("RC-new", { finishedAt: "2026-11-17T12:00:00.000Z" }),
      ],
    });
    const capsule = renderCapsule(task);
    expect(capsule.indexOf("RC-new kind")).toBeLessThan(capsule.indexOf("RC-old kind"));
  });

  test("a huge task fits maxChars and admits it is incomplete", () => {
    const giantSummary = "S".repeat(50_000);
    const task = validTask({ intent: "I".repeat(5_000) });
    for (let i = 0; i < 300; i++) {
      task.decisions.push({ id: `D${i + 2}`, choice: "C".repeat(2_000), reason: "why", rejected: ["x", "y"] });
      task.receipts.push(receipt(`RC-bulk-${i}`, { summary: giantSummary, command: "X".repeat(1_000) }));
      task.deadEnds.push("dead end ".repeat(200));
    }
    const capsule = renderCapsule(task, { maxChars: 1500 });
    expect(capsule.length).toBeLessThanOrEqual(1500);
    expect(capsule).toContain("TASK T-1");
    expect(capsule).toContain("status: active");
    expect(capsule).toContain("…[truncated]");
    expect(capsule).toContain("- R1 owner=");
    expect(capsule).toContain("- R2 owner=");
    expect(capsule).toContain("capsule incomplete");
    expect(capsule).toContain("load full task T-1");
    expect(capsule).not.toContain("S".repeat(200));
    expect(capsule.trimEnd().split("\n").at(-1)).toMatch(/^\[capsule incomplete: omitted .*receipts.* load full task T-1 for the rest\]$/);
  });

  test("maxChars is clamped to 400 and an overflowing header still keeps the id and notice", () => {
    const task = validTask({
      id: "T-long-identifier-0123456789",
      root: `/${"r".repeat(2_000)}`,
      intent: "i".repeat(2_000),
      nextAction: "n".repeat(2_000),
      pauseReason: "p".repeat(2_000),
      status: "paused",
    });
    const capsule = renderCapsule(task, { maxChars: 10 });
    expect(capsule.length).toBeLessThanOrEqual(400);
    expect(capsule).toContain("T-long-identifier-0123456789");
    expect(capsule).toContain("capsule incomplete");
    expect(capsule).toContain("part of the header");
  });
});
