import { Database } from "bun:sqlite";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, realpathSync, type Stats } from "node:fs";
import * as path from "node:path";
import type { RequestSource, TaskContract, TaskRecord, TestReport, TestReportReference } from "./types";
import { assertContractTransition, sourceReference, validateContract, validateSource } from "./contracts.ts";
import { validateTestReport } from "./behavior.ts";
import { testReportReference } from "./reports.ts";

export type TaskStoreErrorCode =
  | "invalid"
  | "corrupt"
  | "duplicate"
  | "not_found"
  | "conflict"
  | "immutable"
  | "schema"
  | "unsafe_path"
  | "not_claimable";

export class TaskStoreError extends Error {
  readonly code: TaskStoreErrorCode;

  constructor(code: TaskStoreErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TaskStoreError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Validation

type Obj = Record<string, unknown>;

const TASK_STATUS = ["queued", "active", "paused", "complete"] as const;
const REQUIREMENT_STATE = ["pending", "implemented", "integrated", "verified"] as const;
const CHECK_KIND = ["command", "test"] as const;
const CHECK_OUTCOME = ["passed", "failed", "empty", "unrecognized", "incomplete", "changed_during_run"] as const;
const LINK_STATE = ["pending", "verified", "not_applicable"] as const;
const FINDING_KIND = ["reported", "confirmed", "suspected", "check_failure"] as const;
const FINDING_SEVERITY = ["critical", "high", "normal", "low"] as const;
const FINDING_RELATION = ["causal", "adjacent", "unrelated"] as const;
const FINDING_DISPOSITION = ["fix_now", "separate_task", "not_a_bug", "accepted_risk"] as const;
const FINDING_STATE = ["open", "resolved"] as const;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function fail(at: string, message: string): never {
  throw new TaskStoreError("invalid", `${at}: ${message}`);
}

function object(value: unknown, at: string, required: readonly string[], optional: readonly string[] = []): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(at, "expected an object");
  const obj = value as Obj;
  for (const key of Object.keys(obj)) {
    if (!required.includes(key) && !optional.includes(key)) fail(`${at}.${key}`, "unknown key");
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) fail(`${at}.${key}`, "missing required field");
  }
  return obj;
}

function str(value: unknown, at: string): string {
  if (typeof value !== "string") fail(at, "expected a string");
  return value;
}

function nonBlank(value: unknown, at: string): string {
  const s = str(value, at);
  if (s.trim() === "") fail(at, "must not be blank");
  return s;
}

function optStr(obj: Obj, key: string, at: string): void {
  if (obj[key] !== undefined) str(obj[key], `${at}.${key}`);
}

