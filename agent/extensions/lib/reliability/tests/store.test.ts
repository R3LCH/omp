import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TaskStore, TaskStoreError, validateTaskRecord } from "../store";
import type { Receipt, TaskRecord } from "../types";

const STORE_MODULE = path.resolve(import.meta.dir, "../store.ts");

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()?.();
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "task-store-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openStore(file: string): TaskStore {
  const store = new TaskStore(file);
  cleanup.push(() => store.close());
  return store;
}

function makeTask(root: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    version: 1,
    id: "task-1",
    revision: 0,
    root,
    ownerSessionId: "session-1",
    status: "active",
    intent: "Ship the feature",
    nonGoals: [],
    requirements: [],
    principles: [],
    decisions: [],
    findings: [],
    receipts: [],
    deadEnds: [],
    nextAction: "start",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeReceipt(root: string, overrides: Partial<Receipt> = {}): Receipt {
  const snap = { root, paths: ["."], digest: "abc", files: 1 };
  return {
    id: "receipt-1",
    toolCallId: "call-1",
    sessionId: "session-1",
    command: "bun test",
    cwd: root,
    kind: "test",
    outcome: "passed",
    exitCode: 0,
    summary: "1 pass",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    before: snap,
    after: { ...snap },
    outputPath: path.join(root, "out.log"),
    ...overrides,
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof TaskStoreError) return error.code;
    throw error;
  }
  return undefined;
}

function rawRow(file: string, id: string): unknown {
  const raw = new Database(file);
  try {
    return raw.query("SELECT id, root, owner_session_id, revision, created_at, updated_at, json FROM tasks WHERE id = ?").get(id);
  } finally {
    raw.close();
  }
}

