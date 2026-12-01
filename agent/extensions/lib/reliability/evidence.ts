import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { CheckKind, Receipt, ResultEvaluation, Snapshot } from "./types.ts";

/** Hard bounds: exceeding either throws; a snapshot is never partial. */
const MAX_ENTRIES = 20_000;
const MAX_BYTES = 2 * 1024 ** 3;
const CHUNK = 64 * 1024;

/** Generated/dependency dirs skipped during directory walks (explicit requests still hash them). */
const SKIP_DIRS: Record<string, true> = {
	node_modules: true, ".git": true, dist: true, build: true, out: true, coverage: true, ".next": true, ".turbo": true,
	".cache": true, __pycache__: true, ".venv": true, target: true,
};

const SECRET_FILE = /^(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519)(\..*)?)$/i;

interface WalkState {
	realRoot: string;
	entries: Set<string>;
	bytes: number;
	buf: Buffer;
}

function toRel(realRoot: string, abs: string): string {
	const rel = path.relative(realRoot, abs);
	return rel === "" ? "." : rel.split(path.sep).join("/");
}

function inside(realRoot: string, abs: string): boolean {
	const rel = path.relative(realRoot, abs);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normalizeRequest(realRoot: string, p: string): string {
	if (typeof p !== "string" || p.includes("\0")) throw new Error(`invalid snapshot path: ${JSON.stringify(p)}`);
	const abs = path.resolve(realRoot, p);
	if (!inside(realRoot, abs)) throw new Error(`snapshot path escapes root: ${p}`);
	return toRel(realRoot, abs);
}

function add(state: WalkState, line: string): void {
	state.entries.add(line);
	if (state.entries.size > MAX_ENTRIES) throw new Error(`snapshot limit exceeded: more than ${MAX_ENTRIES} entries`);
}

function hashFile(state: WalkState, abs: string, expectedSize: number): string {
	if (state.bytes + expectedSize > MAX_BYTES) throw new Error(`snapshot limit exceeded: more than ${MAX_BYTES} bytes`);
	const hash = createHash("sha256");
	const fd = fs.openSync(abs, "r");
	let total = 0;
	try {
		for (;;) {
			const n = fs.readSync(fd, state.buf, 0, CHUNK, null);
			if (n === 0) break;
			total += n;
			if (total > expectedSize) break;
			hash.update(state.buf.subarray(0, n));
		}
	} finally {
		fs.closeSync(fd);
	}
	if (total !== expectedSize) throw new Error(`file changed while hashing: ${toRel(state.realRoot, abs)}`);
	state.bytes += total;
	return hash.digest("hex");
}

function mode(st: fs.Stats): string {
	return (st.mode & 0o7777).toString(8).padStart(4, "0");
}

/** Records the link and checks containment; never follows it. Returns the contained target path or null. */
function recordLink(state: WalkState, abs: string, rel: string): string | null {
	const text = fs.readlinkSync(abs);
	let target: string;
	try {
		target = fs.realpathSync(abs);
	} catch {
		// Dangling or looping link: check lexical target containment instead.
		const lexical = path.resolve(path.dirname(abs), text);
		if (!inside(state.realRoot, lexical)) throw new Error(`symlink escapes root: ${rel} -> ${text}`);
		add(state, `link ${rel} -> ${text} (dangling)`);
		return null;
	}
	if (!inside(state.realRoot, target)) throw new Error(`symlink escapes root: ${rel} -> ${text}`);
	add(state, `link ${rel} -> ${text}`);
	return target;
}

function visit(state: WalkState, abs: string, rel: string, explicit: boolean): void {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(abs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
			add(state, `absent ${rel}`);
			return;
		}
		throw error;
	}
	if (st.isSymbolicLink()) {
		const target = recordLink(state, abs, rel);
		// Hash contained file targets even in a directory walk. Directory aliases cannot
		// vouch for their target contents: require the caller to watch the real directory.
		if (target) {
			const tst = fs.statSync(target);
			if (tst.isDirectory()) throw new Error(`directory symlink needs a real watched path: ${rel}`);
			if (tst.isFile()) visitFile(state, target, `${rel}@target`, tst);
		}
		return;
	}
	if (st.isFile()) {
		visitFile(state, abs, rel, st);
		return;
	}
	if (st.isDirectory()) {
		add(state, `dir ${rel} ${mode(st)}`);
		const names = fs.readdirSync(abs).sort();
		for (const name of names) {
			if (name.startsWith(".") || Object.hasOwn(SKIP_DIRS, name)) continue;
			const childRel = rel === "." ? name : `${rel}/${name}`;
			visit(state, path.join(abs, name), childRel, false);
		}
		return;
	}
	add(state, `other ${rel} ${st.mode & 0o170000}`);
}

