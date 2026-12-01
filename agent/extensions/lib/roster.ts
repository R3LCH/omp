import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Shared roster state: the policy file, and the model-health file that drives
 * failover. Imported by `swarm.ts` (spawn resolution) and `failover.ts`
 * (liveness probing). Files under `extensions/lib/` are not auto-loaded as
 * extensions, so this module is a plain library.
 */

/** Effort ladder, lowest to highest. */
export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".omp", "agent");
export const ROSTER_PATH = join(AGENT_DIR, "roster.jsonc");
/** Machine-written overrides, merged over `roster.jsonc` so its comments survive. */
export const ROSTER_LOCAL_PATH = join(AGENT_DIR, "roster.local.json");
/** A project override is opt-in; machine-local preferences remain the default. */
export function rosterOverridePath(cwd = process.cwd()): string {
	const scoped = join(resolve(cwd), ".omp", "roster.local.json");
	try {
		if (statSync(scoped).isFile()) return scoped;
	} catch {
		// An absent project override must not create or adopt another project's state.
	}
	return ROSTER_LOCAL_PATH;
}
export const AGENTS_DIR = join(AGENT_DIR, "agents");
/**
 * Health is shared by every omp on this machine: one session discovering that a
 * provider is down spares the others the same failed turn, and the state
 * survives a restart.
 */
export const HEALTH_PATH = join(AGENT_DIR, "..", "run", "model-health.json");

export interface Candidate {
	upTo: string;
	model: string;
	effort: Effort;
	fallback: string[];
}

/**
 * How strictly the supreme orchestrator is kept out of worker work.
 *
 *   off     — no policy; Main spawns whatever it wants.
 *   advise  — Main may run workers itself; a fan-out larger than
 *             `directSpawnLimit` earns a one-time reminder to delegate.
 *   strict  — Main may run at most `directSpawnLimit` workers per call; a
 *             bigger fan-out is blocked and must go through orchestrators.
 */
export type HierarchyMode = "off" | "advise" | "strict";

export interface Hierarchy {
	mode: HierarchyMode;
	/** Worker spawns Main may issue directly in one call (small tasks). */
	directSpawnLimit: number;
	/** Agent types Main may always spawn, never counted against the limit. */
	mainMaySpawn: string[];
}

export interface Failover {
	enabled: boolean;
	probeIntervalSec: number;
	probeTimeoutSec: number;
	graceSec: number;
	offlineTtlSec: number;
	probeMaxTokens: number;
	chains: Record<string, string[]>;
}

export interface Roster {
	difficulty: string[];
	models: Record<string, { min: Effort; max: Effort }>;
	roles: Record<string, Candidate[]>;
	agents: Record<string, string>;
	defaults: { role: string; difficulty: string };
	effortHints: Record<string, string>;
	hierarchy: Hierarchy;
	failover: Failover;
}

export interface HealthEntry {
	state: "live" | "offline";
	since: number;
	reason?: string;
	lastProbe?: number;
	pid?: number;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

export function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => typeof entry === "string");
}

/** Strip `//` and block comments and trailing commas, respecting string literals. */
export function stripJsonc(source: string): string {
	let out = "";
	let inString = false;
	let inLine = false;
	let inBlock = false;
	for (let index = 0; index < source.length; index++) {
		const char = source[index] ?? "";
		const next = source[index + 1] ?? "";
		if (inLine) {
			if (char === "\n") {
				inLine = false;
				out += char;
			}
			continue;
		}
		if (inBlock) {
			if (char === "*" && next === "/") {
				inBlock = false;
				index++;
			}
			continue;
		}
		if (inString) {
			out += char;
			if (char === "\\") {
				out += next;
				index++;
				continue;
			}
			if (char === '"') inString = false;
			continue;
		}
		if (char === "/" && next === "/") {
			inLine = true;
			continue;
		}
		if (char === "/" && next === "*") {
			inBlock = true;
			index++;
			continue;
		}
		if (char === '"') inString = true;
		out += char;
	}
	return out.replace(/,(\s*[}\]])/g, "$1");
}

