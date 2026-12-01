import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { evaluateResult, receiptFresh, snapshot, snapshotEqual } from "../evidence.ts";
import type { Receipt, ResultEvaluation } from "../types.ts";

const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-"));
	temps.push(root);
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), content);
	}
	return root;
}

describe("snapshot", () => {
	test("is deterministic for an unchanged tree", () => {
		const root = fixture({ "src/a.ts": "a", "src/b.ts": "b" });
		const a = snapshot(root, ["src"]);
		const b = snapshot(root, ["src"]);
		expect(snapshotEqual(a, b)).toBe(true);
		expect(a.files).toBe(2);
		expect(a.paths).toEqual(["src"]);
	});

	test("normalizes, dedupes, and sorts requested paths", () => {
		const root = fixture({ "src/a.ts": "a", "b.txt": "b" });
		const snap = snapshot(root, ["./src/../src", "b.txt", "src"]);
		expect(snap.paths).toEqual(["b.txt", "src"]);
	});

	test("detects content change, deletion, new file, and mode change", () => {
		const root = fixture({ "src/a.ts": "one", "src/b.ts": "two" });
		const base = snapshot(root, ["src"]);
		fs.writeFileSync(path.join(root, "src/a.ts"), "ONE");
		const changed = snapshot(root, ["src"]);
		expect(snapshotEqual(base, changed)).toBe(false);
		fs.writeFileSync(path.join(root, "src/a.ts"), "one");
		expect(snapshotEqual(base, snapshot(root, ["src"]))).toBe(true);
		fs.rmSync(path.join(root, "src/b.ts"));
		expect(snapshotEqual(base, snapshot(root, ["src"]))).toBe(false);
		fs.writeFileSync(path.join(root, "src/b.ts"), "two");
		fs.writeFileSync(path.join(root, "src/c.ts"), "");
		expect(snapshotEqual(base, snapshot(root, ["src"]))).toBe(false);
		fs.rmSync(path.join(root, "src/c.ts"));
		fs.chmodSync(path.join(root, "src/a.ts"), 0o755);
		expect(snapshotEqual(base, snapshot(root, ["src"]))).toBe(false);
	});

	test("an absent requested path is recorded so its creation is detected", () => {
		const root = fixture({ "x.txt": "x" });
		const before = snapshot(root, ["later.txt"]);
		expect(before.files).toBe(0);
		fs.writeFileSync(path.join(root, "later.txt"), "");
		expect(snapshotEqual(before, snapshot(root, ["later.txt"]))).toBe(false);
	});

	test("rejects paths escaping the root", () => {
		const root = fixture({ "a.txt": "a" });
		expect(() => snapshot(root, ["../outside"])).toThrow(/escapes root/);
		expect(() => snapshot(root, ["/etc/passwd"])).toThrow(/escapes root/);
	});

	test("rejects symlink escapes, requested or found while walking", () => {
		const outside = fixture({ "secret.txt": "s" });
		const root = fixture({ "src/a.ts": "a" });
		fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "src/link.txt"));
		expect(() => snapshot(root, ["src"])).toThrow(/symlink escapes root/);
		expect(() => snapshot(root, ["src/link.txt"])).toThrow(/symlink escapes root/);
		const root2 = fixture({ "keep.txt": "k" });
		fs.symlinkSync(outside, path.join(root2, "out"));
		expect(() => snapshot(root2, ["out/secret.txt"])).toThrow(/escapes root/);
	});

	test("refuses directory symlinks instead of claiming their target was hashed", () => {
		const root = fixture({ "src/a.ts": "a" });
		fs.symlinkSync("..", path.join(root, "src/loop"));
		expect(() => snapshot(root, ["src"])).toThrow(/directory symlink needs a real watched path/);
		expect(() => snapshot(root, ["src/loop"])).toThrow(/directory symlink needs a real watched path/);
	});

	test("walks skip dependency dirs and dotfiles; explicit generated paths are hashed", () => {
		const root = fixture({ "src/a.ts": "a", "node_modules/x/i.js": "1", "dist/out.js": "1", ".env": "TOKEN=1", "src/.cache": "1" });
		const walked = snapshot(root, ["."]);
		const explicit = snapshot(root, ["dist/out.js"]);
		fs.writeFileSync(path.join(root, "node_modules/x/i.js"), "2");
		fs.writeFileSync(path.join(root, ".env"), "TOKEN=2");
		fs.writeFileSync(path.join(root, "src/.cache"), "2");
		fs.writeFileSync(path.join(root, "dist/out.js"), "2");
		expect(snapshotEqual(walked, snapshot(root, ["."]))).toBe(true);
		expect(snapshotEqual(explicit, snapshot(root, ["dist/out.js"]))).toBe(false);
	});

	test("an explicitly requested secret file is tracked by metadata, not hashed", () => {
		const root = fixture({ ".env": "TOKEN=1" });
		const snap = snapshot(root, [".env"]);
		expect(snap.files).toBe(0);
		fs.writeFileSync(path.join(root, ".env"), "TOKEN=22");
		expect(snapshotEqual(snap, snapshot(root, [".env"]))).toBe(false);
	});

	test("streams files larger than one read chunk", () => {
		const root = fixture({});
		fs.writeFileSync(path.join(root, "big.bin"), Buffer.alloc(300 * 1024, 7));
		const a = snapshot(root, ["big.bin"]);
		const bytes = fs.readFileSync(path.join(root, "big.bin"));
		bytes[250 * 1024] = 8;
		fs.writeFileSync(path.join(root, "big.bin"), bytes);
		expect(snapshotEqual(a, snapshot(root, ["big.bin"]))).toBe(false);
	});
	// The 20000-entry / 2 GiB limits are internal constants; a fixture large enough to hit them is too slow for unit tests.
});

