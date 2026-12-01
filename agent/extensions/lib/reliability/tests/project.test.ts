import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { architectureProblems, inspectProject, loadPolicy, mapProject } from "../project.ts";
import type { ProjectPolicy } from "../types.ts";

const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>, dirs: string[] = []): string {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-")));
	temps.push(root);
	for (const dir of dirs) fs.mkdirSync(path.join(root, dir), { recursive: true });
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), content);
	}
	return root;
}

describe("inspectProject", () => {
	test("independent nested repos are listed, and only explicit targets select them", () => {
		const root = fixture({ "package.json": "{}", "packages/sub/package.json": "{}", "packages/sub/src/x.ts": "" }, [".git", "packages/sub/.git", "node_modules/dep/.git"]);
		const top = inspectProject(root);
		expect(top.root).toBe(root);
		expect(top.childProjects).toEqual(["packages/sub"]);
		expect(top.warnings.some((w) => w.includes("independent nested"))).toBe(true);
		const nested = inspectProject(root, "packages/sub/src/x.ts");
		expect(nested.root).toBe(path.join(root, "packages/sub"));
		expect(nested.packageRoot).toBe(path.join(root, "packages/sub"));
	});

	test("does not select a sibling repository", () => {
		const parent = fixture({ "a/README.md": "" }, ["a/.git", "b/.git"]);
		const info = inspectProject(path.join(parent, "a"));
		expect(info.root).toBe(path.join(parent, "a"));
		expect(info.childProjects).toEqual([]);
	});

	test("a .git worktree file marks the root", () => {
		const root = fixture({ ".git": "gitdir: /elsewhere/.git/worktrees/wt\n", "src/a.ts": "" });
		const info = inspectProject(path.join(root, "src"));
		expect(info.root).toBe(root);
		expect(info.markers).toContain(".git (worktree file)");
	});

	test("package root is the nearest manifest under the git root and ancestor cwd is warned", () => {
		const root = fixture({ "apps/web/package.json": JSON.stringify({ scripts: { test: "bun test", bad: 1 } }), "apps/web/tsconfig.json": "{}" }, [".git"]);
		const info = inspectProject(root, "apps/web");
		expect(info.root).toBe(root);
		expect(info.packageRoot).toBe(path.join(root, "apps/web"));
		expect(info.scripts).toEqual({ test: "bun test" });
		expect(info.markers).toEqual(expect.arrayContaining(["package.json", "tsconfig.json", ".git"]));
		expect(info.warnings.some((w) => w.includes("ancestor of package root"))).toBe(true);
		const ts = info.languageServers.find((s) => s.name === "typescript-language-server");
		expect(ts).toBeDefined();
		if (ts?.available) expect(fs.existsSync(ts.command ?? "")).toBe(true);
	});

	test("project-local language server binary is found without PATH", () => {
		const root = fixture({ "package.json": "{}" }, [".git"]);
		const bin = path.join(root, "node_modules/.bin/typescript-language-server");
		fs.mkdirSync(path.dirname(bin), { recursive: true });
		fs.writeFileSync(bin, "#!/bin/sh\n");
		fs.chmodSync(bin, 0o755);
		const info = inspectProject(root);
		expect(info.languageServers.find((s) => s.name === "typescript-language-server")).toEqual({ name: "typescript-language-server", available: true, command: bin });
	});

	test("invalid package.json is a warning, not a crash", () => {
		const root = fixture({ "package.json": "{nope" }, [".git"]);
		const info = inspectProject(root);
		expect(info.scripts).toEqual({});
		expect(info.warnings.some((w) => w.startsWith("package.json unreadable"))).toBe(true);
	});
});

