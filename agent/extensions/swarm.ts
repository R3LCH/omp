import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	AGENTS_DIR,
	asRecord,
	asStringArray,
	chainFor,
	clampEffort,
	type Effort,
	EFFORTS,
	type HealthEntry,
	type HierarchyMode,
	isOffline,
	loadRoster,
	mergeRoster,
	parseRoster,
	readHealth,
	rosterOverridePath,
	ROSTER_PATH,
	type Roster,
	stripJsonc,
} from "./lib/roster.ts";

/**
 * Swarm — spawn policy, worker groups, and failure continuation.
 *
 * 1. ROSTER. `~/.omp/agent/roster.jsonc` (plus generated `roster.local.json`
 *    overrides) is the authoritative model/effort policy. Every subagent spawn
 *    — from the `swarm` tool and from plain `task` calls alike — is resolved
 *    against it: role → difficulty → candidate model → failover chain → effort,
 *    clamped to the chosen model's window and to the levels it really supports.
 *
 *    The decision is enforced by materializing a generated agent alias whose
 *    frontmatter carries an exact `model` and `thinking-level`, and rewriting
 *    the spawn to that alias in the `tool_call` hook. That mechanism is
 *    deliberate: `task.agentModelOverrides` is read when a spawn's job *starts*,
 *    not when it is dispatched, so a settings override cannot give two items of
 *    one call different models (measured: two dispatches with an override swap
 *    between them both resolved to the second selector). Aliases carry the
 *    decision per item, with no shared mutable state and no race.
 *
 *    Nothing here consults `defaultThinkingLevel: auto`. Auto classification is
 *    what overshoots — it reads an assignment as harder than it is and bills the
 *    top tier. Difficulty is stated by the orchestrator and clamped by config.
 *
 *    Offline models are skipped at resolution time using the shared health file
 *    that `failover.ts` maintains, so a spawn never starts on a model another
 *    session just found dead.
 *
 * 2. GROUPS. `swarm spawn` forms a named team on top of the native machinery:
 *    members are ordinary `task` subagents (Agent Hub rows, `agent://`,
 *    `history://`), plus a group-scoped channel and aggregate completion state,
 *    which `task`/`hub` have no concept of.
 *
 * 3. CONTINUATION. A subagent whose run fails is left `idle` with a live
 *    session and is never restarted. On a `failed` lifecycle event it is sent a
 *    continuation instruction, with bounded attempts and backoff.
 */

/** Generated alias prefix. Pruned when stale; never hand-edited. */
const ALIAS_PREFIX = "_r.";
/** An alias untouched for this long belongs to a session that is gone. */
const ALIAS_STALE_MS = 30 * 60_000;

/** Registry statuses that mean "no longer working". */
const SETTLED: Record<string, true> = { idle: true, parked: true, aborted: true };

const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 2_000;
const RETRY_MAX_DELAY_MS = 20_000;
const WAIT_POLL_MS = 750;
const WAIT_DEFAULT_MS = 120_000;
const WAIT_MAX_MS = 900_000;
const HEALTH_CACHE_MS = 5_000;

interface Decision {
	agent: string;
	role: string;
	difficulty: string;
	model: string;
	effort: Effort;
	/** Remaining chain entries, handed to the harness as in-run fallbacks. */
	fallback: string[];
	/** Set when the candidate's effort was outside the model's window or ladder. */
	clampedFrom?: Effort;
	/** Set when the candidate's own model was skipped as offline. */
	demotedFrom?: string;
}

interface AgentDefinition {
	name: string;
	description: string;
	systemPrompt: string;
	tools?: string[];
	spawns?: string[] | string;
	output?: unknown;
	blocking?: boolean;
	autoloadSkills?: string[];
	readSummarize?: boolean;
	prewalk?: boolean | string;
	advisor?: boolean | string;
}

interface AgentRef {
	id: string;
	status: string;
	agentType?: string;
	sessionFile?: string;
	session?: LiveSession;
	model?: { provider?: string; id?: string };
}

interface LiveSession {
	isDisposed?: boolean;
	deliverIrcMessage?: (message: IrcMessage) => Promise<void>;
	getToolByName?: (name: string) => LiveTool | undefined;
}

interface IrcMessage {
	id: string;
	from: string;
	to: string;
	body: string;
	ts: number;
}

interface LiveTool {
	execute: (
		toolCallId: string,
		input: unknown,
		signal: AbortSignal | undefined,
		onUpdate: Parameters<ToolDefinition["execute"]>[3],
		ctx: ExtensionContext,
	) => Promise<{ content?: unknown; details?: unknown }>;
}

interface Registry {
	list: () => AgentRef[];
	get: (id: string) => AgentRef | undefined;
}

interface Group {
	name: string;
	context: string;
	members: string[];
	createdAt: number;
}

interface TaskItem extends Record<string, unknown> {
	name?: string;
	agent?: string;
	task?: string;
	effort?: string;
}

/** `implementer` + `router-cheap/gpt-6-astra` + `high` → `_r.implementer.router-cheap-gpt-6-astra.high`. */
function aliasNameFor(base: string, model: string, effort: Effort): string {
	return `${ALIAS_PREFIX}${base}.${model.replace(/[^A-Za-z0-9]+/g, "-")}.${effort}`;
}

function frontmatterValue(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value);
	if (Array.isArray(value) || (typeof value === "object" && value !== null)) return JSON.stringify(value);
	return String(value);
}