function receipt(root: string, paths: string[], overrides: Partial<Receipt> = {}): Receipt {
	const snap = snapshot(root, paths);
	return {
		id: "r1", toolCallId: "t1", sessionId: "s1", command: "bun test", cwd: root, kind: "test", outcome: "passed",
		exitCode: 0, summary: "", startedAt: "", finishedAt: "", before: snap, after: snap, outputPath: "", ...overrides,
	};
}

describe("receiptFresh", () => {
	test("passed receipt over unchanged files is fresh", () => {
		const root = fixture({ "src/a.ts": "a" });
		expect(receiptFresh(receipt(root, ["src"]))).toBe(true);
	});

	test("becomes stale after edit, deletion, or new file", () => {
		const root = fixture({ "src/a.ts": "a" });
		const r = receipt(root, ["src"]);
		fs.writeFileSync(path.join(root, "src/new.ts"), "");
		expect(receiptFresh(r)).toBe(false);
		fs.rmSync(path.join(root, "src/new.ts"));
		expect(receiptFresh(r)).toBe(true);
		fs.writeFileSync(path.join(root, "src/a.ts"), "b");
		expect(receiptFresh(r)).toBe(false);
	});

	test("non-passing outcome or changed-during-run is never fresh", () => {
		const root = fixture({ "src/a.ts": "a" });
		expect(receiptFresh(receipt(root, ["src"], { outcome: "failed" }))).toBe(false);
		expect(receiptFresh(receipt(root, ["src"], { outcome: "incomplete" }))).toBe(false);
		const before = snapshot(root, ["src"]);
		fs.writeFileSync(path.join(root, "src/a.ts"), "changed");
		expect(receiptFresh(receipt(root, ["src"], { before }))).toBe(false);
	});

	test("malformed receipts and vanished roots return false instead of throwing", () => {
		const root = fixture({ "a.txt": "a" });
		const r = receipt(root, ["a.txt"]);
		expect(receiptFresh({} as Receipt)).toBe(false);
		const escaped = { ...r.after, paths: ["../escape"] };
		expect(receiptFresh({ ...r, before: escaped, after: escaped })).toBe(false);
		fs.rmSync(root, { recursive: true, force: true });
		expect(receiptFresh(r)).toBe(false);
	});
});