describe("TaskStore lifecycle", () => {
  test("reopen persists the created record", () => {
    const dir = tempDir();
    const file = path.join(dir, "state", "tasks.db");
    const first = new TaskStore(file);
    const created = first.create(makeTask(dir));
    first.close();
    first.close();
    expect(() => first.get(created.id)).toThrow(TaskStoreError);

    const second = openStore(file);
    expect(second.get(created.id)).toEqual(created);
    expect(second.list()).toEqual([created]);
    expect(second.list(dir)).toEqual([created]);
    expect(second.list(path.join(dir, "other"))).toEqual([]);
  });

  test("create sets revision 0 and mutate increments it with advancing updatedAt", () => {
    const dir = tempDir();
    const store = openStore(path.join(dir, "tasks.db"));
    const created = store.create(makeTask(dir, { revision: 7, createdAt: "2000-01-01T00:00:00.000Z" }));
    expect(created.revision).toBe(0);
    expect(created.createdAt).toBe(created.updatedAt);
    expect(created.createdAt).not.toBe("2000-01-01T00:00:00.000Z");

    const one = store.mutate(created.id, 0, (draft) => {
      draft.nextAction = "step 1";
    });
    expect(one.revision).toBe(1);
    expect(Date.parse(one.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));
    expect(one.createdAt).toBe(created.createdAt);

    const two = store.mutate(created.id, 1, (draft) => {
      draft.revision = 999;
      draft.updatedAt = "1999-01-01T00:00:00.000Z";
    });
    expect(two.revision).toBe(2);
    expect(Date.parse(two.updatedAt)).toBeGreaterThan(Date.parse(one.updatedAt));
    expect(store.get(created.id)).toEqual(two);
  });

  test("stale expectedRevision conflicts and leaves the row unchanged", () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    const store = openStore(file);
    const created = store.create(makeTask(dir));
    const current = store.mutate(created.id, 0, (draft) => {
      draft.nextAction = "moved";
    });
    const before = rawRow(file, created.id);
    let called = false;
    const stale = () =>
      store.mutate(created.id, 0, (draft) => {
        called = true;
        draft.nextAction = "stale write";
      });
    expect(codeOf(stale)).toBe("conflict");
    expect(called).toBe(false);
    expect(rawRow(file, created.id)).toEqual(before);
    expect(store.get(created.id)).toEqual(current);
  });

  test("mutate of a missing task is not_found", () => {
    const dir = tempDir();
    const store = openStore(path.join(dir, "tasks.db"));
    expect(store.get("missing")).toBeUndefined();
    expect(codeOf(() => store.mutate("missing", undefined, () => {}))).toBe("not_found");
  });

  test("duplicate id is rejected and the existing row is unchanged", () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    const store = openStore(file);
    const created = store.create(makeTask(dir));
    const before = rawRow(file, created.id);
    expect(codeOf(() => store.create(makeTask(dir, { intent: "replacement" })))).toBe("duplicate");
    expect(rawRow(file, created.id)).toEqual(before);
    expect(store.get(created.id)).toEqual(created);
  });

  test("mutate rejects changes to immutable fields", () => {
    const dir = tempDir();
    const store = openStore(path.join(dir, "tasks.db"));
    const created = store.create(makeTask(dir));
    const otherRoot = tempDir();
    const attempts: Array<(draft: TaskRecord) => void> = [
      (d) => { d.root = otherRoot; },
      (d) => { d.id = "task-2"; },
      (d) => { d.ownerSessionId = "intruder"; },
      (d) => { d.createdAt = "2001-01-01T00:00:00.000Z"; },
    ];
    for (const attempt of attempts) {
      expect(codeOf(() => store.mutate(created.id, 0, attempt))).toBe("immutable");
    }
    expect(store.get(created.id)).toEqual(created);
    expect(store.get("task-2")).toBeUndefined();
  });

  test("throwing and async updates roll back", () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    const store = openStore(file);
    const created = store.create(makeTask(dir));
    const before = rawRow(file, created.id);

    const boom = new Error("boom");
    const throwing = () =>
      store.mutate(created.id, 0, (draft) => {
        draft.deadEnds.push("partial");
        throw boom;
      });
    expect(throwing).toThrow(boom);
    expect(rawRow(file, created.id)).toEqual(before);

    // Deliberately violates the synchronous-callback contract.
    const asyncUpdate: (draft: TaskRecord) => void = async (draft) => {
      draft.deadEnds.push("async");
    };
    expect(codeOf(() => store.mutate(created.id, 0, asyncUpdate))).toBe("invalid");
    expect(rawRow(file, created.id)).toEqual(before);
    expect(store.get(created.id)).toEqual(created);

    const next = store.mutate(created.id, 0, (draft) => {
      draft.deadEnds.push("ok");
    });
    expect(next.revision).toBe(1);
    expect(next.deadEnds).toEqual(["ok"]);
  });

  test("receipt jobId round-trips and must be a string", () => {
    const dir = tempDir();
    const store = openStore(path.join(dir, "tasks.db"));
    const created = store.create(makeTask(dir, { receipts: [makeReceipt(dir, { jobId: "job-7" })] }));
    expect(store.get(created.id)?.receipts[0]?.jobId).toBe("job-7");
    expect(store.get(created.id)?.receipts.length).toBe(1);

    const plain = validateTaskRecord(makeTask(dir, { receipts: [makeReceipt(dir)] }));
    expect(plain.receipts[0] !== undefined && "jobId" in plain.receipts[0]).toBe(false);

    const badJob = { ...makeReceipt(dir), jobId: 42 };
    expect(codeOf(() => validateTaskRecord({ ...makeTask(dir), receipts: [badJob] }))).toBe("invalid");
    const unknownKey = { ...makeReceipt(dir), jobID: "x" };
    expect(codeOf(() => validateTaskRecord({ ...makeTask(dir), receipts: [unknownKey] }))).toBe("invalid");
    const mutateBad = () =>
      store.mutate(created.id, 0, (draft) => {
        Object.assign(draft.receipts[0] ?? {}, { jobId: 42 });
      });
    expect(codeOf(mutateBad)).toBe("invalid");
    expect(store.get(created.id)?.revision).toBe(0);
  });
});