function visitFile(state: WalkState, abs: string, rel: string, st: fs.Stats): void {
	if (SECRET_FILE.test(path.basename(abs))) {
		// Secret-looking files are never read; change detection is size+mtime only.
		add(state, `secret ${rel} ${mode(st)} ${st.size} ${st.mtimeMs}`);
		return;
	}
	const digest = hashFile(state, abs, st.size);
	add(state, `file ${rel} ${mode(st)} ${st.size} ${digest}`);
}

/**
 * Deterministic SHA-256 snapshot of `paths` under `root`. An empty path list means the whole root.
 * Throws on containment violations, limits, or files changing mid-hash; never returns partial proof.
 */
export function snapshot(root: string, paths: string[]): Snapshot {
	const realRoot = fs.realpathSync(path.resolve(root));
	if (!fs.statSync(realRoot).isDirectory()) throw new Error(`snapshot root is not a directory: ${root}`);
	const requested = [...new Set((paths.length === 0 ? ["."] : paths).map((p) => normalizeRequest(realRoot, p)))].sort();
	const state: WalkState = { realRoot, entries: new Set(), bytes: 0, buf: Buffer.allocUnsafe(CHUNK) };
	for (const rel of requested) {
		const abs = rel === "." ? realRoot : path.join(realRoot, rel);
		// Reject requests reached through a symlinked ancestor that leaves the root (checked on the nearest existing ancestor).
		let ancestor = path.dirname(abs);
		while (rel !== "." && !fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
		if (rel !== "." && !inside(realRoot, fs.realpathSync(ancestor))) throw new Error(`snapshot path escapes root: ${rel}`);
		visit(state, abs, rel, true);
	}
	const lines = [...state.entries].sort();
	const digest = createHash("sha256").update(lines.join("\n")).digest("hex");
	const files = lines.filter((line) => line.startsWith("file ")).length;
	return { root: realRoot, paths: requested, digest, files };
}

export function snapshotEqual(a: Snapshot, b: Snapshot): boolean {
	return (
		a.root === b.root &&
		a.digest === b.digest &&
		a.files === b.files &&
		a.paths.length === b.paths.length &&
		a.paths.every((p, i) => p === b.paths[i])
	);
}

function isSnapshot(v: unknown): v is Snapshot {
	const s = v as Snapshot;
	return (
		typeof s === "object" && s !== null && typeof s.root === "string" && typeof s.digest === "string" &&
		typeof s.files === "number" && Array.isArray(s.paths) && s.paths.every((p) => typeof p === "string")
	);
}

/** True only for a passed receipt whose before/after match and whose files are unchanged now. */
export function receiptFresh(receipt: Receipt): boolean {
	try {
		if (!receipt || receipt.outcome !== "passed" || !isSnapshot(receipt.before) || !isSnapshot(receipt.after)) return false;
		if (!snapshotEqual(receipt.before, receipt.after)) return false;
		return snapshotEqual(snapshot(receipt.after.root, receipt.after.paths), receipt.after);
	} catch {
		return false;
	}
}

type Native =
	| { state: "ok"; exitCode: 0; text: string }
	| { state: "failed" | "incomplete"; exitCode: number | null; summary: string };

/**
 * Reads only authoritative native bash metadata (OMP 18.20.3 shape `{content, details, isError}`).
 * Foreground success omits `details.exitCode` and carries `details.wallTimeMs`; a nonzero exit sets
 * `details.exitCode` plus `isError`; timeouts set `details.timedOut`; background/service starts set
 * `details.async` / `details.service`. Model-authored keys such as `outcome` or `passed` are ignored.
 */
function readNative(result: unknown): Native {
	if (typeof result !== "object" || result === null || !("content" in result) || !Array.isArray(result.content)) {
		return { state: "incomplete", exitCode: null, summary: "not an OMP bash result" };
	}
	const content: unknown[] = result.content;
	const isError = "isError" in result ? result.isError : undefined;
	const rawDetails = "details" in result ? result.details : undefined;
	// Plain record view of an object value; every field below is type-checked before use.
	const details: Record<string, unknown> = typeof rawDetails === "object" && rawDetails !== null ? { ...rawDetails } : {};
	const texts: string[] = [];
	for (const block of content) {
		if (typeof block === "object" && block !== null && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
			texts.push(block.text);
		}
	}
	const text = texts.join("\n");
	const firstLine = text.split("\n").find((line) => line.trim() !== "")?.trim().slice(0, 200) ?? "";
	if (details.async !== undefined) {
		const job = details.async;
		const jobId = typeof job === "object" && job !== null && "jobId" in job ? String(job.jobId) : "?";
		const state = typeof job === "object" && job !== null && "state" in job ? String(job.state) : "unknown";
		return { state: "incomplete", exitCode: null, summary: `background job ${jobId} is ${state}; not a finished result` };
	}
	if (details.service !== undefined) return { state: "incomplete", exitCode: null, summary: "service start is not a finished check" };
	if (details.timedOut === true) {
		const secs = typeof details.timeoutSeconds === "number" ? ` after ${details.timeoutSeconds}s` : "";
		return { state: "failed", exitCode: null, summary: `command timed out${secs}` };
	}
	if (details.exitCode !== undefined && typeof details.exitCode !== "number") {
		return { state: "incomplete", exitCode: null, summary: "malformed exit status" };
	}
	if (typeof details.exitCode === "number" && details.exitCode !== 0) {
		return { state: "failed", exitCode: details.exitCode, summary: `exit code ${details.exitCode}` };
	}
	if (isError === true) return { state: "failed", exitCode: null, summary: `tool error: ${firstLine || "(no output)"}` };
	if (isError !== undefined && isError !== false) return { state: "incomplete", exitCode: null, summary: "malformed isError flag" };
	const finite = details.exitCode === 0 || (typeof details.wallTimeMs === "number" && Number.isFinite(details.wallTimeMs));
	if (!finite) return { state: "incomplete", exitCode: null, summary: "no reliable exit status" };
	return { state: "ok", exitCode: 0, text };
}

interface Tally {
	runner: string;
	passed: number;
	failed: number;
	skipped: number;
	/** Collection/load errors; any nonzero fails the run. */
	errors: number;
}

function num(match: RegExpMatchArray | null | undefined, group = 1): number {
	return match?.[group] ? Number.parseInt(match[group], 10) : 0;
}

/** Bun: per-run `N pass` / `N fail` / `N skip` / `N todo` lines and `Ran N tests across M files.` */
function parseBun(text: string): Tally | null {
	if (!/^\s*Ran \d+ tests? across \d+ files?/m.test(text) && !(/^\s*\d+ pass\s*$/m.test(text) && /^\s*\d+ fail\s*$/m.test(text))) return null;
	const t: Tally = { runner: "bun", passed: 0, failed: 0, skipped: 0, errors: 0 };
	for (const m of text.matchAll(/^\s*(\d+) (pass|fail|skip|todo)\s*$/gm)) {
		const n = Number.parseInt(m[1], 10);
		if (m[2] === "pass") t.passed += n;
		else if (m[2] === "fail") t.failed += n;
		else t.skipped += n;
	}
	for (const m of text.matchAll(/^\s*(\d+) errors?\s*$/gm)) t.errors += Number.parseInt(m[1], 10);
	return t;
}

/** Jest: `Tests: 1 failed, 2 skipped, 3 passed, 6 total` and `Test Suites: 1 failed, ...`. */
function parseJest(text: string): Tally | null {
	const lines = [...text.matchAll(/^\s*Tests:\s+(.*\d+ total.*)$/gm)];
	const suites = [...text.matchAll(/^\s*Test Suites:\s+(.*\d+ total.*)$/gm)];
	if (lines.length === 0 && suites.length === 0) return null;
	const t: Tally = { runner: "jest", passed: 0, failed: 0, skipped: 0, errors: 0 };
	for (const [, body] of lines) {
		t.passed += num(body.match(/(\d+) passed/));
		t.failed += num(body.match(/(\d+) failed/));
		t.skipped += num(body.match(/(\d+) skipped/)) + num(body.match(/(\d+) todo/));
	}
	// A suite that fails to load has no test lines but still counts as failed in `Test Suites`.
	for (const [, body] of suites) t.errors += num(body.match(/(\d+) failed/));
	return t;
}

/** Vitest: `Test Files  1 failed | 2 passed (3)` and `Tests  1 failed | 5 passed | 1 skipped (7)`. */
function parseVitest(text: string): Tally | null {
	const lines = [...text.matchAll(/^\s*Tests\s{2,}(.*\(\d+\))\s*$/gm)];
	const files = [...text.matchAll(/^\s*Test Files\s{2,}(.*\(\d+\))\s*$/gm)];
	if (lines.length === 0 && files.length === 0) return null;
	const t: Tally = { runner: "vitest", passed: 0, failed: 0, skipped: 0, errors: 0 };
	for (const [, body] of lines) {
		t.passed += num(body.match(/(\d+) passed/));
		t.failed += num(body.match(/(\d+) failed/));
		t.skipped += num(body.match(/(\d+) skipped/)) + num(body.match(/(\d+) todo/));
	}
	for (const [, body] of files) t.errors += num(body.match(/(\d+) failed/));
	for (const m of text.matchAll(/^\s*Errors\s{2,}(\d+) errors?/gm)) t.errors += Number.parseInt(m[1], 10);
	return t;
}

/** pytest: `==== 3 passed, 1 skipped in 0.12s ====` (or `-q` form without rules), `no tests ran`, collection `N error(s)`. */
function parsePytest(text: string): Tally | null {
	const t: Tally = { runner: "pytest", passed: 0, failed: 0, skipped: 0, errors: 0 };
	let recognized = false;
	for (const [, body] of text.matchAll(/^(?:=+ )?(.+?) in [\d.]+s(?: \([^)]*\))?(?: =+)?\s*$/gm)) {
		const parts = body.split(", ");
		const known = parts.every((part) => /^(no tests ran|\d+ (passed|failed|errors?|skipped|xfailed|xpassed|deselected|warnings?))$/.test(part));
		if (!known) continue;
		recognized = true;
		for (const m of body.matchAll(/(\d+) (passed|failed|errors?|skipped|xfailed|xpassed|deselected)\b/g)) {
			const n = Number.parseInt(m[1], 10);
			if (m[2] === "passed") t.passed += n;
			else if (m[2] === "failed") t.failed += n;
			else if (m[2].startsWith("error")) t.errors += n;
			// skipped/xfailed/xpassed/deselected never count as passing evidence.
			else t.skipped += n;
		}
	}
	return recognized ? t : null;
}

