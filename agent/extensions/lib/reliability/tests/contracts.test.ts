import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acknowledgeWorker, amendRequirements, assignWorkers, contractProblems, createContract, requestSource, sourceReference, workerAccessProblem } from "../contracts.ts";
import { TaskStore } from "../store.ts";
import type { RequestSource, Requirement, TaskRecord } from "../types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-contract-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "tasks.db");
  const open = () => { const db = new TaskStore(file); cleanups.push(() => db.close()); return db; };
  const store = open();
  const requirements: Requirement[] = ["A", "B"].map(id => ({
    id, text: `Behavior ${id}`, owner: "owner", state: "pending", verification: "test", paths: [`src/${id}`], evidence: [],
    links: [{ id: `link-${id}`, description: `Consumer ${id}`, paths: [`src/${id}`], state: "pending", evidence: [] }],
  }));
  const task: TaskRecord = {
    version: 1, id: "task", revision: 0, root, ownerSessionId: "owner-session", status: "queued",
    intent: "Implement the request", nonGoals: [], requirements, principles: [], decisions: [], findings: [], receipts: [], deadEnds: [],
    nextAction: "Implement", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const source = requestSource("owner-session", "entry-1", "The original user request", "user_message");
  return { root, store, open, task, source };
}

function createCaptured(f: { store: TaskStore; task: TaskRecord; source: RequestSource }) {
  const source = f.store.putSource(f.source);
  f.task.contract = createContract(f.task.requirements, [sourceReference(source)]);
  return f.store.create(f.task);
}

test("captured user source is immutable even when the same entry is presented with different text", () => {
  const f = fixture();
  f.store.putSource(f.source);
  const rewrite = requestSource("owner-session", "entry-1", "A different request", "user_message");
  expect(() => f.store.putSource(rewrite)).toThrow();
  f.store.close();
  expect(f.open().getSource(f.source.id)).toEqual(f.source);
});

test("legacy rows remain contract-less after reopen while captured contracts survive reopen and claim", () => {
  const f = fixture();
  f.store.create({ ...structuredClone(f.task), id: "legacy" });
  const created = createCaptured(f);
  f.store.close();
  const reopened = f.open();
  expect(reopened.get("legacy")?.contract).toBeUndefined();
  expect(reopened.get(created.id)?.contract).toEqual(created.contract);
  const claimed = reopened.claim(created.id, created.revision, "new-owner");
  expect(claimed.contract).toEqual(created.contract);
  reopened.close();
  const again = f.open();
  expect(again.get(created.id)?.contract).toEqual(created.contract);
  expect(again.list(f.root).find(item => item.id === "legacy")?.contract).toBeUndefined();
});

test("amending one acceptance clears only its proof and assigned worker acknowledgement", () => {
  const f = fixture();
  const created = createCaptured(f);
  const assigned = f.store.mutate(created.id, created.revision, draft => {
    assignWorkers(draft, [{ id: "Alpha", requirementIds: ["A"], ownedPaths: ["src/A"] }, { id: "Beta", requirementIds: ["B"], ownedPaths: ["src/B"] }]);
    acknowledgeWorker(draft, "Alpha", "alpha-session", draft.contract!.revision);
    acknowledgeWorker(draft, "Beta", "beta-session", draft.contract!.revision);
    for (const item of draft.requirements) {
      item.state = "verified"; item.evidence = [`receipt-${item.id}`];
      item.links[0].state = "verified"; item.links[0].evidence = [`receipt-${item.id}`];
      draft.contract!.receiptRevisions[`receipt-${item.id}`] = { [item.id]: 1 };
    }
  });
  const amended = f.store.mutate(created.id, assigned.revision, draft => {
    amendRequirements(draft, [{ ...draft.requirements[0], text: "Revised A" }], [f.source.id], "User clarified A");
  });
  expect(amended.requirements[0].state).toBe("pending");
  expect(amended.requirements[0].evidence).toEqual([]);
  expect(amended.requirements[0].links[0].evidence).toEqual([]);
  expect(amended.requirements[1]).toEqual(assigned.requirements[1]);
  expect(workerAccessProblem(amended, "Alpha", "alpha-session", [join(f.root, "src/A/file.ts")])).toBeDefined();
  expect(workerAccessProblem(amended, "Beta", "beta-session", [join(f.root, "src/B/file.ts")])).toBeUndefined();
  expect(amended.contract!.history.filter(item => item.id === "A").map(item => item.revision)).toEqual([1, 2]);
  expect(amended.contract!.history.filter(item => item.id === "B").map(item => item.revision)).toEqual([1]);
});