/** Section-wise merge: ladders and chains replace, leaf keys merge. */
export function mergeRoster(base: Record<string, unknown>, local: Record<string, unknown>): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(local)) {
		const baseSection = asRecord(merged[key]);
		const localSection = asRecord(value);
		merged[key] = baseSection && localSection ? { ...baseSection, ...localSection } : value;
	}
	return merged;
}

function parseHierarchy(raw: unknown, problems: string[]): Hierarchy {
	const record = asRecord(raw) ?? {};
	const modes: Record<string, HierarchyMode> = { off: "off", advise: "advise", strict: "strict" };
	let mode: HierarchyMode | undefined = typeof record.mode === "string" ? modes[record.mode] : undefined;
	if (record.mode !== undefined && !mode) problems.push(`hierarchy.mode "${String(record.mode)}" is not off | advise | strict`);
	// Legacy boolean form.
	if (!mode && typeof record.enforce === "boolean") mode = record.enforce ? "strict" : "off";
	const limit = record.directSpawnLimit;
	return {
		mode: mode ?? "advise",
		directSpawnLimit: typeof limit === "number" && Number.isFinite(limit) && limit >= 0 ? limit : 3,
		mainMaySpawn: asStringArray(record.mainMaySpawn),
	};
}

function parseFailover(raw: unknown, models: Record<string, unknown>, problems: string[]): Failover {
	const record = asRecord(raw) ?? {};
	const chains: Record<string, string[]> = {};
	for (const [key, value] of Object.entries(asRecord(record.chains) ?? {})) {
		const entries = asStringArray(value);
		if (entries.length === 0) {
			problems.push(`failover.chains["${key}"] must be a non-empty array of model selectors`);
			continue;
		}
		for (const entry of entries) {
			if (entry.endsWith("/*")) {
				problems.push(`failover.chains["${key}"] entry "${entry}" is a wildcard; chain entries must be concrete models`);
				continue;
			}
			if (!models[entry]) problems.push(`failover.chains["${key}"] entry "${entry}" has no entry in \`models\``);
		}
		chains[key] = entries;
	}
	const number = (value: unknown, fallback: number): number =>
		typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
	return {
		enabled: record.enabled !== false,
		probeIntervalSec: number(record.probeIntervalSec, 180),
		probeTimeoutSec: number(record.probeTimeoutSec, 25),
		graceSec: number(record.graceSec, 60),
		offlineTtlSec: number(record.offlineTtlSec, 1800),
		probeMaxTokens: number(record.probeMaxTokens, 16),
		chains,
	};
}