describe("loadPolicy", () => {
	test("absent file yields empty v1 policy", () => {
		expect(loadPolicy(fixture({}))).toEqual({ version: 1, principles: [], boundaries: [] });
	});

	test("valid policy is normalized", () => {
		const root = fixture({
			"docs/arch.md": "# arch",
			".omp/reliability.json": JSON.stringify({ version: 1, principles: [{ path: "./docs/arch.md", why: "layering" }], boundaries: [{ from: "src/ui/**", disallow: ["src/db/**"], message: "no db" }] }),
		});
		expect(loadPolicy(root)).toEqual({ version: 1, principles: [{ path: "docs/arch.md", why: "layering" }], boundaries: [{ from: "src/ui/**", disallow: ["src/db/**"], message: "no db" }] });
	});

	test("rejects unknown keys such as executable commands", () => {
		const root = fixture({ ".omp/reliability.json": JSON.stringify({ version: 1, principles: [], boundaries: [], commands: ["rm -rf /"] }) });
		expect(() => loadPolicy(root)).toThrow(/unsupported key 'commands'/);
		const nested = fixture({ ".omp/reliability.json": JSON.stringify({ version: 1, principles: [], boundaries: [{ from: "a/**", disallow: ["b"], message: "", run: "x" }] }) });
		expect(() => loadPolicy(nested)).toThrow(/unsupported key 'run'/);
	});

	test("rejects invalid JSON, wrong version, wrong types", () => {
		expect(() => loadPolicy(fixture({ ".omp/reliability.json": "{" }))).toThrow(/not valid JSON/);
		expect(() => loadPolicy(fixture({ ".omp/reliability.json": JSON.stringify({ version: 2, principles: [], boundaries: [] }) }))).toThrow(/version/);
		expect(() => loadPolicy(fixture({ ".omp/reliability.json": JSON.stringify({ version: 1, principles: {}, boundaries: [] }) }))).toThrow(/array/);
		expect(() => loadPolicy(fixture({ ".omp/reliability.json": JSON.stringify({ version: 1, principles: [], boundaries: [{ from: "a", disallow: [], message: "" }] }) }))).toThrow(/must not be empty/);
	});

	test("rejects principle paths escaping the root lexically or via symlink", () => {
		const outside = fixture({ "x.md": "" });
		const dotdot = fixture({ ".omp/reliability.json": JSON.stringify({ version: 1, principles: [{ path: "../x.md", why: "w" }], boundaries: [] }) });
		expect(() => loadPolicy(dotdot)).toThrow(/escapes/);
		const linked = fixture({ ".omp/reliability.json": JSON.stringify({ version: 1, principles: [{ path: "docs/x.md", why: "w" }], boundaries: [] }) }, ["docs"]);
		fs.symlinkSync(path.join(outside, "x.md"), path.join(linked, "docs/x.md"));
		expect(() => loadPolicy(linked)).toThrow(/outside the project root/);
		const missing = fixture({ ".omp/reliability.json": JSON.stringify({ version: 1, principles: [{ path: "nope.md", why: "w" }], boundaries: [] }) });
		expect(() => loadPolicy(missing)).toThrow(/does not exist/);
	});
});

describe("mapProject", () => {
	const files = {
		".gitignore": "generated/\n",
		"src/a.ts": "import { b } from './b';\nimport * as fs from 'node:fs';\nexport function foo() {}\nclass Bar {}\nexport interface Shape { x: number }\nexport const { one, two } = { one: 1, two: 2 };\n",
		"src/b.ts": "export const b = 1;\nexport type B = number;\nconst lazy = import('./lazy');\n",
		"src/fake.ts": "// function notReal() {}\nconst s = 'class AlsoNotReal {}';\n",
		"README.md": "readme",
		".env": "API_KEY=SENTINEL_SECRET_123",
		"node_modules/dep/index.js": "export function depFn() {}",
		"generated/out.ts": "export function generatedFn() {}",
	};

	test("lists AST symbols and imports, skipping ignored, dependency, hidden, and nested-repo content", async () => {
		const root = fixture({ ...files, "nested/src/n.ts": "export function nestedFn() {}" }, [".git", "nested/.git"]);
		const map = await mapProject(root);
		expect(map).toContain("src/a.ts\n  imports: ./b, node:fs\n  export function foo\n  class Bar\n  export interface Shape\n  export const one, two");
		expect(map).toContain("  imports: ./lazy\n  export const b\n  export type B\n  const lazy");
		expect(map).toContain("README.md");
		expect(map).toContain("[nested repo skipped] nested");
		expect(map).not.toContain("notReal");
		expect(map).not.toContain("AlsoNotReal");
		expect(map).not.toContain("depFn");
		expect(map).not.toContain("generatedFn");
		expect(map).not.toContain("nestedFn");
		expect(map).not.toContain("SENTINEL_SECRET_123");
		expect(map).not.toContain(".env");
		expect(map.trimEnd().endsWith("[complete: 4 file(s)]")).toBe(true);
	});

	test("maxFiles and maxChars bounds produce an explicit incomplete notice", async () => {
		const root = fixture(files, [".git"]);
		const byFiles = await mapProject(root, { maxFiles: 1 });
		expect(byFiles).toContain("[incomplete:");
		expect(byFiles).not.toContain("[complete");
		const byChars = await mapProject(root, { maxChars: 500 });
		expect(byChars.length).toBeLessThanOrEqual(500);
		expect(byChars).toContain("[incomplete:");
	});

	test("query filters by path or symbol name", async () => {
		const root = fixture(files, [".git"]);
		const map = await mapProject(root, { query: "shape" });
		expect(map).toContain("src/a.ts");
		expect(map).not.toContain("src/b.ts");
	});

	test("reflects filesystem changes on the next call", async () => {
		const root = fixture(files, [".git"]);
		expect(await mapProject(root)).not.toContain("freshFn");
		fs.writeFileSync(path.join(root, "src/c.ts"), "export function freshFn() {}");
		expect(await mapProject(root)).toContain("export function freshFn");
	});
});