/** Shapes observed in OMP 18.20.3 BashTool results. */
const ok = (text: string) => ({ content: [{ type: "text", text }], details: { wallTimeNoticeEmitted: false, timeoutSeconds: 300, wallTimeMs: 120 } });

describe("evaluateResult native metadata", () => {
	test("finite foreground success without exitCode passes a command", () => {
		expect(evaluateResult(ok("done"), "command")).toEqual({ outcome: "passed", exitCode: 0, summary: "exit code 0" });
	});

	test("nonzero exit fails with its code", () => {
		const r = evaluateResult({ content: [{ type: "text", text: "boom\n\n[exit code 2]" }], details: { wallTimeMs: 50, exitCode: 2 }, isError: true }, "command");
		expect(r).toMatchObject({ outcome: "failed", exitCode: 2 });
	});

	test("timeout fails", () => {
		const r = evaluateResult({ content: [{ type: "text", text: "[Command timed out after 5 seconds]" }], details: { timedOut: true, timeoutSeconds: 5, wallTimeMs: 5000 }, isError: true }, "command");
		expect(r).toMatchObject({ outcome: "failed", exitCode: null });
		expect(r.summary).toContain("timed out");
	});

	test("background and service results are incomplete", () => {
		const bg = { content: [{ type: "text", text: "Background job bg_3 started" }], details: { async: { state: "running", jobId: "bg_3", type: "bash" }, timeoutSeconds: 300 } };
		const r = evaluateResult(bg, "command");
		expect(r).toMatchObject({ outcome: "incomplete", exitCode: null });
		expect(r.summary).toContain("bg_3");
		const svc = { content: [{ type: "text", text: "ready" }], details: { service: { name: "web", state: "running", ready: true, timedOut: false } } };
		expect(evaluateResult(svc, "test").outcome).toBe("incomplete");
	});

	test("missing reliable exit status is incomplete", () => {
		expect(evaluateResult({ content: [{ type: "text", text: " 5 pass\n 0 fail" }], details: {} }, "test").outcome).toBe("incomplete");
		expect(evaluateResult({ content: [{ type: "text", text: "x" }] }, "command").outcome).toBe("incomplete");
	});

	test("tool errors fail even when text claims success", () => {
		const text = "exit code 0\n 5 pass\n 0 fail\nRan 5 tests across 1 file.";
		expect(evaluateResult({ content: [{ type: "text", text }], isError: true }, "test").outcome).toBe("failed");
	});

	test("spurious 'exit code' text in a successful command does not flip the outcome", () => {
		expect(evaluateResult(ok("log line: exit code 1"), "command").outcome).toBe("passed");
	});

	test("model-authored outcome fields are ignored", () => {
		expect(evaluateResult({ outcome: "passed", exitCode: 0 }, "command").outcome).toBe("incomplete");
		expect(evaluateResult({ content: [], details: { outcome: "passed" } }, "command").outcome).toBe("incomplete");
		expect(evaluateResult("passed", "test").outcome).toBe("incomplete");
	});
});