export default function (pi: ExtensionAPI) {
	pi.setLabel("Swarm");

	// Package exports of the host; typed as a bag because the harness ships no
	// public surface for the registry, lifecycle channel, or agent discovery.
	const exports = (pi as unknown as { pi: Record<string, unknown> }).pi;
	const bus = (pi as unknown as { events?: { on?: (channel: string, cb: (payload: unknown) => void) => void } }).events;
	const lifecycleChannel =
		typeof exports.TASK_SUBAGENT_LIFECYCLE_CHANNEL === "string"
			? exports.TASK_SUBAGENT_LIFECYCLE_CHANNEL
			: "task:subagent:lifecycle";
	const mainAgentId = typeof exports.MAIN_AGENT_ID === "string" ? exports.MAIN_AGENT_ID : "Main";

	const groups = new Map<string, Group>();
	const retries = new Map<string, number>();
	let autoRetry = true;
	let rosterProblems: string[] = [];
	let rosterCwd = process.cwd();

	const roster = (force = false): Roster | undefined => {
		const loaded = loadRoster(force, rosterCwd);
		rosterProblems = loaded.problems;
		return loaded.roster;
	};

	pi.on("session_switch", (_event, ctx) => { rosterCwd = ctx.cwd; });

	const registry = (): Registry | undefined => {
		const ctor = exports.AgentRegistry as { global?: () => Registry } | undefined;
		try {
			return ctor?.global?.();
		} catch {
			return undefined;
		}
	};

	/**
	 * The ref for the session this extension instance belongs to — matched by
	 * session file, because a subagent runs its own runner and must not act as Main.
	 */
	const selfRef = (ctx: ExtensionContext): AgentRef | undefined => {
		const reg = registry();
		if (!reg) return undefined;
		const manager = ctx.sessionManager as { getSessionFile?: () => string | undefined } | undefined;
		const file = manager?.getSessionFile?.();
		const refs = reg.list();
		if (file) {
			const target = resolve(file);
			const match = refs.find((ref) => ref.sessionFile && resolve(ref.sessionFile) === target);
			if (match) return match;
		}
		return reg.get(mainAgentId) ?? refs[0];
	};

	// The health file is written by `failover.ts` (and by other omp processes);
	// re-read it on a short cache so a demotion lands on the next spawn.
	let healthCache: Record<string, HealthEntry> = {};
	let healthStamp = 0;
	const health = (): Record<string, HealthEntry> => {
		if (Date.now() - healthStamp > HEALTH_CACHE_MS) {
			healthStamp = Date.now();
			healthCache = readHealth();
		}
		return healthCache;
	};

	/**
	 * Session-scoped mode override: set when the user says "just do it yourself".
	 * Never persisted, so the next session is back on the configured mode.
	 */
	let modeOverride: HierarchyMode | undefined;
	/** The delegation reminder is worth saying once per session, not every call. */
	let nudged = false;

	/**
	 * Decide whether Main may run these worker spawns itself.
	 *
	 * Small fan-outs are always its own business — dispatching an orchestrator to
	 * run one implementer costs a spawn and a hand-off for nothing. Only work
	 * that is genuinely several slices is pushed down the hierarchy, and in
	 * `advise` mode even that is a reminder rather than a refusal.
	 */
	const hierarchyGate = (agents: string[], via: "task" | "swarm"): { block?: string } => {
		const active = roster();
		if (!active) return {};
		const mode = modeOverride ?? active.hierarchy.mode;
		if (mode === "off") return {};
		const workers = agents.filter(
			(agent) => !agent.startsWith(ALIAS_PREFIX) && !active.hierarchy.mainMaySpawn.includes(agent),
		);
		const limit = active.hierarchy.directSpawnLimit;
		if (workers.length === 0 || workers.length <= limit) return {};
		const types = [...new Set(workers)].join(", ");
		const escape = `If this is one small piece of work, or the user asked you to run it yourself, call \`swarm op:"hierarchy" mode:"off"\` (this session only) and retry.`;
		if (mode === "strict") {
			return {
				block: [
					`Hierarchy: as the supreme orchestrator you may run up to ${limit} worker(s) yourself per call; this call asks for ${workers.length} (${types}).`,
					`Split the work and dispatch \`orchestrator\` agents instead — each forms its own swarm and states a difficulty per worker.`,
					`Always allowed directly: ${active.hierarchy.mainMaySpawn.join(", ") || "(none)"}.`,
					escape,
				].join(" "),
			};
		}
		if (!nudged) {
			nudged = true;
			void pi.sendMessage(
				{
					customType: "dev.omp.swarm.hierarchy-nudge",
					content: [
						`You just fanned out ${workers.length} workers (${types}) directly via \`${via}\`.`,
						`That is allowed, but work this wide is usually cheaper and cleaner as one \`orchestrator\` per slice: each decomposes its slice, runs its own swarm, and integrates before reporting.`,
						`Keep doing it yourself when the slices are small or the user asked for it.`,
					].join(" "),
					display: true,
					details: { workers: workers.length, via },
					attribution: "user",
				},
				{ deliverAs: "aside", triggerTurn: false },
			);
		}
		return {};
	};

	const resolveSpawn = (
		agent: string,
		request: { role?: string; difficulty?: string; model?: string; effort?: string; effortHint?: string },
		ctx: ExtensionContext,
	): Decision | { error: string } => {
		rosterCwd = ctx.cwd;
		const active = roster();
		if (!active) return { error: rosterProblems.join("; ") || "roster unavailable" };

		const role = request.role ?? active.agents[agent] ?? active.defaults.role;
		const candidates = active.roles[role];
		if (!candidates) return { error: `unknown role "${role}" (have: ${Object.keys(active.roles).join(", ")})` };

		const hinted = request.effortHint ? active.effortHints[request.effortHint] : undefined;
		const difficulty = request.difficulty ?? hinted ?? active.defaults.difficulty;
		const wanted = active.difficulty.indexOf(difficulty);
		if (wanted < 0) return { error: `unknown difficulty "${difficulty}" (have: ${active.difficulty.join(", ")})` };

		const candidate =
			candidates.find((entry) => active.difficulty.indexOf(entry.upTo) >= wanted) ?? candidates[candidates.length - 1];
		if (!candidate) return { error: `role "${role}" has no candidates` };

		// Role-specific fallback beats the model's generic chain; a pinned model
		// still gets its chain, because "configured model offline" is exactly the
		// case failover exists for.
		const wantedModel = request.model ?? candidate.model;
		const chain =
			!request.model && candidate.fallback.length > 0 ? [wantedModel, ...candidate.fallback] : chainFor(active, wantedModel);
		const now = Date.now();
		const liveAt = chain.findIndex((entry) => !isOffline(active, health(), entry, now));
		const chosenAt = liveAt < 0 ? 0 : liveAt;
		const model = chain[chosenAt] ?? wantedModel;

		const asked = EFFORTS.find((level) => level === request.effort) ?? candidate.effort;
		// The chosen model's real effort ladder; `resolve` throws on an unknown
		// selector, and an unknown ladder just means "clamp by config only".
		let efforts: string[] = [];
		try {
			efforts = asStringArray(asRecord(asRecord(ctx.models?.resolve?.(model))?.thinking)?.efforts);
		} catch {
			efforts = [];
		}
		const effort = clampEffort(active, model, asked, efforts);

		return {
			agent,
			role,
			difficulty,
			model,
			effort,
			fallback: chain.slice(chosenAt + 1),
			...(effort === asked ? {} : { clampedFrom: asked }),
			...(model === wantedModel ? {} : { demotedFrom: wantedModel }),
		};
	};

	// ── Alias materialization ────────────────────────────────────────────────────
	const definitionsOf = async (cwd: string): Promise<AgentDefinition[]> => {
		const discover = exports.discoverAgents;
		if (typeof discover !== "function") return [];
		try {
			const result = asRecord(await discover(cwd, homedir()));
			const agents = result?.agents;
			if (!Array.isArray(agents)) return [];
			return agents.filter((entry): entry is AgentDefinition => {
				const record = asRecord(entry);
				return typeof record?.name === "string" && typeof record?.systemPrompt === "string";
			});
		} catch {
			return [];
		}
	};

	const aliasCache = new Map<string, { body: string; mtimeMs: number; size: number; refreshedAt: number }>();

	/**
	 * Write (or refresh) the generated agent that pins one decision, and return
	 * its name. Content is derived from the base definition so tools, spawn
	 * rights, and read behavior survive; only model and effort are pinned.
	 */
	const materialize = (base: AgentDefinition, decision: Decision): string | undefined => {
		const name = aliasNameFor(base.name, decision.model, decision.effort);
		const chain = [decision.model, ...decision.fallback];
		const lines = [
			"---",
			`name: ${name}`,
			`description: ${JSON.stringify(
				`ROSTER ALIAS (generated, do not call directly) — ${base.name} on ${decision.model}:${decision.effort}`,
			)}`,
			`model: ${JSON.stringify(chain.length === 1 ? chain[0] : chain)}`,
			`thinking-level: ${decision.effort}`,
		];
		if (base.tools && base.tools.length > 0) lines.push(`tools: ${frontmatterValue(base.tools)}`);
		if (base.spawns !== undefined) lines.push(`spawns: ${frontmatterValue(base.spawns)}`);
		if (base.output !== undefined && base.output !== null) lines.push(`output: ${JSON.stringify(base.output)}`);
		if (base.blocking === true) lines.push("blocking: true");
		if (base.autoloadSkills && base.autoloadSkills.length > 0)
			lines.push(`autoloadSkills: ${frontmatterValue(base.autoloadSkills)}`);
		if (base.readSummarize === false) lines.push("read-summarize: false");
		if (base.prewalk !== undefined) lines.push(`prewalk: ${frontmatterValue(base.prewalk)}`);
		if (base.advisor !== undefined) lines.push(`advisor: ${frontmatterValue(base.advisor)}`);
		lines.push("---", "", base.systemPrompt.trim(), "");
		const body = lines.join("\n");
		const path = join(AGENTS_DIR, `${name}.md`);
		try {
			const observed = existsSync(path) ? statSync(path) : undefined;
			const cached = aliasCache.get(name);
			const now = Date.now();
			if (cached && cached.body === body && observed?.mtimeMs === cached.mtimeMs &&
				observed.size === cached.size && now - cached.refreshedAt < 60_000) return name;
			if (observed && readFileSync(path, "utf8") === body) {
				// Refresh before the pruning window, not on every dispatch.
				const time = new Date(now);
				utimesSync(path, time, time);
			} else {
				mkdirSync(AGENTS_DIR, { recursive: true });
				writeFileSync(path, body);
			}
			const saved = statSync(path);
			aliasCache.set(name, { body, mtimeMs: saved.mtimeMs, size: saved.size, refreshedAt: now });
			return name;
		} catch {
			aliasCache.delete(name);
			return undefined;
		}
	};

	const pruneAliases = (): number => {
		let removed = 0;
		const cutoff = Date.now() - ALIAS_STALE_MS;
		try {
			for (const file of readdirSync(AGENTS_DIR)) {
				if (!file.startsWith(ALIAS_PREFIX) || !file.endsWith(".md")) continue;
				const path = join(AGENTS_DIR, file);
				try {
					if (statSync(path).mtimeMs > cutoff) continue;
					rmSync(path);
					removed++;
				} catch {
					// raced with another session; leave it
				}
			}
		} catch {
			// no agents dir yet
		}
		return removed;
	};

	/** Resolve one spawn and pin it to an alias; returns the agent name to spawn. */
	const pin = async (
		agent: string,
		request: { role?: string; difficulty?: string; model?: string; effort?: string; effortHint?: string },
		ctx: ExtensionContext,
	): Promise<{ name: string; decision: Decision } | { error: string }> => {
		const decision = resolveSpawn(agent, request, ctx);
		if ("error" in decision) return decision;
		const base = (await definitionsOf(ctx.cwd)).find((entry) => entry.name === agent);
		if (!base) return { error: `unknown agent type "${agent}"` };
		const name = materialize(base, decision);
		if (!name) return { error: `could not write the roster alias for ${agent} (check ${AGENTS_DIR})` };
		return { name, decision };
	};

	const describeDecision = (label: string, agent: string, decision: Decision): string => {
		const clamp = decision.clampedFrom ? ` (clamped from ${decision.clampedFrom})` : "";
		const demoted = decision.demotedFrom ? ` (failover: ${decision.demotedFrom} offline)` : "";
		return `  - ${label}: ${agent} · ${decision.role}/${decision.difficulty} → ${decision.model}:${decision.effort}${clamp}${demoted}`;
	};

	// ── Enforcement on plain `task` calls ────────────────────────────────────────
	pi.on("tool_call", async (event, ctx: ExtensionContext) => {
		const probe = asRecord(event);
		if (probe?.toolName !== "task") return;
		const input = asRecord(probe.input);
		if (!input) return;
		const rawItems = Array.isArray(input.tasks) ? input.tasks : "task" in input || "steps" in input ? [input] : [];
		if (rawItems.length === 0) return;
		const active = roster();
		if (!active) return;

		const isMain = selfRef(ctx)?.id === mainAgentId;
		const items: TaskItem[] = [];
		for (const entry of rawItems) {
			const record = asRecord(entry);
			if (!record) return;
			items.push(record);
		}

		if (isMain) {
			const gate = hierarchyGate(
				items.map((item) => item.agent ?? "task"),
				"task",
			);
			if (gate.block) return { block: true, reason: gate.block };
		}

		const revised: TaskItem[] = [];
		const notes: string[] = [];
		let changed = false;
		for (const item of items) {
			const agent = item.agent ?? "task";
			// Already pinned (a `swarm` dispatch, or a re-entrant call): leave it alone.
			// Explicit selectors belong to the native host, including capability refusals.
			const explicitModel = typeof item.model === "string"
				? item.model.trim().length > 0
				: Array.isArray(item.model) && item.model.some(model => typeof model === "string" && model.trim().length > 0);
			if (agent.startsWith(ALIAS_PREFIX) || explicitModel) {
				revised.push(item);
				continue;
			}
			const pinned = await pin(agent, { effortHint: item.effort }, ctx);
			if ("error" in pinned) {
				notes.push(`${agent}: ${pinned.error}`);
				revised.push(item);
				continue;
			}
			changed = true;
			const { effort, ...rest } = item;
			revised.push({ ...rest, agent: pinned.name });
			notes.push(
				`${agent} → ${pinned.decision.model}:${pinned.decision.effort}${pinned.decision.demotedFrom ? " (failover)" : ""}`,
			);
		}
		if (!changed) return;
		ctx.ui?.setStatus?.("roster", notes.slice(0, 2).join(" · "));
		if (Array.isArray(input.tasks)) return { input: { ...input, tasks: revised } };
		return { input: revised[0] };
	});

	// ── Supervisor: continue subagents whose run failed ──────────────────────────
	const deliver = async (from: string, to: string, body: string): Promise<string> => {
		const session = registry()?.get(to)?.session;
		if (!session?.deliverIrcMessage) return "no live session";
		// `isDisposed` is a getter on AgentSession, not a method.
		if (session.isDisposed === true) return "disposed";
		try {
			await session.deliverIrcMessage({ id: crypto.randomUUID(), from, to, body, ts: Date.now() });
			return "delivered";
		} catch (err) {
			return `failed: ${err instanceof Error ? err.message : String(err)}`;
		}
	};

	// One subscription per runner, and only for this session's own children: the
	// lifecycle bus is shared with spawned sessions (they load this extension too),
	// so an unfiltered handler counts the same failure several times.
	const pending = new Set<string>();
	const lastHandled = new Map<string, number>();
	const DEDUPE_MS = 5_000;
	let subscribed = false;

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		rosterCwd = ctx.cwd;
		roster(true);
		if (rosterProblems.length > 0) {
			ctx.ui?.notify(`Roster: ${rosterProblems.slice(0, 3).join(" · ")}`, "warning");
		}
		if (subscribed) return;
		subscribed = true;
		// Aliases of sessions that died; a live session refreshes its own mtimes.
		pruneAliases();

		bus?.on?.(lifecycleChannel, (payload: unknown) => {
			if (!autoRetry) return;
			const event = asRecord(payload);
			const id = event?.id;
			if (event?.status !== "failed" || typeof id !== "string") return;
			if (pending.has(id)) return;
			const now = Date.now();
			if (now - (lastHandled.get(id) ?? 0) < DEDUPE_MS) return;
			lastHandled.set(id, now);

			const from = selfRef(ctx)?.id ?? mainAgentId;
			// The failed agent's own runner must not supervise itself.
			if (id === from) return;

			const attempt = (retries.get(id) ?? 0) + 1;
			retries.set(id, attempt);
			if (attempt > MAX_RETRIES) {
				ctx.ui?.notify(`${id} failed ${MAX_RETRIES + 1}x — not retrying`, "error");
				void pi.sendMessage(
					{
						customType: "dev.omp.swarm.retry-exhausted",
						content: `Subagent \`${id}\` failed ${MAX_RETRIES + 1} times; automatic continuation gave up. Read history://${id}, then either re-dispatch it with a corrected assignment or do the work yourself.`,
						display: true,
						details: { id, attempts: attempt },
						attribution: "user",
					},
					{ deliverAs: ctx.isIdle() ? "nextTurn" : "aside", triggerTurn: false },
				);
				return;
			}

			pending.add(id);
			const delay = Math.min(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), RETRY_MAX_DELAY_MS);
			ctx.setTimeout(async () => {
				pending.delete(id);
				const outcome = await deliver(
					from,
					id,
					[
						`Your previous run ended in an error before you yielded (automatic continuation ${attempt}/${MAX_RETRIES}).`,
						"Re-establish current state before acting: your earlier reads may be stale and your last edit may be half-applied.",
						"Then finish the original assignment and call yield. If the same error repeats, yield with the error and what you tried instead of looping.",
					].join(" "),
				);
				if (outcome === "delivered") {
					ctx.ui?.notify(`${id} failed — continuation sent (${attempt}/${MAX_RETRIES})`, "warning");
					return;
				}
				ctx.ui?.notify(`${id} failed and could not be continued (${outcome})`, "error");
				void pi.sendMessage(
					{
						customType: "dev.omp.swarm.retry-unreachable",
						content: `Subagent \`${id}\` failed and automatic continuation could not reach it (${outcome}). Re-dispatch that work.`,
						display: true,
						details: { id, outcome, attempt },
						attribution: "user",
					},
					{ deliverAs: ctx.isIdle() ? "nextTurn" : "aside", triggerTurn: false },
				);
			}, delay);
		});
	});

	// ── swarm tool ───────────────────────────────────────────────────────────────
	const z = pi.zod;

	const rosterTable = (): string[] => {
		const active = roster();
		if (!active) return [`Roster unusable: ${rosterProblems.join("; ")}`];
		const state = health();
		const now = Date.now();
		const lines = [
			`Difficulty ladder: ${active.difficulty.join(" < ")}`,
			`Defaults: role ${active.defaults.role}, difficulty ${active.defaults.difficulty}`,
			`Effort hints: ${Object.entries(active.effortHints)
				.map(([hint, level]) => `${hint}→${level}`)
				.join(", ")}`,
			"",
			"Roles (candidate ladder, cheapest first):",
		];
		for (const [role, candidates] of Object.entries(active.roles)) {
			lines.push(`  ${role}`);
			for (const candidate of candidates) {
				const window = active.models[candidate.model];
				const clamp = window ? ` [${window.min}..${window.max}]` : " [no window configured]";
				const down = isOffline(active, state, candidate.model, now) ? " OFFLINE" : "";
				const chain =
					candidate.fallback.length > 0
						? ` → ${candidate.fallback.join(" → ")}`
						: ` → ${chainFor(active, candidate.model).slice(1).join(" → ") || "(no chain)"}`;
				lines.push(`      ≤${candidate.upTo}: ${candidate.model}:${candidate.effort}${clamp}${down}${chain}`);
			}
		}
		lines.push("", "Agent types:");
		for (const [agent, role] of Object.entries(active.agents)) lines.push(`  ${agent} → ${role}`);
		const offline = Object.entries(state).filter(([model]) => isOffline(active, state, model, now));
		lines.push(
			"",
			`Failover: ${active.failover.enabled ? `on, probing every ${active.failover.probeIntervalSec}s while demoted` : "off"}`,
			offline.length === 0
				? "  all configured models live"
				: `  offline: ${offline.map(([model, entry]) => `${model} (${entry.reason ?? "?"}, ${Math.round((now - entry.since) / 1000)}s)`).join(", ")}`,
			"",
			`Hierarchy: mode ${modeOverride ?? active.hierarchy.mode}${modeOverride ? " (session override)" : ""}, Main may run ${active.hierarchy.directSpawnLimit} worker(s) per call itself; always allowed: ${active.hierarchy.mainMaySpawn.join(", ") || "(nothing)"}`,
		);
		if (rosterProblems.length > 0) lines.push("", `Problems: ${rosterProblems.join("; ")}`);
		return lines;
	};

	/**
	 * Merge changes into the active workspace override, after the merged result
	 * parses clean — a bad edit must not be able to silently disarm the policy.
	 */
	const persistChanges = (changes: Record<string, unknown>, ctx: ExtensionContext): { ok: boolean; text: string } => {
		rosterCwd = ctx.cwd;
		const overridePath = rosterOverridePath(ctx.cwd);
		let current: Record<string, unknown> = {};
		if (existsSync(overridePath)) {
			try {
				current = asRecord(JSON.parse(readFileSync(overridePath, "utf8"))) ?? {};
			} catch {
				current = {};
			}
		}
		const next = mergeRoster(current, changes);
		let baseRaw: Record<string, unknown> | undefined;
		try {
			baseRaw = asRecord(JSON.parse(stripJsonc(readFileSync(ROSTER_PATH, "utf8"))));
		} catch (err) {
			return { ok: false, text: `Cannot read ${ROSTER_PATH}: ${err instanceof Error ? err.message : String(err)}` };
		}
		// Lab overrides layer over machine-wide preferences as well as the base.
		if (overridePath !== rosterOverridePath("/")) {
			try {
				const global = asRecord(JSON.parse(readFileSync(rosterOverridePath("/"), "utf8")));
				if (global) baseRaw = mergeRoster(baseRaw ?? {}, global);
			} catch (err) {
				if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
					return { ok: false, text: "Cannot read machine-wide roster overrides" };
				}
			}
		}
		const problems: string[] = [];
		parseRoster(mergeRoster(baseRaw ?? {}, next), problems);
		if (problems.length > 0) {
			return { ok: false, text: `Rejected — the result would be invalid:\n  - ${problems.join("\n  - ")}` };
		}
		writeFileSync(overridePath, `${JSON.stringify(next, null, 2)}\n`);
		roster(true);
		ctx.ui?.notify(`Roster updated (${Object.keys(changes).join(", ")})`, "info");
		return {
			ok: true,
			text: [`Roster updated — overrides written to ${overridePath} and effective now.`, "", ...rosterTable()].join("\n"),
		};
	};

	const parameters = z.object({
			op: z
				.enum(["spawn", "status", "say", "wait", "disband", "list", "roster", "configure", "hierarchy"])
				.describe("Swarm operation"),
			mode: z.enum(["off", "advise", "strict"]).optional().describe("hierarchy: delegation policy"),
			scope: z.enum(["session", "config"]).optional().describe("hierarchy: session (default) or persisted config"),
			group: z.string().optional().describe("Group name (required for spawn/status/say/wait/disband)"),
			context: z.string().optional().describe("spawn: shared background prepended to every member's assignment"),
			members: z
				.array(
					z.object({
						name: z.string().optional().describe("Stable worker id; generated when omitted"),
						agent: z.string().optional().describe("Agent type, e.g. implementer, researcher, refactorer"),
						task: z.string().describe("Complete, self-contained assignment"),
						solutionSpace: z.string().trim().min(1).describe("What is already decided and what remains open; required by the native task contract"),
						tools: z.array(z.string()).optional().describe("Native eval-defined tools to forward to the worker"),
						outputSchema: z.union([z.record(z.string(), z.unknown()), z.boolean(), z.string(), z.null()]).optional().describe("Native structured output schema"),
						schemaMode: z.enum(["permissive", "strict"]).optional().describe("Native output-schema enforcement"),
						isolated: z.boolean().optional().describe("Request native isolation; the host enforces availability"),
						difficulty: z
							.string()
							.optional()
							.describe("Task difficulty: trivial | easy | moderate | hard | extreme (selects the model)"),
						role: z.string().optional().describe("Override the agent's roster role (e.g. implement, review, mech)"),
						model: z.string().optional().describe("Pin an exact model, e.g. router-cheap/gpt-6-astra (still effort-clamped)"),
						effort: z.string().optional().describe("Pin an exact effort: minimal|low|medium|high|xhigh|max (clamped)"),
					}),
				)
				.optional()
				.describe("spawn: one entry per worker"),
			message: z.string().optional().describe("say: body broadcast to the group"),
			timeoutMs: z.number().optional().describe("wait: max wait in ms (default 120000, max 900000)"),
			changes: z
				.object({
					models: z
						.record(z.string(), z.object({ min: z.string(), max: z.string() }))
						.optional()
						.describe("Per-model effort window"),
					roles: z
						.record(
							z.string(),
							z.array(
								z.object({
									upTo: z.string(),
									model: z.string(),
									effort: z.string(),
									fallback: z.array(z.string()).optional(),
								}),
							),
						)
						.optional()
						.describe("Replace a role's candidate ladder (cheapest first)"),
					agents: z.record(z.string(), z.string()).optional().describe("Agent type → role"),
					defaults: z.object({ role: z.string().optional(), difficulty: z.string().optional() }).optional(),
					effortHints: z.record(z.string(), z.string()).optional().describe("Native lo/med/hi → difficulty"),
					hierarchy: z
						.object({
							mode: z.enum(["off", "advise", "strict"]).optional(),
							directSpawnLimit: z.number().optional(),
							mainMaySpawn: z.array(z.string()).optional(),
						})
						.optional(),
					failover: z
						.object({
							enabled: z.boolean().optional(),
							probeIntervalSec: z.number().optional(),
							probeTimeoutSec: z.number().optional(),
							graceSec: z.number().optional(),
							offlineTtlSec: z.number().optional(),
							probeMaxTokens: z.number().optional(),
							chains: z
								.record(z.string(), z.array(z.string()))
								.optional()
								.describe("model or provider/* → ordered fallback models"),
						})
						.optional()
						.describe("Failover loops and liveness probing"),
				})
				.optional()
				.describe("configure: sections to merge into the roster"),
	});
	pi.registerTool({
		name: "swarm",
		label: "Swarm",
		description: [
			"Form and run a named team of worker subagents, choosing a model per worker from the spawn roster by task difficulty.",
			"",
			'`spawn` — create group `group` and start one worker per `members[]` entry. Each member states a `difficulty`; the roster maps (role, difficulty) → model + effort, clamped to that model\'s configured window, skipping models currently offline. Members are real `task` subagents (Agent Hub rows, `agent://`, `history://`). You become their coordinator.',
			"`roster` — the effective policy: roles, candidate ladders, per-model effort windows, failover chains, live/offline state, agent→role mapping.",
			"`configure` — change the policy at runtime (persisted to `roster.local.json`, effective on the next spawn). Use it when told to run a role on a given model or effort, or to change a fallback chain.",
			"`status` — roster of one group (or all groups) with each worker's live state.",
			"`say` — broadcast a message to that group only, unlike `hub` `send to:\"all\"`.",
			"`wait` — block until every member of the group has settled, or `timeoutMs` elapses.",
			"`disband` — forget the group; workers themselves are untouched (kill via Agent Hub or `hub` cancel).",
			'`hierarchy` — change how strictly the top-level session is kept out of worker work: `off` (run anything yourself), `advise` (default; wide fan-outs earn a reminder), `strict` (wide fan-outs must go through orchestrators). Defaults to this session only; pass `scope:"config"` to persist. Use `off` when the user says to do the work directly.',
			"",
			"State difficulty honestly: it selects the model. `trivial`/`easy` work goes to the cheap fast tier, `extreme` to the strongest model. Effort is never auto-classified and never exceeds the configured per-model ceiling.",
			"Failed workers are continued automatically (bounded attempts) whether or not they belong to a group.",
		].join("\n"),
		parameters,
		async execute(toolCallId, rawParams, signal, onUpdate, ctx: ExtensionContext) {
			const params = parameters.parse(rawParams);
			const reg = registry();
			if (!reg) return { content: [{ type: "text", text: "Agent registry unavailable in this session." }], isError: true };
			const me = selfRef(ctx);
			const myId = me?.id ?? mainAgentId;

			if (params.op === "roster") {
				return { content: [{ type: "text", text: rosterTable().join("\n") }], details: { roster: roster() } };
			}

			if (params.op === "hierarchy") {
				const mode = params.mode;
				if (!mode) return { content: [{ type: "text", text: "`mode` is required: off | advise | strict." }], isError: true };
				if ((params.scope ?? "session") === "session") {
					modeOverride = mode;
					nudged = false;
					ctx.ui?.notify(`Hierarchy mode ${mode} for this session`, "info");
					return {
						content: [
							{
								type: "text",
								text: [
									`Hierarchy mode is now \`${mode}\` for this session only (the configured mode returns next session).`,
									mode === "off"
										? "You may run workers directly at any width."
										: mode === "advise"
											? `Wide fan-outs are allowed with a reminder; up to ${roster()?.hierarchy.directSpawnLimit ?? 3} workers per call pass silently.`
											: `Fan-outs beyond ${roster()?.hierarchy.directSpawnLimit ?? 3} workers per call must go through orchestrators.`,
								].join(" "),
							},
						],
						details: { mode, scope: "session" },
					};
				}
				const persisted = persistChanges({ hierarchy: { mode } }, ctx);
				return persisted.ok
					? { content: [{ type: "text", text: persisted.text }], details: { mode, scope: "config" } }
					: { content: [{ type: "text", text: persisted.text }], isError: true };
			}

			if (params.op === "configure") {
				const changes = params.changes;
				if (!changes || Object.keys(changes).length === 0) {
					return { content: [{ type: "text", text: "`changes` is required for op=configure." }], isError: true };
				}
				const persisted = persistChanges(changes, ctx);
				return persisted.ok
					? { content: [{ type: "text", text: persisted.text }], details: { written: rosterOverridePath(ctx.cwd), changes } }
					: { content: [{ type: "text", text: persisted.text }], isError: true };
			}

			if (params.op === "list") {
				if (groups.size === 0) return { content: [{ type: "text", text: "No swarm groups in this session." }] };
				const lines = [...groups.values()].map(
					(group) => `- ${group.name}: ${group.members.length} member(s) — ${group.members.join(", ")}`,
				);
				return { content: [{ type: "text", text: lines.join("\n") }], details: { groups: [...groups.values()] } };
			}

			const name = params.group?.trim();
			if (!name) return { content: [{ type: "text", text: "`group` is required." }], isError: true };

			if (params.op === "spawn") {
				const members = params.members ?? [];
				const context = params.context?.trim();
				if (members.length === 0) return { content: [{ type: "text", text: "`members` must not be empty." }], isError: true };
				if (!context) return { content: [{ type: "text", text: "`context` is required for op=spawn." }], isError: true };
				if (groups.has(name)) {
					return {
						content: [{ type: "text", text: `Group "${name}" already exists. Use status/say/wait, or disband it first.` }],
						isError: true,
					};
				}
				const task = me?.session?.getToolByName?.("task");
				if (!task) {
					return {
						content: [
							{ type: "text", text: "The task tool is unavailable in this session (depth limit or restricted tools)." },
						],
						isError: true,
					};
				}

				// Same rule as plain `task`: a small team is Main's own business, a wide
				// fan-out belongs to orchestrators.
				if (myId === mainAgentId) {
					const gate = hierarchyGate(
						members.map((member) => member.agent ?? "task"),
						"swarm",
					);
					if (gate.block) return { content: [{ type: "text", text: gate.block }], isError: true };
				}

				const tasks: TaskItem[] = [];
				const decisions: string[] = [];
				const failures: string[] = [];
				for (const member of members) {
					const agent = member.agent ?? "task";
					const pinned = await pin(
						agent,
						{
							...(member.role ? { role: member.role } : {}),
							...(member.difficulty ? { difficulty: member.difficulty } : {}),
							...(member.model ? { model: member.model } : {}),
							...(member.effort ? { effort: member.effort } : {}),
						},
						ctx,
					);
					if ("error" in pinned) {
						failures.push(`${member.name ?? agent}: ${pinned.error}`);
						continue;
					}
					const { role, difficulty, model, effort, ...assignment } = member;
					tasks.push({ ...assignment, agent: pinned.name });
					decisions.push(describeDecision(member.name ?? agent, agent, pinned.decision));
				}
				if (tasks.length === 0) {
					return {
						content: [
							{ type: "text", text: `No member could be resolved against the roster:\n  - ${failures.join("\n  - ")}` },
						],
						isError: true,
					};
				}

				const spawned = await task.execute(
					`${toolCallId}-swarm`,
					{ context: `[swarm group: ${name}]\n${context}`, tasks },
					signal,
					onUpdate,
					ctx,
				);
				const ids: { id: string; agent: string }[] = [];
				const details = asRecord(spawned.details);
				const progress = Array.isArray(details?.progress) ? details.progress : [];
				for (const entry of progress) {
					const record = asRecord(entry);
					const id = record?.id ?? record?.agentId;
					if (typeof id !== "string") continue;
					if (ids.some((seen) => seen.id === id)) continue;
					ids.push({ id, agent: typeof record?.agent === "string" ? record.agent : "?" });
				}
				if (ids.length === 0) {
					const text = Array.isArray(spawned.content) ? JSON.stringify(spawned.content).slice(0, 400) : "no progress rows";
					return { content: [{ type: "text", text: `Spawn produced no workers: ${text}` }], isError: true };
				}
				groups.set(name, { name, context, members: ids.map((entry) => entry.id), createdAt: Date.now() });
				const lines = [
					`Group "${name}" formed — you are the coordinator, ${ids.length} worker(s) running:`,
					...ids.map((entry) => `  - ${entry.id}`),
					"",
					"Roster decisions:",
					...decisions,
					...(failures.length > 0 ? ["", `Unresolved (not spawned): ${failures.join("; ")}`] : []),
					"",
					"Results auto-deliver as each worker yields. `swarm` status/say/wait address the group; `hub` send addresses one worker.",
				];
				return { content: [{ type: "text", text: lines.join("\n") }], details: { group: name, members: ids, decisions } };
			}

			const group = groups.get(name);
			if (!group) return { content: [{ type: "text", text: `Unknown group "${name}".` }], isError: true };

			if (params.op === "disband") {
				groups.delete(name);
				return { content: [{ type: "text", text: `Group "${name}" disbanded (workers untouched).` }] };
			}

			if (params.op === "say") {
				const body = params.message?.trim();
				if (!body) return { content: [{ type: "text", text: "`message` is required for op=say." }], isError: true };
				const receipts: string[] = [];
				for (const member of group.members) {
					if (member === myId) continue;
					receipts.push(`  - ${member}: ${await deliver(myId, member, `[swarm ${name}] ${body}`)}`);
				}
				return {
					content: [{ type: "text", text: [`Broadcast to group "${name}":`, ...receipts].join("\n") }],
					details: { group: name, receipts },
				};
			}

			const describe = (id: string): string => {
				const ref = reg.get(id);
				if (!ref) return `  - ${id}: unknown`;
				const model = ref.model ? `${ref.model.provider}/${ref.model.id}` : "?";
				return `  - ${id} [${ref.agentType ?? "?"}] ${ref.status} on ${model}`;
			};

			if (params.op === "status") {
				const rows = group.members.map(describe);
				const running = group.members.filter((member) => reg.get(member)?.status === "running").length;
				return {
					content: [
						{
							type: "text",
							text: [`Group "${name}": ${running} running, ${group.members.length - running} settled`, ...rows].join("\n"),
						},
					],
					details: { group: name, running, total: group.members.length },
				};
			}

			// op === "wait"
			const budget = Math.min(Math.max(params.timeoutMs ?? WAIT_DEFAULT_MS, WAIT_POLL_MS), WAIT_MAX_MS);
			const deadline = Date.now() + budget;
			for (;;) {
				const unsettled = group.members.filter((member) => {
					const status = reg.get(member)?.status;
					return status !== undefined && !SETTLED[status];
				});
				if (unsettled.length === 0) {
					return {
						content: [{ type: "text", text: [`Group "${name}" settled:`, ...group.members.map(describe)].join("\n") }],
						details: { group: name, settled: true },
					};
				}
				if (signal?.aborted) return { content: [{ type: "text", text: `Wait on "${name}" aborted.` }] };
				if (Date.now() >= deadline) {
					return {
						content: [
							{
								type: "text",
								text: [
									`Group "${name}" still working after ${Math.round(budget / 1000)}s:`,
									...group.members.map(describe),
								].join("\n"),
							},
						],
						details: { group: name, settled: false, pending: unsettled },
					};
				}
				if (typeof onUpdate === "function") {
					onUpdate({
						content: [
							{ type: "text", text: `waiting on ${unsettled.length}/${group.members.length}: ${unsettled.join(", ")}` },
						],
					});
				}
				const tick = Promise.withResolvers<void>();
				setTimeout(tick.resolve, WAIT_POLL_MS);
				await tick.promise;
			}
		},
	});

	pi.registerCommand("roster", {
		description: "Spawn roster: show policy | check | reset | reload | mode off|advise|strict",
		handler: async (args, ctx) => {
			rosterCwd = ctx.cwd;
			const action = args.trim().toLowerCase();
			if (action === "reset") {
				const overridePath = rosterOverridePath(ctx.cwd);
				if (existsSync(overridePath)) rmSync(overridePath);
				roster(true);
				ctx.ui.notify("Active workspace roster overrides cleared", "info");
				return;
			}
			if (action === "reload") {
				roster(true);
				const pruned = pruneAliases();
				ctx.ui.notify(`Roster reloaded${pruned > 0 ? `, ${pruned} stale alias(es) pruned` : ""}`, "info");
				return;
			}
			const modes: Record<string, HierarchyMode> = { off: "off", advise: "advise", strict: "strict" };
			const asked = modes[action.replace(/^mode\s+/, "")];
			if (action.startsWith("mode") && asked) {
				modeOverride = asked;
				nudged = false;
				ctx.ui.notify(`Hierarchy mode ${asked} for this session (configured mode returns next session)`, "info");
				return;
			}
			if (action === "check") {
				roster(true);
				ctx.ui.notify(
					rosterProblems.length === 0 ? "Roster is valid" : `Roster problems: ${rosterProblems.join(" · ")}`,
					rosterProblems.length === 0 ? "info" : "warning",
				);
				return;
			}
			ctx.ui.notify(rosterTable().join("\n"), "info");
		},
	});

	pi.registerCommand("swarm", {
		description: "Swarm groups: status | autoretry on|off",
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase();
			if (action === "autoretry on" || action === "autoretry off") {
				autoRetry = action.endsWith("on");
				ctx.ui.notify(`Swarm auto-continuation ${autoRetry ? "enabled" : "disabled"}`, "info");
				return;
			}
			const reg = registry();
			if (groups.size === 0) {
				ctx.ui.notify(`No swarm groups; auto-continuation ${autoRetry ? "on" : "off"}`, "info");
				return;
			}
			const lines = [...groups.values()].map((group) => {
				const running = group.members.filter((member) => reg?.get(member)?.status === "running").length;
				return `${group.name}: ${running}/${group.members.length} running`;
			});
			ctx.ui.notify(`${lines.join(" · ")} · auto-continuation ${autoRetry ? "on" : "off"}`, "info");
		},
	});
}