/** Python unittest: `Ran N tests in Xs` then `OK`, `OK (skipped=N)`, `FAILED (failures=N, errors=M)`, or `NO TESTS RAN`. */
function parseUnittest(text: string): Tally | null {
	const runs = [...text.matchAll(/^Ran (\d+) tests? in [\d.]+s\s*\n+\s*(OK|FAILED|NO TESTS RAN)(?: \(([^)]*)\))?\s*$/gm)];
	if (runs.length === 0) return null;
	const t: Tally = { runner: "unittest", passed: 0, failed: 0, skipped: 0, errors: 0 };
	for (const [, ran, verdict, extra = ""] of runs) {
		const failures = num(extra.match(/(?:^|, )failures=(\d+)/));
		const errors = num(extra.match(/(?:^|, )errors=(\d+)/));
		const skipped = num(extra.match(/skipped=(\d+)/)) + num(extra.match(/expected failures=(\d+)/));
		const unexpected = num(extra.match(/unexpected successes=(\d+)/));
		t.failed += failures + unexpected + (verdict === "FAILED" && failures + errors + unexpected === 0 ? 1 : 0);
		t.errors += errors;
		t.skipped += skipped;
		t.passed += Math.max(0, Number.parseInt(ran, 10) - failures - errors - skipped - unexpected);
	}
	return t;
}

