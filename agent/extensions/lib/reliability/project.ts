import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type * as TS from "../../../tooling/node_modules/typescript/lib/typescript.js";
import type { BoundaryRule, Principle, ProjectInfo, ProjectPolicy } from "./types.ts";

/** The subset of the `ignore` package API used here. */
interface Ignore {
	add(patterns: string): Ignore;
	ignores(pathname: string): boolean;
}
type IgnoreFactory = () => Ignore;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOLING_MODULES = path.resolve(MODULE_DIR, "../../../tooling/node_modules");
export const TYPESCRIPT_PATH = path.join(TOOLING_MODULES, "typescript", "lib", "typescript.js");
const IGNORE_PATH = path.join(TOOLING_MODULES, "ignore", "index.js");
const requireTooling = createRequire(import.meta.url);

/** Node's require cache memoizes the immutable library; nothing else is retained between calls. */
function loadTypeScript(): typeof TS {
	if (!fs.existsSync(TYPESCRIPT_PATH)) throw new Error(`TypeScript parser unavailable at ${TYPESCRIPT_PATH}; structural analysis cannot run`);
	return requireTooling(TYPESCRIPT_PATH);
}

function loadIgnore(): IgnoreFactory {
	if (!fs.existsSync(IGNORE_PATH)) throw new Error(`'ignore' package unavailable at ${IGNORE_PATH}; .gitignore rules cannot be honored`);
	return requireTooling(IGNORE_PATH);
}

/** Files whose presence marks a package boundary, checked in this order. */
const PACKAGE_MARKERS = [
	"package.json", "deno.json", "deno.jsonc", "pyproject.toml", "setup.py", "setup.cfg", "Cargo.toml", "go.mod",
	"pom.xml", "build.gradle", "build.gradle.kts", "composer.json", "Gemfile", "mix.exs", "Package.swift",
];
/** Extra informational markers reported when present in the package root. */
const INFO_MARKERS = [
	"tsconfig.json", "jsconfig.json", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
	"yarn.lock", "requirements.txt", "uv.lock", "poetry.lock", "Cargo.lock", "go.work", ".omp/reliability.json",
];
/** Directory names never descended into during traversal (dot-directories are skipped too). */
const SKIP_DIRS: Record<string, true> = {
	node_modules: true, vendor: true, dist: true, build: true, out: true, output: true, target: true, coverage: true,
	__pycache__: true, venv: true, "bower_components": true,
};
const CODE_EXT = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_WALK_ENTRIES = 20_000;

type GitKind = "git" | "git-worktree";

/** `.git` directory → repository; `.git` file with `gitdir:` → linked worktree or submodule. */
function gitMarker(dir: string): GitKind | null {
	const marker = path.join(dir, ".git");
	let st: fs.Stats;
	try {
		st = fs.lstatSync(marker);
	} catch {
		return null;
	}
	if (st.isDirectory()) return "git";
	if (st.isFile() && st.size < 4096) return /^gitdir:\s*\S/.test(fs.readFileSync(marker, "utf8")) ? "git-worktree" : null;
	return null;
}