describe("TaskStore concurrency", () => {
  test("two instances on one file preserve interleaved updates", () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    const a = openStore(file);
    const b = openStore(file);
    const created = a.create(makeTask(dir));
    expect(b.get(created.id)).toEqual(created);
    for (let i = 0; i < 5; i++) {
      a.mutate(created.id, undefined, (draft) => {
        draft.deadEnds.push(`a${i}`);
      });
      b.mutate(created.id, undefined, (draft) => {
        draft.deadEnds.push(`b${i}`);
      });
    }
    const final = a.get(created.id);
    expect(final?.revision).toBe(10);
    expect(final?.deadEnds).toEqual(["a0", "b0", "a1", "b1", "a2", "b2", "a3", "b3", "a4", "b4"]);
    expect(b.get(created.id)).toEqual(final);
  });

  test("four processes appending 25 items each lose no update", async () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    const store = openStore(file);
    const created = store.create(makeTask(dir));
    const script = path.join(dir, "worker.ts");
    writeFileSync(
      script,
      [
        `import { TaskStore } from ${JSON.stringify(STORE_MODULE)};`,
        `const [file, id, tag] = process.argv.slice(2);`,
        `const store = new TaskStore(file);`,
        `for (let i = 0; i < 25; i++) {`,
        `  store.mutate(id, undefined, (draft) => { draft.deadEnds.push(tag + ":" + i); });`,
        `}`,
        `store.close();`,
      ].join("\n"),
    );
    const children = [0, 1, 2, 3].map((n) =>
      Bun.spawn([process.execPath, script, file, created.id, `w${n}`], { stdout: "pipe", stderr: "pipe" }),
    );
    const results = await Promise.all(
      children.map(async (child) => ({
        code: await child.exited,
        stderr: await new Response(child.stderr).text(),
      })),
    );
    for (const result of results) expect(result).toEqual({ code: 0, stderr: "" });

    const final = store.get(created.id);
    expect(final?.revision).toBe(100);
    expect(final?.deadEnds.length).toBe(100);
    expect(new Set(final?.deadEnds).size).toBe(100);
    for (let n = 0; n < 4; n++) {
      const mine = final?.deadEnds.filter((entry) => entry.startsWith(`w${n}:`));
      expect(mine).toEqual(Array.from({ length: 25 }, (_, i) => `w${n}:${i}`));
    }
  }, 60_000);
});

describe("TaskStore fails closed", () => {
  for (const [label, corrupt] of [
    ["invalid JSON", () => "{not json"],
    ["valid JSON with a bad field", (json: string) => JSON.stringify({ ...JSON.parse(json), status: "exploded" })],
  ] as const) {
    test(`corrupt row (${label}) throws corrupt and stays byte-identical`, () => {
      const dir = tempDir();
      const file = path.join(dir, "tasks.db");
      const store = openStore(file);
      const created = store.create(makeTask(dir));
      store.create(makeTask(dir, { id: "task-ok" }));

      const raw = new Database(file);
      const row = raw.query<{ json: string }, [string]>("SELECT json FROM tasks WHERE id = ?").get(created.id);
      if (!row) throw new Error("seeded row missing");
      raw.query("UPDATE tasks SET json = ? WHERE id = ?").run(corrupt(row.json), created.id);
      raw.close();
      const before = rawRow(file, created.id);

      expect(codeOf(() => store.get(created.id))).toBe("corrupt");
      expect(() => store.get(created.id)).toThrow(created.id);
      expect(codeOf(() => store.list())).toBe("corrupt");
      expect(codeOf(() => store.list(dir))).toBe("corrupt");
      expect(codeOf(() => store.mutate(created.id, undefined, () => {}))).toBe("corrupt");
      expect(codeOf(() => store.mutate(created.id, 0, (d) => void d.deadEnds.push("x")))).toBe("corrupt");
      expect(rawRow(file, created.id)).toEqual(before);
      expect(store.get("task-ok")?.id).toBe("task-ok");
    });
  }

  test("column/json mismatch is corrupt", () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    const store = openStore(file);
    const created = store.create(makeTask(dir));
    const raw = new Database(file);
    raw.query("UPDATE tasks SET revision = 5 WHERE id = ?").run(created.id);
    raw.close();
    expect(codeOf(() => store.get(created.id))).toBe("corrupt");
  });

  test("unknown user_version throws schema", () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    new TaskStore(file).close();
    const raw = new Database(file);
    raw.run("PRAGMA user_version = 2");
    raw.close();
    expect(codeOf(() => new TaskStore(file))).toBe("schema");
  });
});