describe("evaluateResult test runners", () => {
	const cases: Array<[string, string, ResultEvaluation["outcome"]]> = [
		["bun pass", "a.test.ts:\n(pass) works [0.1ms]\n\n 12 pass\n 1 skip\n 0 fail\n 30 expect() calls\nRan 13 tests across 2 files. [40ms]", "passed"],
		["bun fail", " 3 pass\n 1 fail\nRan 4 tests across 1 file. [9ms]", "failed"],
		["bun all skipped", " 0 pass\n 4 skip\n 0 fail\nRan 4 tests across 1 file. [3ms]", "empty"],
		["bun zero tests", " 0 pass\n 0 fail\nRan 0 tests across 1 file. [1ms]", "empty"],
		["jest pass", "PASS src/a.test.js\nTest Suites: 1 passed, 1 total\nTests:       4 passed, 4 total\nSnapshots:   0 total", "passed"],
		["jest fail", "Test Suites: 1 failed, 1 total\nTests:       1 failed, 3 passed, 4 total", "failed"],
		["jest suite load failure", "Test Suites: 1 failed, 1 passed, 2 total\nTests:       3 passed, 3 total", "failed"],
		["vitest pass", " Test Files  2 passed (2)\n      Tests  7 passed | 1 skipped (8)\n   Start at  10:00:00", "passed"],
		["vitest fail", " Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 6 passed (7)", "failed"],
		["pytest pass", "collected 4 items\n\ntest_a.py ....\n\n============================== 3 passed, 1 skipped in 0.12s ==============================", "passed"],
		["pytest quiet pass", "....\n4 passed in 0.05s", "passed"],
		["pytest no tests", "collected 0 items\n\n============================ no tests ran in 0.01s ============================", "empty"],
		["pytest collection error", "=================== 1 error in 0.08s ===================", "failed"],
		["pytest all skipped", "========== 2 skipped in 0.01s ==========", "empty"],
		["unittest ok", "....\n----------------------------------------------------------------------\nRan 4 tests in 0.002s\n\nOK", "passed"],
		["unittest all skipped", "sss\n----------------------------------------------------------------------\nRan 3 tests in 0.001s\n\nOK (skipped=3)", "empty"],
		["unittest failed", "Ran 4 tests in 0.002s\n\nFAILED (failures=1, errors=1)", "failed"],
		["unittest none", "Ran 0 tests in 0.000s\n\nNO TESTS RAN", "empty"],
		["node TAP pass", "TAP version 13\nok 1 - adds\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 40", "passed"],
		["node TAP fail", "# tests 2\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0", "failed"],
		["node spec reporter", "✔ adds (0.5ms)\nℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0", "passed"],
		["go package-only success is inconclusive", "ok  \texample.com/pkg\t0.012s", "unrecognized"],
		["go verbose", "=== RUN   TestA\n--- PASS: TestA (0.00s)\n=== RUN   TestB\n--- SKIP: TestB (0.00s)\nPASS\nok  \texample.com/pkg\t0.01s", "passed"],
		["go no test files", "?   \texample.com/pkg\t[no test files]", "empty"],
		["go no tests to run", "ok  \texample.com/pkg\t0.01s [no tests to run]", "empty"],
		["go all skipped verbose", "=== RUN   TestA\n--- SKIP: TestA (0.00s)\nPASS\nok  \texample.com/pkg\t0.01s", "empty"],
		["unrecognized", "All good!\nEverything passed.", "unrecognized"],
		["truncated head only", "a.test.ts:\n(pass) works [0.1ms]\n(pass) other [0.1ms]", "unrecognized"],
	];
	for (const [name, text, outcome] of cases) {
		test(name, () => {
			expect(evaluateResult(ok(text), "test").outcome).toBe(outcome);
		});
	}

	test("ANSI colors do not hide a summary", () => {
		expect(evaluateResult(ok("\x1b[32m 5 pass\x1b[0m\n\x1b[31m 0 fail\x1b[0m\nRan 5 tests across 1 file."), "test").outcome).toBe("passed");
	});

	test("a native nonzero exit is failed without parsing output", () => {
		const r = evaluateResult({ content: [{ type: "text", text: " 5 pass\n 0 fail\nRan 5 tests across 1 file." }], details: { exitCode: 1, wallTimeMs: 10 }, isError: true }, "test");
		expect(r).toMatchObject({ outcome: "failed", exitCode: 1 });
	});
});