function isInside(parent: string, child: string): boolean {
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function posix(rel: string): string {
	return rel === "" ? "." : rel.split(path.sep).join("/");
}

/** Nearest ancestor of `start` (inclusive, not above `stop`) satisfying `test`. */
function nearest<T>(start: string, stop: string | null, test: (dir: string) => T | null): { dir: string; value: T } | null {
	for (let dir = start; ; dir = path.dirname(dir)) {
		const value = test(dir);
		if (value !== null) return { dir, value };
		if (dir === stop || path.dirname(dir) === dir) return null;
	}
}

/** Independent nested repositories/worktrees under `root` (bounded BFS; never descends into them). */
function findChildRepos(root: string, warnings: string[]): string[] {
	const found: string[] = [];
	let queue: string[] = [root];
	let visited = 0;
	for (let depth = 0; depth <= 4 && queue.length > 0; depth++) {
		const next: string[] = [];
		for (const dir of queue) {
			let dirents: fs.Dirent[];
			try {
				dirents = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				warnings.push(`unreadable directory skipped: ${posix(path.relative(root, dir))}`);
				continue;
			}
			for (const d of dirents) {
				if (!d.isDirectory() || d.name.startsWith(".") || Object.hasOwn(SKIP_DIRS, d.name)) continue;
				if (++visited > MAX_WALK_ENTRIES) {
					warnings.push(`child project scan stopped after ${MAX_WALK_ENTRIES} directories; list is incomplete`);
					return found.sort();
				}
				const child = path.join(dir, d.name);
				if (gitMarker(child)) found.push(posix(path.relative(root, child)));
				else next.push(child);
			}
		}
		queue = next;
	}
	if (queue.length > 0) warnings.push("child project scan limited to depth 4; deeper nested repositories are not listed");
	return found.sort();
}

function findExecutable(name: string, localDirs: string[]): string | undefined {
	const dirs = [...localDirs, ...(process.env.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d))];
	for (const dir of dirs) {
		const candidate = path.join(dir, name);
		try {
			if (!fs.statSync(candidate).isFile()) continue;
			fs.accessSync(candidate, fs.constants.X_OK);
			return candidate;
		} catch {}
	}
	return undefined;
}