export function parseRoster(raw: Record<string, unknown>, problems: string[]): Roster {
	const difficulty = asStringArray(raw.difficulty);
	if (difficulty.length === 0) problems.push("`difficulty` must be a non-empty array of names, easiest first");

	const models: Record<string, { min: Effort; max: Effort }> = {};
	for (const [name, value] of Object.entries(asRecord(raw.models) ?? {})) {
		const window = asRecord(value);
		const min = EFFORTS.find((effort) => effort === window?.min);
		const max = EFFORTS.find((effort) => effort === window?.max);
		if (!min || !max) {
			problems.push(`models["${name}"] needs \`min\` and \`max\` from ${EFFORTS.join(", ")}`);
			continue;
		}
		if (EFFORTS.indexOf(min) > EFFORTS.indexOf(max)) {
			problems.push(`models["${name}"]: min ${min} is above max ${max}`);
			continue;
		}
		models[name] = { min, max };
	}

	const roles: Record<string, Candidate[]> = {};
	for (const [role, value] of Object.entries(asRecord(raw.roles) ?? {})) {
		if (!Array.isArray(value) || value.length === 0) {
			problems.push(`roles["${role}"] must be a non-empty candidate array`);
			continue;
		}
		const candidates: Candidate[] = [];
		for (const entry of value) {
			const candidate = asRecord(entry);
			const model = candidate?.model;
			const upTo = candidate?.upTo;
			const effort = EFFORTS.find((level) => level === candidate?.effort);
			if (typeof model !== "string" || typeof upTo !== "string" || !effort) {
				problems.push(`roles["${role}"] has a candidate missing \`model\`, \`upTo\`, or a valid \`effort\``);
				continue;
			}
			if (!difficulty.includes(upTo)) problems.push(`roles["${role}"]: upTo "${upTo}" is not in the difficulty ladder`);
			if (!models[model]) problems.push(`roles["${role}"]: model "${model}" has no entry in \`models\``);
			candidates.push({ model, upTo, effort, fallback: asStringArray(candidate?.fallback) });
		}
		if (candidates.length > 0) roles[role] = candidates;
	}

	const agents: Record<string, string> = {};
	for (const [agent, role] of Object.entries(asRecord(raw.agents) ?? {})) {
		if (typeof role !== "string") continue;
		if (!roles[role]) problems.push(`agents["${agent}"] points at unknown role "${role}"`);
		agents[agent] = role;
	}

	const rawDefaults = asRecord(raw.defaults) ?? {};
	const defaultRole = typeof rawDefaults.role === "string" ? rawDefaults.role : (Object.keys(roles)[0] ?? "");
	const defaultDifficulty =
		typeof rawDefaults.difficulty === "string"
			? rawDefaults.difficulty
			: (difficulty[Math.floor(difficulty.length / 2)] ?? "");
	if (!roles[defaultRole]) problems.push(`defaults.role "${defaultRole}" is not a configured role`);
	if (!difficulty.includes(defaultDifficulty)) problems.push(`defaults.difficulty "${defaultDifficulty}" is not in the ladder`);

	const effortHints: Record<string, string> = {};
	for (const [hint, level] of Object.entries(asRecord(raw.effortHints) ?? {})) {
		if (typeof level !== "string") continue;
		if (!difficulty.includes(level)) problems.push(`effortHints["${hint}"] → "${level}" is not in the difficulty ladder`);
		effortHints[hint] = level;
	}

	const rawHierarchy = asRecord(raw.hierarchy) ?? {};
	return {
		difficulty,
		models,
		roles,
		agents,
		defaults: { role: defaultRole, difficulty: defaultDifficulty },
		effortHints,
		hierarchy: parseHierarchy(raw.hierarchy, problems),
		failover: parseFailover(raw.failover, models, problems),
	};
}

let cached: Roster | undefined;
let cachedProblems: string[] = [];
let cachedStamp = "";

export interface LoadedRoster {
	roster?: Roster;
	problems: string[];
}