describe("architectureProblems", () => {
	const policy = (boundaries: ProjectPolicy["boundaries"]): ProjectPolicy => ({ version: 1, principles: [], boundaries });

	test("reports a resolved relative import that crosses a boundary", async () => {
		const root = fixture({ "src/ui/a.ts": "import { db } from '../db/client.js';\nexport const x = db;\n", "src/db/client.ts": "export const db = 1;\n" }, [".git"]);
		const problems = await architectureProblems(root, policy([{ from: "src/ui/**", disallow: ["src/db/**"], message: "no db in ui" }]));
		expect(problems).toEqual(["src/ui/a.ts:1: imports '../db/client.js' (src/db/client.ts) disallowed by boundary 'src/ui/**' (src/db/**): no db in ui"]);
	});

	test("matches raw external specifiers in require, export-from, and dynamic import", async () => {
		const root = fixture({ "src/ui/b.ts": "const fs = require('fs');\nexport * from 'fs';\nconst p = import('fs/promises');\nimport ok from 'react';\n" }, [".git"]);
		const problems = await architectureProblems(root, policy([{ from: "src/ui/**", disallow: ["fs"], message: "no fs" }]));
		expect(problems.map((p) => p.split(":").slice(0, 2).join(":"))).toEqual(["src/ui/b.ts:1", "src/ui/b.ts:2", "src/ui/b.ts:3"]);
	});

	test("non-literal dynamic import and unmatched boundaries are reported as incomplete", async () => {
		const root = fixture({ "src/ui/c.ts": "const name = 'x';\nexport const load = () => import(name);\n" }, [".git"]);
		const problems = await architectureProblems(root, policy([
			{ from: "src/ui/**", disallow: ["src/db/**"], message: "" },
			{ from: "src/missing/**", disallow: ["x"], message: "" },
		]));
		expect(problems).toEqual([
			"analysis incomplete: boundary 'src/missing/**' matched no TS/JS files",
			"analysis incomplete: non-literal dynamic import in src/ui/c.ts:2",
		]);
	});

	test("parse errors are incomplete, not a pass", async () => {
		const root = fixture({ "src/ui/d.ts": "export function (\n" }, [".git"]);
		const problems = await architectureProblems(root, policy([{ from: "src/ui/**", disallow: ["x"], message: "" }]));
		expect(problems.some((p) => p.startsWith("analysis incomplete:") && p.includes("parse error"))).toBe(true);
	});

	test("clean fixture returns no problems", async () => {
		const root = fixture({ "src/ui/a.ts": "import { h } from './helpers';\nexport const x = h;\n", "src/ui/helpers.ts": "export const h = 1;\n" }, [".git"]);
		expect(await architectureProblems(root, policy([{ from: "src/ui/**", disallow: ["src/db/**", "fs"], message: "" }]))).toEqual([]);
	});
});

test("scoped architecture checks do not scan unrelated symlink trees", async () => {
	const root = fixture({ "src/domain/a.ts": "export const a = 1;\n" });
	const unrelated = fixture({ "private.ts": "export const privateValue = 1;\n" });
	fs.symlinkSync(unrelated, path.join(root, "unrelated"));
	const policy: ProjectPolicy = { version: 1, principles: [], boundaries: [{ from: "src/domain/**", disallow: ["react"], message: "no UI imports" }] };
	expect(await architectureProblems(root, policy)).toEqual([]);
});