/** node:test TAP (`# tests N`, `# pass N`, ...) and spec reporter (`ℹ tests N`, `ℹ pass N`, ...). */
function parseNodeTest(text: string): Tally | null {
	const counts = [...text.matchAll(/^(?:#|ℹ) (tests|pass|fail|cancelled|skipped|skip|todo) (\d+)\s*$/gm)];
	if (!counts.some(([, key]) => key === "tests") || !counts.some(([, key]) => key === "pass")) return null;
	const t: Tally = { runner: "node:test", passed: 0, failed: 0, skipped: 0, errors: 0 };
	for (const [, key, value] of counts) {
		const n = Number.parseInt(value, 10);
		if (key === "pass") t.passed += n;
		else if (key === "fail") t.failed += n;
		else if (key === "cancelled") t.errors += n;
		else if (key !== "tests") t.skipped += n;
	}
	return t;
}

/**
 * go test: only per-test verbose lines establish that a case executed. A bare `ok`
 * package can contain only skipped tests, so it is not accepted as test proof.
 * `[no test files]` and `[no tests to run]` establish empty execution.
 */
function parseGo(text: string): Tally | null {
	const pkgOk = [...text.matchAll(/^ok\s+\S+\s+(?:[\d.]+s|\(cached\))(.*)$/gm)];
	const pkgFail = [...text.matchAll(/^FAIL\s+\S+\s+(?:[\d.]+s|\[build failed\]|\[setup failed\])/gm)];
	const noFiles = /^\?\s+\S+\s+\[no test files\]\s*$/m.test(text);
	const verbose = [...text.matchAll(/^\s*--- (PASS|FAIL|SKIP): /gm)];
	if (pkgOk.length === 0 && pkgFail.length === 0 && !noFiles && verbose.length === 0) return null;
	if (verbose.length === 0 && pkgFail.length === 0 && !noFiles && !pkgOk.some(match => match[1].includes("[no tests to run]"))) return null;
	const t: Tally = { runner: "go", passed: 0, failed: 0, skipped: 0, errors: pkgFail.length };
	if (verbose.length > 0) {
		for (const [, state] of verbose) {
			if (state === "PASS") t.passed++;
			else if (state === "FAIL") t.failed++;
			else t.skipped++;
		}
	}
	return t;
}

const PARSERS = [parseBun, parseJest, parseVitest, parsePytest, parseUnittest, parseNodeTest, parseGo] as const;

/**
 * Classifies a native OMP bash tool result. Supported test formats: Bun, Jest, Vitest, pytest,
 * unittest, node:test (TAP/spec), go test. Output from several recognized runners is summed.
 * Zero passing tests (none ran, all skipped/todo) is `empty`; unrecognized output is never a pass.
 */
export function evaluateResult(result: unknown, kind: CheckKind): ResultEvaluation {
	const native = readNative(result);
	if (native.state !== "ok") return { outcome: native.state, exitCode: native.exitCode, summary: native.summary };
	if (kind === "command") return { outcome: "passed", exitCode: 0, summary: "exit code 0" };
	const details = typeof result === "object" && result !== null && "details" in result && typeof result.details === "object" && result.details !== null ? result.details : {};
	const meta = "meta" in details && typeof details.meta === "object" && details.meta !== null ? details.meta : {};
	if ("truncation" in meta && meta.truncation || "minimized" in meta && meta.minimized || "artifactError" in details && details.artifactError) {
		return { outcome: "incomplete", exitCode: 0, summary: "test output is partial/minimized; resolve its native full-output artifact before accepting proof" };
	}
	const text = native.text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r\n?/g, "\n");
	const tallies = PARSERS.map((parse) => parse(text)).filter((t): t is Tally => t !== null);
	if (tallies.length === 0) return { outcome: "unrecognized", exitCode: 0, summary: "exit code 0 but no supported test summary found" };
	const total = { passed: 0, failed: 0, skipped: 0, errors: 0 };
	for (const t of tallies) {
		total.passed += t.passed;
		total.failed += t.failed;
		total.skipped += t.skipped;
		total.errors += t.errors;
	}
	const runners = tallies.map((t) => t.runner).join("+");
	const summary = `${runners}: ${total.passed} passed, ${total.failed} failed, ${total.skipped} skipped, ${total.errors} errors`;
	if (total.failed > 0 || total.errors > 0) return { outcome: "failed", exitCode: 0, summary };
	if (total.passed === 0) return { outcome: "empty", exitCode: 0, summary };
	return { outcome: "passed", exitCode: 0, summary };
}