/** Reload when policy files or workspace scope change; problems are returned. */
export function loadRoster(force = false, cwd = process.cwd()): LoadedRoster {
	const scopedPath = rosterOverridePath(cwd);
	const overrides = [ROSTER_LOCAL_PATH, ...(scopedPath !== ROSTER_LOCAL_PATH ? [scopedPath] : [])];
	const stamp = [ROSTER_PATH, ...overrides]
		.map((path) => {
			try {
				const stats = statSync(path);
				return `${path}:${stats.mtimeMs}:${stats.size}`;
			} catch {
				return `${path}:-`;
			}
		})
		.join("|");
	if (!force && stamp === cachedStamp && cached) return { roster: cached, problems: cachedProblems };
	cachedStamp = stamp;
	const problems: string[] = [];
	let base: Record<string, unknown> | undefined;
	try {
		base = asRecord(JSON.parse(stripJsonc(readFileSync(ROSTER_PATH, "utf8"))));
	} catch (err) {
		problems.push(`cannot read ${ROSTER_PATH}: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!base) {
		cached = undefined;
		cachedProblems = problems;
		return { problems };
	}
	for (const path of overrides) {
		try {
			const local = asRecord(JSON.parse(stripJsonc(readFileSync(path, "utf8"))));
			if (local) base = mergeRoster(base, local);
		} catch (err) {
			const missing = err instanceof Error && "code" in err && err.code === "ENOENT";
			if (!missing) problems.push(`ignoring ${path}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	const parsed = parseRoster(base, problems);
	if (Object.keys(parsed.roles).length === 0) {
		problems.push("no usable roles; every spawn falls back to harness defaults");
		cached = undefined;
	} else {
		cached = parsed;
	}
	cachedProblems = problems;
	return { roster: cached, problems };
}

/**
 * The ordered failover chain for a model: the model itself, then its configured
 * successors. Exact `provider/model` key wins over a `provider/*` wildcard,
 * matching the harness's own `retry.fallbackChains` precedence.
 */
export function chainFor(roster: Roster, model: string): string[] {
	const slash = model.indexOf("/");
	const wildcard = slash > 0 ? `${model.slice(0, slash)}/*` : undefined;
	const configured = roster.failover.chains[model] ?? (wildcard ? roster.failover.chains[wildcard] : undefined) ?? [];
	const chain = [model];
	for (const entry of configured) if (entry !== model && !chain.includes(entry)) chain.push(entry);
	return chain;
}

/** Clamp into the model's configured window, then into the levels it exposes. */
export function clampEffort(roster: Roster, model: string, asked: Effort, ladder?: string[]): Effort {
	let effort = asked;
	const window = roster.models[model];
	if (window) {
		if (EFFORTS.indexOf(effort) < EFFORTS.indexOf(window.min)) effort = window.min;
		if (EFFORTS.indexOf(effort) > EFFORTS.indexOf(window.max)) effort = window.max;
	}
	if (ladder && ladder.length > 0 && !ladder.includes(effort)) {
		const below = EFFORTS.filter((level) => ladder.includes(level) && EFFORTS.indexOf(level) <= EFFORTS.indexOf(effort));
		const chosen = below[below.length - 1] ?? EFFORTS.find((level) => ladder.includes(level));
		if (chosen) effort = chosen;
	}
	return effort;
}

export function readHealth(): Record<string, HealthEntry> {
	const health: Record<string, HealthEntry> = {};
	let raw: Record<string, unknown> | undefined;
	try {
		raw = asRecord(JSON.parse(readFileSync(HEALTH_PATH, "utf8")));
	} catch {
		return health;
	}
	for (const [model, value] of Object.entries(raw ?? {})) {
		const entry = asRecord(value);
		const state = entry?.state;
		const since = entry?.since;
		if (state !== "live" && state !== "offline") continue;
		health[model] = {
			state,
			since: typeof since === "number" ? since : 0,
			...(typeof entry?.reason === "string" ? { reason: entry.reason } : {}),
			...(typeof entry?.lastProbe === "number" ? { lastProbe: entry.lastProbe } : {}),
			...(typeof entry?.pid === "number" ? { pid: entry.pid } : {}),
		};
	}
	return health;
}

/** Read-merge-write so concurrent sessions do not clobber each other's findings. */
export function writeHealth(model: string, entry: HealthEntry | undefined): Record<string, HealthEntry> {
	const health = readHealth();
	if (entry) health[model] = entry;
	else delete health[model];
	const temp = `${HEALTH_PATH}.${process.pid}.tmp`;
	try {
		mkdirSync(join(HEALTH_PATH, ".."), { recursive: true });
		writeFileSync(temp, `${JSON.stringify(health, null, 1)}\n`);
		renameSync(temp, HEALTH_PATH);
	} catch {
		// health is a hint; a failed write must not break a spawn
	}
	return health;
}

/**
 * A model counts as offline only while the demotion is fresh: nothing probes a
 * model after every session exits, so a stale entry must not blacklist it
 * forever.
 */
export function isOffline(roster: Roster, health: Record<string, HealthEntry>, model: string, now = Date.now()): boolean {
	const entry = health[model];
	if (!entry || entry.state !== "offline") return false;
	return now - entry.since < roster.failover.offlineTtlSec * 1000;
}