function oneOf<T extends string>(value: unknown, at: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    fail(at, `expected one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function isoDate(value: unknown, at: string): string {
  const s = str(value, at);
  if (!ISO_DATE.test(s) || Number.isNaN(Date.parse(s))) fail(at, "expected an ISO 8601 date string");
  return s;
}

function nonNegInt(value: unknown, at: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(at, "expected a non-negative safe integer");
  }
  return value;
}

function array(value: unknown, at: string, item: (v: unknown, at: string) => void): void {
  if (!Array.isArray(value)) fail(at, "expected an array");
  for (let i = 0; i < value.length; i++) item(value[i], `${at}[${i}]`);
}

function strArray(value: unknown, at: string): void {
  array(value, at, str);
}

function snapshot(value: unknown, at: string): void {
  const o = object(value, at, ["root", "paths", "digest", "files"]);
  str(o.root, `${at}.root`);
  strArray(o.paths, `${at}.paths`);
  str(o.digest, `${at}.digest`);
  nonNegInt(o.files, `${at}.files`);
}

function receipt(value: unknown, at: string): void {
  const o = object(value, at, [
    "id", "toolCallId", "sessionId", "command", "cwd", "kind", "outcome",
    "exitCode", "summary", "startedAt", "finishedAt", "before", "after", "outputPath",
  ], ["jobId", "harvestedAt", "testEnvironmentIds"]);
  nonBlank(o.id, `${at}.id`);
  str(o.toolCallId, `${at}.toolCallId`);
  str(o.sessionId, `${at}.sessionId`);
  str(o.command, `${at}.command`);
  str(o.cwd, `${at}.cwd`);
  oneOf(o.kind, `${at}.kind`, CHECK_KIND);
  oneOf(o.outcome, `${at}.outcome`, CHECK_OUTCOME);
  if (o.exitCode !== null && (typeof o.exitCode !== "number" || !Number.isSafeInteger(o.exitCode))) {
    fail(`${at}.exitCode`, "expected an integer or null");
  }
  str(o.summary, `${at}.summary`);
  isoDate(o.startedAt, `${at}.startedAt`);
  isoDate(o.finishedAt, `${at}.finishedAt`);
  snapshot(o.before, `${at}.before`);
  snapshot(o.after, `${at}.after`);
  str(o.outputPath, `${at}.outputPath`);
  optStr(o, "jobId", at);
  if (o.harvestedAt !== undefined) isoDate(o.harvestedAt, `${at}.harvestedAt`);
  if (o.testEnvironmentIds !== undefined) strArray(o.testEnvironmentIds, `${at}.testEnvironmentIds`);
}

function link(value: unknown, at: string): void {
  const o = object(value, at, ["id", "description", "paths", "state", "evidence"], ["reason"]);
  nonBlank(o.id, `${at}.id`);
  str(o.description, `${at}.description`);
  strArray(o.paths, `${at}.paths`);
  oneOf(o.state, `${at}.state`, LINK_STATE);
  strArray(o.evidence, `${at}.evidence`);
  optStr(o, "reason", at);
}

function requirement(value: unknown, at: string): void {
  const o = object(value, at, ["id", "text", "owner", "state", "verification", "paths", "links", "evidence"]);
  nonBlank(o.id, `${at}.id`);
  str(o.text, `${at}.text`);
  str(o.owner, `${at}.owner`);
  oneOf(o.state, `${at}.state`, REQUIREMENT_STATE);
  oneOf(o.verification, `${at}.verification`, CHECK_KIND);
  strArray(o.paths, `${at}.paths`);
  array(o.links, `${at}.links`, link);
  strArray(o.evidence, `${at}.evidence`);
}

function principle(value: unknown, at: string): void {
  const o = object(value, at, ["path", "why"]);
  str(o.path, `${at}.path`);
  str(o.why, `${at}.why`);
}

function decision(value: unknown, at: string): void {
  const o = object(value, at, ["id", "choice", "reason", "rejected"]);
  nonBlank(o.id, `${at}.id`);
  str(o.choice, `${at}.choice`);
  str(o.reason, `${at}.reason`);
  strArray(o.rejected, `${at}.rejected`);
}

function finding(value: unknown, at: string): void {
  const o = object(
    value,
    at,
    ["id", "title", "origin", "kind", "severity", "relation", "evidence", "state"],
    ["owner", "disposition", "reason", "followUpTask"],
  );
  nonBlank(o.id, `${at}.id`);
  str(o.title, `${at}.title`);
  str(o.origin, `${at}.origin`);
  oneOf(o.kind, `${at}.kind`, FINDING_KIND);
  oneOf(o.severity, `${at}.severity`, FINDING_SEVERITY);
  oneOf(o.relation, `${at}.relation`, FINDING_RELATION);
  strArray(o.evidence, `${at}.evidence`);
  optStr(o, "owner", at);
  if (o.disposition !== undefined) oneOf(o.disposition, `${at}.disposition`, FINDING_DISPOSITION);
  optStr(o, "reason", at);
  optStr(o, "followUpTask", at);
  oneOf(o.state, `${at}.state`, FINDING_STATE);
}

function testEnvironment(value: unknown, at: string): void {
  const o = object(value, at, ["id", "kind", "ownerSessionId", "createdAt", "state", "attempts"], ["docker", "processGroups"]);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nonBlank(o.id, `${at}.id`))) fail(`${at}.id`, "expected a harness-issued UUID");
  const kind = oneOf(o.kind, `${at}.kind`, ["docker", "compose", "process"]);
  nonBlank(o.ownerSessionId, `${at}.ownerSessionId`);
  isoDate(o.createdAt, `${at}.createdAt`);
  const state = oneOf(o.state, `${at}.state`, ["active", "cleaning", "cleaned", "cleanup_failed"]);
  array(o.attempts, `${at}.attempts`, (value, where) => {
    const attempt = object(value, where, ["at", "stopped", "errors"]);
    isoDate(attempt.at, `${where}.at`);
    strArray(attempt.stopped, `${where}.stopped`); strArray(attempt.errors, `${where}.errors`);
  });
  const attempts = o.attempts as Array<{ errors: string[] }>;
  if (state === "active" && attempts.length || state === "cleaned" && (!attempts.length || attempts.at(-1)!.errors.length) || state === "cleanup_failed" && !attempts.at(-1)?.errors.length) fail(`${at}.state`, "does not match recorded cleanup attempts");
  if (kind === "process") {
    if (o.docker !== undefined) fail(`${at}.docker`, "a process lease cannot own Docker resources");
    const pids = new Set<number>();
    array(o.processGroups, `${at}.processGroups`, (value, where) => {
      const group = object(value, where, ["pid", "startTime"]);
      const pid = nonNegInt(group.pid, `${where}.pid`);
      if (pid <= 1 || pids.has(pid)) fail(`${where}.pid`, "expected a unique non-system group leader");
      pids.add(pid);
      if (!/^\d+$/.test(nonBlank(group.startTime, `${where}.startTime`))) fail(`${where}.startTime`, "expected native process start ticks");
    });
  } else {
    if (o.processGroups !== undefined) fail(`${at}.processGroups`, "a Docker lease cannot own processes");
    const docker = object(o.docker, `${at}.docker`, ["daemonId"]);
    nonBlank(docker.daemonId, `${at}.docker.daemonId`);
  }
}

function assertEnvironmentTransition(before: TaskRecord, after: TaskRecord): void {
  for (const previous of before.testEnvironments ?? []) {
    const next = after.testEnvironments?.find(item => item.id === previous.id);
    if (!next) throw new Error("Owned environment records cannot be deleted");
    for (const key of ["id", "kind", "ownerSessionId", "createdAt", "docker"] as const) {
      if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) throw new Error(`Owned environment ${key} is immutable`);
    }
    if (previous.state === "cleaned" && JSON.stringify(previous) !== JSON.stringify(next)) throw new Error("A cleaned environment cannot be reopened or rewritten");
    if (next.state === "active" && previous.state !== "active") throw new Error("A closing environment cannot be reactivated");
    if (next.attempts.length < previous.attempts.length || next.attempts.length > previous.attempts.length + 1 ||
        JSON.stringify(previous.attempts) !== JSON.stringify(next.attempts.slice(0, previous.attempts.length))) throw new Error("Cleanup attempts are append-only");
    if (next.attempts.length > previous.attempts.length && previous.state !== "cleaning") throw new Error("Cleanup must be recorded before executing teardown");
    const groups = previous.processGroups ?? [];
    if (JSON.stringify(groups) !== JSON.stringify((next.processGroups ?? []).slice(0, groups.length))) throw new Error("Registered process identities are immutable");
    if (previous.state !== "active" && JSON.stringify(previous.processGroups) !== JSON.stringify(next.processGroups)) throw new Error("Cannot register processes while an environment is closing");
  }
}

const TASK_REQUIRED = [
  "version", "id", "revision", "root", "ownerSessionId", "status", "intent", "nonGoals",
  "requirements", "principles", "decisions", "findings", "receipts", "deadEnds",
  "nextAction", "createdAt", "updatedAt",
] as const;
const TASK_OPTIONAL = ["parentTaskId", "pauseReason", "repairAuthorized", "contract", "repairPlan", "deployments", "executionRequired", "coverageRequired", "coverageReviews", "testEnvironments"] as const;

export function validateTaskRecord(value: unknown): TaskRecord {
  const at = "task";
  const o = object(value, at, TASK_REQUIRED, TASK_OPTIONAL);
  if (o.version !== 1) fail(`${at}.version`, "expected 1");
  nonBlank(o.id, `${at}.id`);
  nonNegInt(o.revision, `${at}.revision`);
  const root = nonBlank(o.root, `${at}.root`);
  if (!path.isAbsolute(root)) fail(`${at}.root`, "must be an absolute path");
  if (path.resolve(root) !== root) fail(`${at}.root`, "must be a normalized absolute path");
  nonBlank(o.ownerSessionId, `${at}.ownerSessionId`);
  optStr(o, "parentTaskId", at);
  if (o.repairAuthorized !== undefined && typeof o.repairAuthorized !== "boolean") fail(`${at}.repairAuthorized`, "expected boolean");
  oneOf(o.status, `${at}.status`, TASK_STATUS);
  nonBlank(o.intent, `${at}.intent`);
  strArray(o.nonGoals, `${at}.nonGoals`);
  array(o.requirements, `${at}.requirements`, requirement);
  array(o.principles, `${at}.principles`, principle);
  array(o.decisions, `${at}.decisions`, decision);
  array(o.findings, `${at}.findings`, finding);
  array(o.receipts, `${at}.receipts`, receipt);
  strArray(o.deadEnds, `${at}.deadEnds`);
  str(o.nextAction, `${at}.nextAction`);
  optStr(o, "pauseReason", at);
  isoDate(o.createdAt, `${at}.createdAt`);
  isoDate(o.updatedAt, `${at}.updatedAt`);
  if (o.testEnvironments !== undefined) {
    array(o.testEnvironments, `${at}.testEnvironments`, testEnvironment);
    const environments = o.testEnvironments as TaskRecord["testEnvironments"];
    if (new Set(environments!.map(item => item.id)).size !== environments!.length) fail(`${at}.testEnvironments`, "duplicate ownership ID");
  }
  if (o.repairPlan !== undefined) {
    const p = object(o.repairPlan, `${at}.repairPlan`, ["contractRevision", "findingIds", "symptom", "cause", "evidence", "change", "preserves", "checks"]);
    nonNegInt(p.contractRevision, `${at}.repairPlan.contractRevision`);
    for (const key of ["symptom", "cause", "change"]) nonBlank(p[key], `${at}.repairPlan.${key}`);
    for (const key of ["findingIds", "evidence", "preserves"]) strArray(p[key], `${at}.repairPlan.${key}`);
    array(p.checks, `${at}.repairPlan.checks`, (value, where) => {
      const c = object(value, where, ["requirementId", "assertionIds"]);
      nonBlank(c.requirementId, `${where}.requirementId`);
      strArray(c.assertionIds, `${where}.assertionIds`);
    });
  }
  if (o.deployments !== undefined) array(o.deployments, `${at}.deployments`, (value, where) => {
    const d = object(value, where, ["target", "revision", "state", "at"], ["receiptId"]);
    nonBlank(d.target, `${where}.target`);
    nonBlank(d.revision, `${where}.revision`);
    oneOf(d.state, `${where}.state`, ["reported", "execution_recorded"]);
    optStr(d, "receiptId", where);
    isoDate(d.at, `${where}.at`);
  });
  for (const key of ["executionRequired", "coverageRequired"]) {
    if (o[key] !== undefined && o[key] !== true) fail(`${at}.${key}`, "expected true when enabled");
  }
  if (o.coverageReviews !== undefined) array(o.coverageReviews, `${at}.coverageReviews`, (value, where) => {
    const review = object(value, where, ["id", "binding", "phase", "requestedAt", "packetPath"], ["reviewerId", "reviewerSessionId", "finishedAt", "assessment"]);
    for (const key of ["id", "binding", "packetPath"]) nonBlank(review[key], `${where}.${key}`);
    oneOf(review.phase, `${where}.phase`, ["intake", "completion"]);
    isoDate(review.requestedAt, `${where}.requestedAt`);
    if (review.finishedAt !== undefined) isoDate(review.finishedAt, `${where}.finishedAt`);
    optStr(review, "reviewerId", where);
    optStr(review, "reviewerSessionId", where);
  });
  if (o.contract !== undefined) {
    try { validateContract(o.contract, o.requirements as TaskRecord["requirements"]); }
    catch (error) { fail(`${at}.contract`, error instanceof Error ? error.message : String(error)); }
  }
  return structuredClone(o) as unknown as TaskRecord;
}

// ---------------------------------------------------------------------------
// Store

interface TaskRow {
  id: string;
  root: string;
  owner_session_id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  json: string;
  contract_json?: string | null;
}

const SCHEMA_VERSION = 1;
const COLUMNS = "id, root, owner_session_id, revision, created_at, updated_at, json";

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function lstatOrUndefined(file: string): Stats | undefined {
  try {
    return lstatSync(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function assertRegularFile(file: string, stat: Stats): void {
  if (stat.isSymbolicLink()) throw new TaskStoreError("unsafe_path", `${file} is a symlink`);
  if (!stat.isFile()) throw new TaskStoreError("unsafe_path", `${file} is not a regular file`);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function nextTimestamp(previous: string): string {
  const prev = Date.parse(previous);
  const now = Date.now();
  return new Date(Number.isNaN(prev) || now > prev ? now : prev + 1).toISOString();
}

function decodeRow(row: TaskRow): TaskRecord {
  let record: TaskRecord;
  try {
    const value = JSON.parse(row.json);
    if (row.contract_json != null) value.contract = JSON.parse(row.contract_json);
    record = validateTaskRecord(value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new TaskStoreError("corrupt", `task ${JSON.stringify(row.id)} is corrupt: ${detail}`, { cause: error });
  }
  const mismatch =
    record.id !== row.id ? "id" :
    record.root !== row.root ? "root" :
    record.ownerSessionId !== row.owner_session_id ? "owner_session_id" :
    record.revision !== row.revision ? "revision" :
    record.createdAt !== row.created_at ? "created_at" :
    record.updatedAt !== row.updated_at ? "updated_at" :
    undefined;
  if (mismatch !== undefined) {
    throw new TaskStoreError("corrupt", `task ${JSON.stringify(row.id)} is corrupt: column ${mismatch} does not match json`);
  }
  return record;
}

export class TaskStore {
  #db: Database | undefined;

  constructor(file: string) {
    if (typeof file !== "string" || !path.isAbsolute(file)) {
      throw new TaskStoreError("unsafe_path", `task store path must be absolute: ${String(file)}`);
    }
    const dir = path.dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);

    const existing = lstatOrUndefined(file);
    if (existing) {
      assertRegularFile(file, existing);
    } else {
      closeSync(openSync(file, "a", 0o600));
      // Re-check: "a" follows symlinks, so a racing swap must not slip through.
      assertRegularFile(file, lstatSync(file));
    }
    for (const side of [`${file}-wal`, `${file}-shm`]) {
      const stat = lstatOrUndefined(side);
      if (stat) assertRegularFile(side, stat);
    }

    const db = new Database(file, { strict: true });
    try {
      db.run("PRAGMA busy_timeout = 5000");
      const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get();
      if (mode?.journal_mode?.toLowerCase() !== "wal") {
        throw new TaskStoreError("schema", `could not enable WAL journal mode (got ${String(mode?.journal_mode)})`);
      }
      db.run("PRAGMA foreign_keys = ON");
      db.run("PRAGMA synchronous = NORMAL");
      for (const target of [file, `${file}-wal`, `${file}-shm`]) {
        const stat = lstatOrUndefined(target);
        if (!stat) continue;
        assertRegularFile(target, stat);
        chmodSync(target, 0o600);
      }
      TaskStore.#ensureSchema(db);
      TaskStore.#ensureContractSchema(db);
    } catch (error) {
      db.close();
      throw error;
    }
    this.#db = db;
  }

  static #userVersion(db: Database): number {
    return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  }

  static #ensureSchema(db: Database): void {
    const check = (version: number): void => {
      if (version !== 0 && version !== SCHEMA_VERSION) {
        throw new TaskStoreError("schema", `unsupported task store schema version ${version}`);
      }
    };
    const initial = TaskStore.#userVersion(db);
    check(initial);
    if (initial === SCHEMA_VERSION) return;
    db.transaction(() => {
      const version = TaskStore.#userVersion(db);
      check(version);
      if (version === SCHEMA_VERSION) return;
      db.run(
        "CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, root TEXT NOT NULL, owner_session_id TEXT NOT NULL, " +
          "revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, json TEXT NOT NULL) STRICT",
      );
      db.run("CREATE INDEX IF NOT EXISTS tasks_root ON tasks(root)");
      db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }).immediate();
  }

  static #ensureContractSchema(db: Database): void {
    // Additive, versioned side tables keep v1 task JSON readable by live older hosts.
    db.transaction(() => {
      db.run("CREATE TABLE IF NOT EXISTS task_contracts(task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, version INTEGER NOT NULL CHECK(version = 1), json TEXT NOT NULL) STRICT");
      db.run("CREATE TABLE IF NOT EXISTS request_sources(id TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT");
      db.run("CREATE TABLE IF NOT EXISTS test_reports(task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, receipt_id TEXT NOT NULL, json TEXT NOT NULL, summary TEXT NOT NULL, PRIMARY KEY(task_id, receipt_id)) STRICT");
    }).immediate();
  }

  #saveContract(db: Database, task: TaskRecord, previous?: TaskContract): void {
    if (!task.contract) return;
    for (let i = previous?.sources.length ?? 0; i < task.contract.sources.length; i++) {
      const reference = task.contract.sources[i];
      const source = this.getSource(reference.id);
      if (!source || JSON.stringify(sourceReference(source)) !== JSON.stringify(reference)) {
        throw new TaskStoreError("invalid", `task.contract: source ${reference.id} was not captured by this store`);
      }
    }
    for (const [id, reference] of Object.entries(task.contract.testReports ?? {})) {
      if (previous?.testReports?.[id]) continue;
      const captured = db.query<{ summary: string }, [string, string]>("SELECT summary FROM test_reports WHERE task_id = ? AND receipt_id = ?").get(task.id, id);
      if (!captured || captured.summary !== JSON.stringify(reference)) throw new TaskStoreError("invalid", `task.contract: report ${id} was not captured by this store`);
    }
    for (const baseline of task.contract.baselines?.slice(previous?.baselines?.length ?? 0) ?? []) {
      const origin = baseline.taskId === task.id ? task : this.get(baseline.taskId);
      const reference = origin?.contract?.testReports?.[baseline.receiptId];
      const receipt = origin?.receipts.find(item => item.id === baseline.receiptId);
      const captured = db.query<{ summary: string }, [string, string]>("SELECT summary FROM test_reports WHERE task_id = ? AND receipt_id = ?").get(baseline.taskId, baseline.receiptId);
      if (!origin || origin.root !== task.root || !receipt || !reference || !captured || captured.summary !== JSON.stringify(reference) || JSON.stringify(baseline.before) !== JSON.stringify(receipt.before)) throw new TaskStoreError("invalid", `task.contract: baseline ${baseline.id} lacks its original native receipt/report`);
      if (baseline.taskId !== task.id && !origin.contract?.baselines?.some(item => JSON.stringify(item) === JSON.stringify(baseline))) throw new TaskStoreError("invalid", `task.contract: inherited baseline ${baseline.id} differs from its immutable origin`);
    }
    for (const comparison of task.contract.comparisons?.slice(previous?.comparisons?.length ?? 0) ?? []) {
      if (!task.receipts.some(item => item.id === comparison.receiptId) || !task.contract.testReports?.[comparison.receiptId]) throw new TaskStoreError("invalid", `task.contract: comparison ${comparison.receiptId} lacks its native receipt/report`);
    }
    db.query("INSERT INTO task_contracts(task_id, version, json) VALUES (?, 1, ?) ON CONFLICT(task_id) DO UPDATE SET json = excluded.json")
      .run(task.id, JSON.stringify(task.contract));
  }

  putSource(value: RequestSource): RequestSource {
    try { validateSource(value); }
    catch (error) { throw new TaskStoreError("invalid", error instanceof Error ? error.message : String(error)); }
    const db = this.#open();
    return db.transaction(() => {
      const existing = this.getSource(value.id);
      if (existing) {
        if (existing.digest !== value.digest || existing.text !== value.text) throw new TaskStoreError("immutable", "original request sources cannot be rewritten");
        return existing;
      }
      db.query("INSERT INTO request_sources(id, json) VALUES (?, ?)").run(value.id, JSON.stringify(value));
      return structuredClone(value);
    }).immediate();
  }

  getSource(id: string): RequestSource | undefined {
    const row = this.#open().query<{ json: string }, [string]>("SELECT json FROM request_sources WHERE id = ?").get(id);
    if (!row) return;
    try {
      const source = JSON.parse(row.json);
      validateSource(source);
      if (source.id !== id) throw new Error("source row identity mismatch");
      return source;
    } catch (error) { throw new TaskStoreError("corrupt", `source ${id}: ${error instanceof Error ? error.message : String(error)}`); }
  }

  putTestReport(taskId: string, receiptId: string, value: TestReport): TestReportReference {
    try { validateTestReport(value); }
    catch (error) { throw new TaskStoreError("invalid", error instanceof Error ? error.message : String(error)); }
    if (!taskId.trim() || !receiptId.trim()) throw new TaskStoreError("invalid", "report task/receipt identity is required");
    const db = this.#open();
    const json = JSON.stringify(value);
    const reference = testReportReference(value);
    return db.transaction(() => {
      const existing = db.query<{ json: string }, [string, string]>("SELECT json FROM test_reports WHERE task_id = ? AND receipt_id = ?").get(taskId, receiptId);
      if (existing && existing.json !== json) throw new TaskStoreError("immutable", "native test reports cannot be rewritten");
      if (!existing) db.query("INSERT INTO test_reports(task_id, receipt_id, json, summary) VALUES (?, ?, ?, ?)").run(taskId, receiptId, json, JSON.stringify(reference));
      return reference;
    }).immediate();
  }

  getTestReport(taskId: string, receiptId: string): TestReport | undefined {
    const row = this.#open().query<{ json: string }, [string, string]>("SELECT json FROM test_reports WHERE task_id = ? AND receipt_id = ?").get(taskId, receiptId);
    if (!row) return;
    try {
      const report: unknown = JSON.parse(row.json);
      validateTestReport(report);
      return report;
    } catch (error) { throw new TaskStoreError("corrupt", `report ${receiptId}: ${error instanceof Error ? error.message : String(error)}`); }
  }

  #baseJSON(task: TaskRecord): string {
    if (!task.contract) return JSON.stringify(task);
    const { contract: _contract, ...base } = task;
    return JSON.stringify(base);
  }

  #open(): Database {
    if (!this.#db) throw new TaskStoreError("invalid", "task store is closed");
    return this.#db;
  }

  #row(db: Database, id: string): TaskRow | undefined {
    return db.query<TaskRow, [string]>(`SELECT ${COLUMNS}, (SELECT json FROM task_contracts WHERE task_id = tasks.id) AS contract_json FROM tasks WHERE id = ?`).get(id) ?? undefined;
  }

  create(record: TaskRecord): TaskRecord {
    const db = this.#open();
    const task = validateTaskRecord(record);
    let real: string;
    try {
      real = realpathSync(task.root);
    } catch (error) {
      throw new TaskStoreError("invalid", `task.root: cannot resolve ${task.root}`, { cause: error });
    }
    if (real !== task.root) {
      throw new TaskStoreError("invalid", `task.root: must be the real path (${real}), got ${task.root}`);
    }
    const now = new Date().toISOString();
    task.revision = 0;
    task.createdAt = now;
    task.updatedAt = now;
    try {
      const insert = () => {
        db.query(`INSERT INTO tasks (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
          task.id, task.root, task.ownerSessionId, task.revision, task.createdAt, task.updatedAt, this.#baseJSON(task),
        );
        this.#saveContract(db, task);
      };
      if (task.contract) db.transaction(insert).immediate(); else insert();
    } catch (error) {
      if (errorCode(error) === "SQLITE_CONSTRAINT_PRIMARYKEY") {
        throw new TaskStoreError("duplicate", `task ${JSON.stringify(task.id)} already exists`, { cause: error });
      }
      throw error;
    }
    return task;
  }

  get(id: string): TaskRecord | undefined {
    const row = this.#row(this.#open(), id);
    return row ? decodeRow(row) : undefined;
  }

  list(root?: string): TaskRecord[] {
    const db = this.#open();
    const rows =
      root === undefined
        ? db.query<TaskRow, []>(`SELECT ${COLUMNS}, (SELECT json FROM task_contracts WHERE task_id = tasks.id) AS contract_json FROM tasks ORDER BY created_at, id`).all()
        : db.query<TaskRow, [string]>(`SELECT ${COLUMNS}, (SELECT json FROM task_contracts WHERE task_id = tasks.id) AS contract_json FROM tasks WHERE root = ? ORDER BY created_at, id`).all(root);
    return rows.map(decodeRow);
  }

  /** Reads and decodes a row inside the caller's transaction, enforcing the optional revision. */
  #load(db: Database, id: string, expectedRevision: number | undefined): TaskRecord {
    const row = this.#row(db, id);
    if (!row) throw new TaskStoreError("not_found", `task ${JSON.stringify(id)} not found`);
    const current = decodeRow(row);
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      throw new TaskStoreError(
        "conflict",
        `task ${JSON.stringify(id)} is at revision ${current.revision}, expected ${expectedRevision}`,
      );
    }
    return current;
  }

  /** Bumps revision/updatedAt on `next` and writes it with an optimistic revision guard. */
  #write(db: Database, current: TaskRecord, next: TaskRecord): TaskRecord {
    next.revision = current.revision + 1;
    next.updatedAt = nextTimestamp(current.updatedAt);
    const stored = validateTaskRecord(next);
    const result = db
      .query(
        `UPDATE tasks SET owner_session_id = ?, revision = ?, updated_at = ?, json = ? WHERE id = ? AND revision = ?`,
      )
      .run(stored.ownerSessionId, stored.revision, stored.updatedAt, this.#baseJSON(stored), current.id, current.revision);
    if (result.changes !== 1) {
      throw new TaskStoreError("conflict", `task ${JSON.stringify(current.id)} changed concurrently`);
    }
    this.#saveContract(db, stored, current.contract);
    return stored;
  }

  mutate(id: string, expectedRevision: number | undefined, update: (draft: TaskRecord) => void): TaskRecord {
    const db = this.#open();
    return db.transaction((): TaskRecord => {
      const current = this.#load(db, id, expectedRevision);
      const draft = structuredClone(current);
      const returned: unknown = update(draft);
      if (isThenable(returned)) {
        // Swallow the late outcome; the draft is discarded either way.
        returned.then(undefined, () => {});
        throw new TaskStoreError("invalid", "mutate update callback must be synchronous (returned a thenable)");
      }
      const next = validateTaskRecord(draft);
      try { assertContractTransition(current.contract, next.contract); assertEnvironmentTransition(current, next); }
      catch (error) { throw new TaskStoreError("immutable", error instanceof Error ? error.message : String(error)); }
      for (const key of ["version", "id", "root", "ownerSessionId", "createdAt"] as const) {
        if (next[key] !== current[key]) {
          throw new TaskStoreError("immutable", `task.${key}: cannot be changed by mutate`);
        }
      }
      return this.#write(db, current, next);
    }).immediate();
  }

  claim(id: string, expectedRevision: number, ownerSessionId: string): TaskRecord {
    const db = this.#open();
    if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new TaskStoreError("invalid", "claim: expectedRevision must be a non-negative safe integer");
    }
    if (typeof ownerSessionId !== "string" || ownerSessionId.trim() === "") {
      throw new TaskStoreError("invalid", "claim: ownerSessionId must be a nonblank string");
    }
    return db.transaction((): TaskRecord => {
      const current = this.#load(db, id, expectedRevision);
      if (current.status !== "queued" && current.status !== "paused") {
        throw new TaskStoreError(
          "not_claimable",
          `task ${JSON.stringify(id)} is ${current.status}; only queued or paused tasks can be claimed`,
        );
      }
      const next = structuredClone(current);
      next.ownerSessionId = ownerSessionId;
      next.status = "active";
      delete next.pauseReason;
      next.decisions.push({
        id: `claim-r${current.revision + 1}`,
        choice: `ownership transferred from ${current.ownerSessionId} to ${ownerSessionId}`,
        reason: `explicit claim of ${current.status} task at revision ${current.revision}`,
        rejected: [],
      });
      return this.#write(db, current, next);
    }).immediate();
  }

  close(): void {
    const db = this.#db;
    this.#db = undefined;
    db?.close();
  }
}