/** Language server binaries relevant to the markers present; availability is a filesystem check, never an execution. */
const LANGUAGE_SERVERS: ReadonlyArray<{ name: string; when: readonly string[] }> = [
	{ name: "typescript-language-server", when: ["package.json", "tsconfig.json", "jsconfig.json"] },
	{ name: "pyright-langserver", when: ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"] },
	{ name: "pylsp", when: ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"] },
	{ name: "rust-analyzer", when: ["Cargo.toml"] },
	{ name: "gopls", when: ["go.mod", "go.work"] },
];

/**
 * Recognizes the repository root (nearest ancestor with a `.git` directory or `.git` worktree file),
 * the nearest package boundary, independent nested repositories, language servers, and package scripts.
 * Only ancestors of the resolved start are considered, so a sibling repository is never selected implicitly;
 * an explicit `target` inside a nested repository selects that repository. Never executes git or any binary.
 */
export function inspectProject(cwd: string, target?: string): ProjectInfo {
	const warnings: string[] = [];
	const cwdReal = fs.realpathSync(path.resolve(cwd));
	let start = fs.realpathSync(path.resolve(cwdReal, target ?? "."));
	if (!fs.statSync(start).isDirectory()) start = path.dirname(start);
	if (target !== undefined && !isInside(cwdReal, start)) warnings.push(`target ${target} resolves outside cwd ${cwdReal}`);

	const git = nearest(start, null, gitMarker);
	const pkg = nearest(start, git?.dir ?? null, (dir) => PACKAGE_MARKERS.find((m) => fs.existsSync(path.join(dir, m))) ?? null);
	const root = git?.dir ?? pkg?.dir ?? start;
	const packageRoot = pkg?.dir ?? root;
	if (!git) warnings.push("no git root found; using the nearest package boundary or the start directory as root");

	const markers: string[] = [];
	if (git) markers.push(git.value === "git" ? ".git" : ".git (worktree file)");
	for (const m of [...PACKAGE_MARKERS, ...INFO_MARKERS]) if (fs.existsSync(path.join(packageRoot, m))) markers.push(m);
	markers.sort();

	const childProjects = findChildRepos(root, warnings);

	const present = (m: string) => fs.existsSync(path.join(packageRoot, m)) || fs.existsSync(path.join(root, m));
	const localBins = [...new Set([path.join(packageRoot, "node_modules", ".bin"), path.join(root, "node_modules", ".bin")])];
	const languageServers: ProjectInfo["languageServers"] = [];
	for (const server of LANGUAGE_SERVERS) {
		if (!server.when.some(present)) continue;
		const command = findExecutable(server.name, localBins);
		languageServers.push(command ? { name: server.name, available: true, command } : { name: server.name, available: false });
	}

	const scripts: Record<string, string> = {};
	const manifest = path.join(packageRoot, "package.json");
	if (fs.existsSync(manifest)) {
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(manifest, "utf8"));
			const raw = typeof parsed === "object" && parsed !== null && "scripts" in parsed ? parsed.scripts : undefined;
			if (typeof raw === "object" && raw !== null) {
				for (const [name, value] of Object.entries(raw)) if (typeof value === "string") scripts[name] = value;
			}
		} catch (error) {
			warnings.push(`package.json unreadable: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	if (cwdReal !== packageRoot) {
		if (isInside(cwdReal, packageRoot)) warnings.push(`cwd ${cwdReal} is an ancestor of package root ${packageRoot}; commands run from cwd may target an aggregate workspace`);
		else if (isInside(packageRoot, cwdReal)) warnings.push(`cwd ${cwdReal} is a subdirectory of package root ${packageRoot}`);
		else warnings.push(`cwd ${cwdReal} is outside package root ${packageRoot}`);
	}
	if (childProjects.length > 0) warnings.push(`root contains ${childProjects.length} independent nested repositor${childProjects.length === 1 ? "y" : "ies"}: ${childProjects.join(", ")}`);

	return { root, packageRoot, markers, childProjects, languageServers, scripts, warnings };
}

function fail(message: string): never {
	throw new Error(`invalid .omp/reliability.json: ${message}`);
}

function exactObject(value: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${where} must be an object`);
	const record: Record<string, unknown> = { ...value };
	for (const key of Object.keys(record)) if (!keys.includes(key)) fail(`${where} has unsupported key '${key}'`);
	for (const key of keys) if (!(key in record)) fail(`${where} is missing '${key}'`);
	return record;
}

function text(value: unknown, where: string, allowEmpty = false): string {
	if (typeof value !== "string" || (!allowEmpty && value.trim() === "")) fail(`${where} must be a ${allowEmpty ? "" : "non-empty "}string`);
	return value;
}

function list(value: unknown, where: string): unknown[] {
	if (!Array.isArray(value)) fail(`${where} must be an array`);
	return value;
}

/** Validates a principle path: relative, normalized, an existing regular file whose real path stays in root. */
function principlePath(realRoot: string, raw: string, where: string): string {
	if (raw.includes("\0") || path.isAbsolute(raw) || raw.includes("\\")) fail(`${where} must be a relative POSIX path`);
	const abs = path.resolve(realRoot, raw);
	if (!isInside(realRoot, abs) || abs === realRoot) fail(`${where} escapes the project root`);
	let real: string;
	try {
		real = fs.realpathSync(abs);
	} catch {
		fail(`${where} does not exist: ${raw}`);
	}
	if (!isInside(realRoot, real)) fail(`${where} resolves outside the project root via a symlink`);
	if (!fs.statSync(real).isFile()) fail(`${where} is not a file`);
	return posix(path.relative(realRoot, abs));
}

/**
 * Reads `<root>/.omp/reliability.json`. Absent → empty v1 policy. Present → strict schema
 * `{version:1, principles:[{path,why}], boundaries:[{from,disallow[],message}]}`; unknown keys at
 * any level are rejected, so the file cannot carry executable command configuration.
 */
export function loadPolicy(root: string): ProjectPolicy {
	const realRoot = fs.realpathSync(path.resolve(root));
	const file = path.join(realRoot, ".omp", "reliability.json");
	let raw: string;
	try {
		const st = fs.lstatSync(file);
		if (!st.isFile()) fail("must be a regular file");
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, principles: [], boundaries: [] };
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		fail(`not valid JSON (${error instanceof Error ? error.message : String(error)})`);
	}
	const top = exactObject(parsed, "policy", ["version", "principles", "boundaries"]);
	if (top.version !== 1) fail("version must be 1");
	const principles: Principle[] = list(top.principles, "principles").map((item, i) => {
		const p = exactObject(item, `principles[${i}]`, ["path", "why"]);
		return { path: principlePath(realRoot, text(p.path, `principles[${i}].path`), `principles[${i}].path`), why: text(p.why, `principles[${i}].why`) };
	});
	const boundaries: BoundaryRule[] = list(top.boundaries, "boundaries").map((item, i) => {
		const b = exactObject(item, `boundaries[${i}]`, ["from", "disallow", "message"]);
		const from = text(b.from, `boundaries[${i}].from`);
		if (path.isAbsolute(from) || from.split("/").includes("..")) fail(`boundaries[${i}].from must be a root-relative glob`);
		const disallow = list(b.disallow, `boundaries[${i}].disallow`).map((d, j) => text(d, `boundaries[${i}].disallow[${j}]`));
		if (disallow.length === 0) fail(`boundaries[${i}].disallow must not be empty`);
		return { from, disallow, message: text(b.message, `boundaries[${i}].message`, true) };
	});
	return { version: 1, principles, boundaries };
}

interface Walk {
	/** Root-relative POSIX paths of regular files, in deterministic depth-first name order. */
	files: string[];
	nestedRepos: string[];
	/** Reasons the walk did not cover everything it should have; empty means complete. */
	incomplete: string[];
}

/**
 * Fresh bounded traversal honoring nested `.gitignore` files. Skips dot entries, dependency/build dirs,
 * symlinks (never followed), and independent nested repositories. Reads only `.gitignore` contents.
 */
function walkSource(realRoot: string, scopes?: string[]): Walk {
	const ignore = loadIgnore();
	const walk: Walk = { files: [], nestedRepos: [], incomplete: [] };
	let entries = 0;
	let symlinks = 0;
	const visit = (dir: string, rules: ReadonlyArray<{ base: string; ig: Ignore }>): boolean => {
		const rel = posix(path.relative(realRoot, dir));
		let local = rules;
		const gitignore = path.join(dir, ".gitignore");
		try {
			if (fs.lstatSync(gitignore).isFile()) local = [...rules, { base: dir, ig: ignore().add(fs.readFileSync(gitignore, "utf8")) }];
		} catch {}
		let dirents: fs.Dirent[];
		try {
			dirents = fs.readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			walk.incomplete.push(`unreadable directory ${rel}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
			return true;
		}
		dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const d of dirents) {
			if (d.name.startsWith(".") || (d.isDirectory() && Object.hasOwn(SKIP_DIRS, d.name))) continue;
			const childRel = rel === "." ? d.name : `${rel}/${d.name}`;
			if (scopes && !scopes.some(scope => scope === "." || childRel === scope || scope.startsWith(`${childRel}/`) || childRel.startsWith(`${scope}/`))) continue;
			if (++entries > MAX_WALK_ENTRIES) {
				walk.incomplete.push(`traversal stopped after ${MAX_WALK_ENTRIES} entries`);
				return false;
			}
			const abs = path.join(dir, d.name);
			const ignored = local.some(({ base, ig }) => ig.ignores(posix(path.relative(base, abs)) + (d.isDirectory() ? "/" : "")));
			if (ignored) continue;
			if (d.isSymbolicLink()) symlinks++;
			else if (d.isDirectory()) {
				if (gitMarker(abs)) walk.nestedRepos.push(childRel);
				else if (!visit(abs, local)) return false;
			} else if (d.isFile()) walk.files.push(childRel);
		}
		return true;
	};
	visit(realRoot, []);
	if (symlinks > 0) walk.incomplete.push(`${symlinks} symlink(s) not followed`);
	return walk;
}

interface ImportRef {
	spec: string;
	line: number;
}

interface Parsed {
	imports: ImportRef[];
	/** Line numbers of non-literal dynamic import()/require() calls. */
	nonLiteral: number[];
	symbols: string[];
	parseErrors: number;
}

function scriptKind(ts: typeof TS, file: string): TS.ScriptKind {
	if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
	if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
	if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS;
	return ts.ScriptKind.TS;
}

/** Parses with the TypeScript compiler API (syntax only, no Program); extracts imports and top-level symbols. */
function parseSource(ts: typeof TS, rel: string, source: string): Parsed {
	const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKind(ts, rel));
	// `parseDiagnostics` is internal but present on every parsed SourceFile in TypeScript 6.
	const diagnostics: unknown = Reflect.get(sf, "parseDiagnostics");
	const out: Parsed = { imports: [], nonLiteral: [], symbols: [], parseErrors: Array.isArray(diagnostics) ? diagnostics.length : 0 };
	const line = (node: TS.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
	const literal = (node: TS.Node | undefined) => (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined);
	const visit = (node: TS.Node): void => {
		if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
			const spec = literal(node.moduleSpecifier);
			if (spec !== undefined) out.imports.push({ spec, line: line(node) });
		} else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
			const spec = literal(node.moduleReference.expression);
			if (spec !== undefined) out.imports.push({ spec, line: line(node) });
			else out.nonLiteral.push(line(node));
		} else if (ts.isCallExpression(node)) {
			const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
			const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
			if (isImport || isRequire) {
				const spec = literal(node.arguments[0]);
				if (spec !== undefined) out.imports.push({ spec, line: line(node) });
				else out.nonLiteral.push(line(node));
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	for (const stmt of sf.statements) out.symbols.push(...describeStatement(ts, stmt));
	return out;
}

/** Top-level named declarations of one statement, e.g. `export function foo`, `class Bar`, `const a, b`. */
function describeStatement(ts: typeof TS, stmt: TS.Statement): string[] {
	const modifiers = ts.canHaveModifiers(stmt) ? (ts.getModifiers(stmt) ?? []) : [];
	const exported = modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
	const isDefault = modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
	const prefix = exported ? (isDefault ? "export default " : "export ") : "";
	const named = (kind: string, name: TS.Node | undefined) => [`${prefix}${kind} ${name && ts.isIdentifier(name) ? name.text : "(anonymous)"}`];
	if (ts.isFunctionDeclaration(stmt)) return named("function", stmt.name);
	if (ts.isClassDeclaration(stmt)) return named("class", stmt.name);
	if (ts.isInterfaceDeclaration(stmt)) return named("interface", stmt.name);
	if (ts.isTypeAliasDeclaration(stmt)) return named("type", stmt.name);
	if (ts.isEnumDeclaration(stmt)) return named("enum", stmt.name);
	if (ts.isModuleDeclaration(stmt)) return [`${prefix}namespace ${stmt.name.text}`];
	if (ts.isVariableStatement(stmt)) {
		const flags = stmt.declarationList.flags;
		const kind = flags & ts.NodeFlags.Const ? "const" : flags & ts.NodeFlags.Let ? "let" : "var";
		const names: string[] = [];
		const collect = (name: TS.BindingName): void => {
			if (ts.isIdentifier(name)) names.push(name.text);
			else for (const el of name.elements) if (!ts.isOmittedExpression(el)) collect(el.name);
		};
		for (const decl of stmt.declarationList.declarations) collect(decl.name);
		return names.length > 0 ? [`${prefix}${kind} ${names.join(", ")}`] : [];
	}
	if (ts.isExportAssignment(stmt)) return [stmt.isExportEquals ? "export =" : "export default (expression)"];
	if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
		return [`export { ${stmt.exportClause.elements.map((e) => e.name.text).join(", ")} }`];
	}
	return [];
}

/** Code files whose names suggest credentials are listed without reading their contents. */
const SECRET_CODE = /(^|[._-])(secrets?|credentials?|passwords?)([._-]|$)/i;

function readSource(realRoot: string, rel: string): string | { skipped: string } {
	if (SECRET_CODE.test(path.basename(rel))) return { skipped: "credential-like name, contents not read" };
	const abs = path.join(realRoot, rel);
	const st = fs.statSync(abs);
	if (st.size > MAX_SOURCE_BYTES) return { skipped: `larger than ${MAX_SOURCE_BYTES} bytes, not parsed` };
	return fs.readFileSync(abs, "utf8");
}

/**
 * Bounded live structural map: TS/JS files with imports and top-level symbols (TypeScript compiler AST);
 * other files by path only. Never claims completeness when any bound or skip applied.
 */
export async function mapProject(root: string, options: { query?: string; maxFiles?: number; maxChars?: number } = {}): Promise<string> {
	const ts = loadTypeScript();
	const realRoot = fs.realpathSync(path.resolve(root));
	const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? 400));
	const maxChars = Math.max(500, Math.floor(options.maxChars ?? 20_000));
	const query = options.query?.toLowerCase();
	const walk = walkSource(realRoot);
	const notes = [...walk.incomplete];
	const reserve = 200;
	const out = [`# map of ${realRoot}${query ? ` (query: ${options.query})` : ""}; TS/JS files show imports and top-level symbols, other files are listed by path only`.slice(0, maxChars - reserve - 1)];
	let used = out[0].length;
	const push = (block: string): boolean => {
		if (used + block.length + 1 > maxChars - reserve) return false;
		out.push(block);
		used += block.length + 1;
		return true;
	};
	let reposShown = 0;
	for (const repo of walk.nestedRepos) if (push(`[nested repo skipped] ${repo}`)) reposShown++;
	if (reposShown < walk.nestedRepos.length) notes.push(`${walk.nestedRepos.length - reposShown} nested repo notice(s) not shown`);
	let shown = 0;
	let index = 0;
	for (; index < walk.files.length && shown < maxFiles; index++) {
		const rel = walk.files[index];
		let block = rel;
		let symbols: string[] = [];
		if (CODE_EXT.test(rel)) {
			const source = readSource(realRoot, rel);
			if (typeof source === "string") {
				const parsed = parseSource(ts, rel, source);
				symbols = parsed.symbols;
				const lines = [rel];
				if (parsed.imports.length > 0) lines.push(`  imports: ${[...new Set(parsed.imports.map((i) => i.spec))].join(", ")}`);
				for (const s of symbols) lines.push(`  ${s}`);
				if (parsed.parseErrors > 0) lines.push(`  [${parsed.parseErrors} parse error(s); symbols may be partial]`);
				block = lines.join("\n");
			} else {
				block = `${rel}\n  [${source.skipped}]`;
				notes.push(`${rel}: ${source.skipped}`);
			}
		}
		if (query && !rel.toLowerCase().includes(query) && !symbols.some((s) => s.toLowerCase().includes(query))) continue;
		if (!push(block)) break;
		shown++;
	}
	if (index < walk.files.length) {
		notes.push(`${walk.files.length - index} file(s) not examined after the output limit (maxFiles=${maxFiles}, maxChars=${maxChars})`);
	}
	const footer = notes.length > 0 ? `[incomplete: ${notes.join("; ")}]` : `[complete: ${shown} file(s)${query ? " matched" : ""}]`;
	return `${out.join("\n")}\n${footer.length > reserve ? `${footer.slice(0, reserve - 2)}…]` : footer}`;
}

const RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const JS_TO_TS: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

/** Resolves a relative specifier to an existing file (TS ESM `.js`→`.ts`, extensionless, `index.*`); null when nothing exists. */
function resolveRelative(realRoot: string, fromRel: string, spec: string): string | null {
	const base = path.resolve(realRoot, path.dirname(fromRel), spec);
	const ext = path.extname(base);
	const candidates = [base, ...(JS_TO_TS[ext] ?? []).map((e) => base.slice(0, -ext.length) + e), ...RESOLVE_EXTS.map((e) => base + e), ...RESOLVE_EXTS.map((e) => path.join(base, `index${e}`))];
	for (const candidate of candidates) {
		try {
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch {}
	}
	return null;
}

/** Raw specifier match: glob match, or bare package name covering its subpaths (`react` covers `react/jsx-runtime`). */
function rawMatches(pattern: string, spec: string): boolean {
	return path.matchesGlob(spec, pattern) || (!/[*?[{]/.test(pattern) && spec.startsWith(`${pattern}/`));
}

/**
 * Deterministic import-boundary check over the TypeScript AST. For each rule, files matching the
 * root-relative glob `from` are parsed; every literal import/export-from/import-equals/dynamic import/require
 * is violated when a `disallow` glob matches the raw specifier or the resolved root-relative target.
 * Returns sorted problems; anything that prevents full analysis is reported as `analysis incomplete: …`,
 * so an empty array means every matched file was analyzed and no rule was violated.
 */
export async function architectureProblems(root: string, policy: ProjectPolicy): Promise<string[]> {
	if (policy.boundaries.length === 0) return [];
	const scopes = [...new Set(policy.boundaries.map(rule => {
		const parts = rule.from.split("/");
		const wildcard = parts.findIndex(part => part.includes("*") || part.includes("?") || part.includes("[") || part.includes("{") || part.includes("("));
		return parts.slice(0, wildcard < 0 ? -1 : wildcard).join("/") || ".";
	}))];
	let ts: typeof TS;
	let walk: Walk;
	let realRoot: string;
	try {
		ts = loadTypeScript();
		realRoot = fs.realpathSync(path.resolve(root));
		walk = walkSource(realRoot, scopes);
	} catch (error) {
		return [`analysis incomplete: ${error instanceof Error ? error.message : String(error)}`];
	}
	const problems = new Set<string>();
	for (const reason of walk.incomplete) problems.add(`analysis incomplete: ${reason}`);
	const parsed = new Map<string, Parsed | string>();
	for (const rule of policy.boundaries) {
		const files = walk.files.filter((rel) => CODE_EXT.test(rel) && path.matchesGlob(rel, rule.from));
		if (files.length === 0) problems.add(`analysis incomplete: boundary '${rule.from}' matched no TS/JS files`);
		for (const rel of files) {
			let result = parsed.get(rel);
			if (result === undefined) {
				try {
					const source = readSource(realRoot, rel);
					result = typeof source === "string" ? parseSource(ts, rel, source) : source.skipped;
				} catch (error) {
					result = error instanceof Error ? error.message : String(error);
				}
				parsed.set(rel, result);
			}
			if (typeof result === "string") {
				problems.add(`analysis incomplete: ${rel} not analyzed (${result})`);
				continue;
			}
			if (result.parseErrors > 0) problems.add(`analysis incomplete: ${result.parseErrors} parse error(s) in ${rel}`);
			for (const line of result.nonLiteral) problems.add(`analysis incomplete: non-literal dynamic import in ${rel}:${line}`);
			for (const { spec, line } of result.imports) {
				let target: string | null = null;
				if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
					const resolved = resolveRelative(realRoot, rel, spec);
					const abs = resolved ?? path.resolve(realRoot, path.dirname(rel), spec);
					if (!isInside(realRoot, abs)) {
						problems.add(`${rel}:${line}: imports '${spec}' outside the project root`);
						continue;
					}
					target = posix(path.relative(realRoot, abs));
				}
				const hit = rule.disallow.find((pattern) => rawMatches(pattern, spec) || (target !== null && (path.matchesGlob(target, pattern) || target === pattern)));
				if (hit !== undefined) {
					problems.add(`${rel}:${line}: imports '${spec}'${target !== null ? ` (${target})` : ""} disallowed by boundary '${rule.from}' (${hit}): ${rule.message}`);
				}
			}
		}
	}
	return [...problems].sort();
}