describe("TaskStore filesystem safety", () => {
  test("directory is 0700 and db file is 0600", () => {
    const dir = tempDir();
    const stateDir = path.join(dir, "nested", "state");
    const file = path.join(stateDir, "tasks.db");
    openStore(file).create(makeTask(dir));
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("relative db path is rejected", () => {
    expect(() => new TaskStore("relative/tasks.db")).toThrow(TaskStoreError);
  });

  test("symlinked db path is rejected", () => {
    const dir = tempDir();
    const target = path.join(dir, "real.db");
    new TaskStore(target).close();
    const link = path.join(dir, "link.db");
    symlinkSync(target, link);
    expect(codeOf(() => new TaskStore(link))).toBe("unsafe_path");
  });

  test("non-regular db path is rejected", () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    mkdirSync(file);
    expect(codeOf(() => new TaskStore(file))).toBe("unsafe_path");
  });

  test("create rejects a root that is not its realpath", () => {
    const dir = tempDir();
    const linkRoot = path.join(dir, "root-link");
    symlinkSync(dir, linkRoot);
    const store = openStore(path.join(dir, "tasks.db"));
    expect(codeOf(() => store.create(makeTask(linkRoot)))).toBe("invalid");
    expect(codeOf(() => store.create(makeTask(path.join(dir, "missing"))))).toBe("invalid");
    expect(store.list()).toEqual([]);
  });
});

describe("validateTaskRecord", () => {
  test("returns a clone and rejects bad shapes with a path", () => {
    const dir = tempDir();
    const input = makeTask(dir);
    const output = validateTaskRecord(input);
    expect(output).toEqual(input);
    expect(output).not.toBe(input);

    expect(() => validateTaskRecord({ ...input, extra: 1 })).toThrow("task.extra");
    expect(() => validateTaskRecord({ ...input, version: 2 })).toThrow("task.version");
    expect(() => validateTaskRecord({ ...input, revision: -1 })).toThrow("task.revision");
    expect(() => validateTaskRecord({ ...input, root: "relative" })).toThrow("task.root");
    expect(() => validateTaskRecord({ ...input, root: `${dir}/x/..` })).toThrow("task.root");
    expect(() => validateTaskRecord({ ...input, intent: "  " })).toThrow("task.intent");
    expect(() => validateTaskRecord({ ...input, createdAt: "yesterday" })).toThrow("task.createdAt");
    expect(() => validateTaskRecord({ ...input, deadEnds: [1] })).toThrow("task.deadEnds[0]");
    expect(() => validateTaskRecord({ ...input, pauseReason: 3 })).toThrow("task.pauseReason");
  });
});

describe("TaskStore.claim", () => {
  function richTask(root: string, overrides: Partial<TaskRecord>): TaskRecord {
    return makeTask(root, {
      requirements: [
        {
          id: "req-1",
          text: "works",
          owner: "session-1",
          state: "implemented",
          verification: "test",
          paths: ["src"],
          links: [{ id: "link-1", description: "wired", paths: ["src/a.ts"], state: "pending", evidence: ["e1"] }],
          evidence: ["ev"],
        },
      ],
      findings: [
        {
          id: "f-1",
          title: "bug",
          origin: "review",
          kind: "confirmed",
          severity: "high",
          relation: "causal",
          evidence: ["log"],
          state: "open",
        },
      ],
      receipts: [makeReceipt(root, { jobId: "job-1" })],
      ...overrides,
    });
  }

  test("a second connection claims a queued task and the claim persists", () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    const a = openStore(file);
    const b = openStore(file);
    const created = a.create(richTask(dir, { status: "queued" }));

    const claimed = b.claim(created.id, 0, "session-2");
    expect(claimed.ownerSessionId).toBe("session-2");
    expect(claimed.status).toBe("active");
    expect(claimed.revision).toBe(1);
    expect("pauseReason" in claimed).toBe(false);
    expect(Date.parse(claimed.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));
    expect(claimed.decisions).toEqual([
      {
        id: "claim-r1",
        choice: "ownership transferred from session-1 to session-2",
        reason: "explicit claim of queued task at revision 0",
        rejected: [],
      },
    ]);
    expect(claimed.requirements).toEqual(created.requirements);
    expect(claimed.findings).toEqual(created.findings);
    expect(claimed.receipts).toEqual(created.receipts);
    expect(a.get(created.id)).toEqual(claimed);
    expect(rawRow(file, created.id)).toMatchObject({ owner_session_id: "session-2", revision: 1 });

    a.close();
    b.close();
    expect(openStore(file).get(created.id)).toEqual(claimed);
  });

  test("claiming a paused task clears pauseReason", () => {
    const dir = tempDir();
    const store = openStore(path.join(dir, "tasks.db"));
    const created = store.create(richTask(dir, { status: "paused", pauseReason: "waiting on review" }));
    const moved = store.mutate(created.id, 0, (draft) => {
      draft.nextAction = "resume";
    });

    const claimed = store.claim(created.id, 1, "session-3");
    expect(claimed.ownerSessionId).toBe("session-3");
    expect(claimed.status).toBe("active");
    expect(claimed.revision).toBe(2);
    expect("pauseReason" in claimed).toBe(false);
    expect(claimed.decisions.at(-1)).toEqual({
      id: "claim-r2",
      choice: "ownership transferred from session-1 to session-3",
      reason: "explicit claim of paused task at revision 1",
      rejected: [],
    });
    expect(claimed.requirements).toEqual(moved.requirements);
    expect(claimed.findings).toEqual(moved.findings);
    expect(claimed.receipts).toEqual(moved.receipts);
    expect(store.get(created.id)).toEqual(claimed);
  });

  test("refusals leave the row unchanged", () => {
    const dir = tempDir();
    const file = path.join(dir, "tasks.db");
    const store = openStore(file);
    const active = store.create(makeTask(dir, { id: "active", status: "active" }));
    const complete = store.create(makeTask(dir, { id: "complete", status: "complete" }));
    const queued = store.create(makeTask(dir, { id: "queued", status: "queued" }));
    const snapshot = () => [active, complete, queued].map((t) => rawRow(file, t.id));
    const before = snapshot();

    expect(codeOf(() => store.claim(active.id, 0, "session-2"))).toBe("not_claimable");
    expect(codeOf(() => store.claim(complete.id, 0, "session-2"))).toBe("not_claimable");
    expect(codeOf(() => store.claim(queued.id, 1, "session-2"))).toBe("conflict");
    expect(codeOf(() => store.claim("missing", 0, "session-2"))).toBe("not_found");
    expect(codeOf(() => store.claim(queued.id, 0, "   "))).toBe("invalid");
    expect(codeOf(() => store.claim(queued.id, -1, "session-2"))).toBe("invalid");
    expect(snapshot()).toEqual(before);

    const ownerChange = () =>
      store.mutate(queued.id, 0, (draft) => {
        draft.ownerSessionId = "session-2";
      });
    expect(codeOf(ownerChange)).toBe("immutable");
    expect(snapshot()).toEqual(before);
  });
});