test("unknown sources and invalid or overlapping ownership roll back the task and contract", () => {
  const f = fixture();
  const created = createCaptured(f);
  const attempts = [
    (draft: TaskRecord) => amendRequirements(draft, [{ ...draft.requirements[0], text: "Change" }], ["unknown"], "clarify"),
    (draft: TaskRecord) => assignWorkers(draft, [{ id: "Alpha", requirementIds: ["missing"], ownedPaths: ["src/A"] }]),
    (draft: TaskRecord) => assignWorkers(draft, [{ id: "Alpha", requirementIds: ["A"], ownedPaths: ["../outside"] }]),
    (draft: TaskRecord) => assignWorkers(draft, [{ id: "Alpha", requirementIds: ["A"], ownedPaths: ["src"] }, { id: "Beta", requirementIds: ["B"], ownedPaths: ["src/B"] }]),
  ];
  for (const attempt of attempts) {
    expect(() => f.store.mutate(created.id, created.revision, draft => { draft.nextAction = "Must roll back"; attempt(draft); })).toThrow();
    expect(f.store.get(created.id)).toEqual(created);
  }
  f.store.close();
  expect(f.open().get(created.id)).toEqual(created);
});

test("worker ownership requires the assigned revision and the acknowledging session", () => {
  const f = fixture();
  const created = createCaptured(f);
  const assigned = f.store.mutate(created.id, created.revision, draft => assignWorkers(draft, [{ id: "Alpha", requirementIds: ["A"], ownedPaths: ["src/A"] }]));
  const revision = assigned.contract!.workers[0].revision;
  expect(() => f.store.mutate(created.id, assigned.revision, draft => acknowledgeWorker(draft, "Alpha", "session-one", revision - 1))).toThrow();
  const acknowledged = f.store.mutate(created.id, assigned.revision, draft => acknowledgeWorker(draft, "Alpha", "session-one", revision));
  expect(workerAccessProblem(acknowledged, "Alpha", "session-one", [join(f.root, "src/A/file.ts")])).toBeUndefined();
  expect(workerAccessProblem(acknowledged, "Alpha", "session-two", [join(f.root, "src/A/file.ts")])).toBeDefined();
  expect(workerAccessProblem(acknowledged, "Alpha", "session-one", [join(f.root, "src/B/file.ts")])).toBeDefined();
});

test("proof bound before an amendment cannot establish the revised acceptance", () => {
  const f = fixture();
  const created = createCaptured(f);
  const checked = f.store.mutate(created.id, created.revision, draft => { draft.contract!.receiptRevisions["old-check"] = { A: 1 }; });
  const amended = f.store.mutate(created.id, checked.revision, draft => amendRequirements(draft, [{ ...draft.requirements[0], text: "Revised A" }], [f.source.id], "clarified"));
  const stale = f.store.mutate(created.id, amended.revision, draft => { draft.requirements[0].state = "verified"; draft.requirements[0].evidence = ["old-check"]; });
  expect(contractProblems(stale).some(problem => problem.includes("old-check"))).toBe(true);
});

test("a missing persisted source rolls back a base-row change as well as the contract", () => {
  const f = fixture();
  const created = createCaptured(f);
  const uncaptured = requestSource("owner-session", "entry-2", "A new request", "user_message");
  expect(() => f.store.mutate(created.id, created.revision, draft => {
    draft.nextAction = "This change must not persist";
    draft.contract!.sources.push(sourceReference(uncaptured));
  })).toThrow();
  f.store.close();
  expect(f.open().get(created.id)).toEqual(created);
});
