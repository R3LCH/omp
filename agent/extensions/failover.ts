import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { asRecord, chainFor, type HealthEntry, isOffline, loadRoster, readHealth, type Roster, writeHealth } from "./lib/roster.ts";

/**
 * Model failover — per-model fallback loops with occasional liveness probing.
 *
 * The harness already falls back mid-turn (`retry.fallbackChains`) when a
 * request fails, and restores the primary when its suppression window expires.
 * What it has no concept of is a *standing* health view: a model that just died
 * is rediscovered by every new spawn and by every other omp process, each
 * paying a failed turn, and nothing ever asks "is the better model back yet?"
 * outside of a retry.
 *
 * This extension supplies that view:
 *
 *   demote   a model is marked offline from three sources — a retry/fallback
 *            event naming it, a subagent run that failed on it (confirmed by a
 *            probe), or a probe that failed outright.
 *   route    `swarm.ts` reads the shared health file at resolution time, so new
 *            spawns skip the dead model and take the next live entry of its
 *            chain, with effort re-clamped for whatever model that is.
 *   promote  while anything is demoted, a prober walks each chain from the top
 *            downwards and stops at the model currently in use: the first entry
 *            that answers is promoted back, and nothing below the active choice
 *            is ever probed.
 *
 * State lives in `~/.omp/run/model-health.json`, so every omp on the machine
 * shares one view and it survives a restart (entries expire after
 * `failover.offlineTtlSec`, so nothing is blacklisted forever).
 *
 * The probe is a real 16-token generation against the provider, built from the
 * harness's own credentials (`modelRegistry.getApiKeyAndHeaders(model)`), not a
 * models-list call: only a generation proves the model will actually serve, and
 * it is the only check that catches a rate-limit wall.
 */

const PROBE_PROMPT = "ping";
/** Body text that means "this model is gone", not "my request was malformed". */
const MISSING_MODEL = /not found|does not exist|unknown model|unsupported model|no such model|invalid model|model_not_found/i;
/** Retry-event text that indicts the model rather than the prompt. */
const PROVIDER_FAULT =
	/overload|rate.?limit|too many requests|quota|usage limit|429|50[0234]|unavailable|internal (server )?error|timeout|timed out|connection|socket|fetch failed|terminated|econnreset|stream/i;

interface ModelMeta {
	id: string;
	provider: string;
	api?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
	thinking?: { efforts?: string[]; requiresEffort?: boolean };
}

interface ProbeOutcome {
	live: boolean;
	detail: string;
	ms: number;
	/** No trustworthy signal was available; leave the recorded state alone. */
	inconclusive?: boolean;
}

function metaOf(ctx: ExtensionContext, selector: string): ModelMeta | undefined {
	let raw: unknown;
	try {
		raw = ctx.models?.resolve?.(selector);
	} catch {
		return undefined;
	}
	const record = asRecord(raw);
	const id = record?.id;
	const provider = record?.provider;
	if (typeof id !== "string" || typeof provider !== "string") return undefined;
	const thinking = asRecord(record.thinking);
	const efforts = Array.isArray(thinking?.efforts) ? thinking.efforts.filter((e): e is string => typeof e === "string") : [];
	const headers: Record<string, string> = {};
	for (const [key, value] of Object.entries(asRecord(record.headers) ?? {})) {
		if (typeof value === "string") headers[key] = value;
	}
	return {
		id,
		provider,
		...(typeof record.api === "string" ? { api: record.api } : {}),
		...(typeof record.baseUrl === "string" ? { baseUrl: record.baseUrl } : {}),
		headers,
		thinking: { efforts, requiresEffort: thinking?.requiresEffort === true },
	};
}

export default function (pi: ExtensionAPI) {
	pi.setLabel("Failover");

	let rosterProblems: string[] = [];
	let rosterCwd = process.cwd();
	const roster = (force = false): Roster | undefined => {
		const loaded = loadRoster(force, rosterCwd);
		rosterProblems = loaded.problems;
		return loaded.roster;
	};

	pi.on("session_switch", (_event, ctx) => { rosterCwd = ctx.cwd; });

	/** Probes in flight, so an event storm cannot fan out into duplicate requests. */
	const probing = new Set<string>();
	let walking = false;

	const mark = (model: string, state: "live" | "offline", reason: string, ctx: ExtensionContext): void => {
		const current = readHealth()[model];
		if (current?.state === state) {
			// Same verdict: refresh the timestamp so the TTL tracks the last evidence.
			writeHealth(model, { ...current, lastProbe: Date.now(), reason, pid: process.pid });
			return;
		}
		const entry: HealthEntry = { state, since: Date.now(), reason, lastProbe: Date.now(), pid: process.pid };
		writeHealth(model, entry);
		if (state === "offline") {
			const active = roster();
			const next = active ? chainFor(active, model).slice(1) : [];
			ctx.ui?.notify(
				`${model} offline (${reason})${next.length > 0 ? ` — new spawns fall back to ${next.join(" → ")}` : " — no fallback configured"}`,
				"warning",
			);
		} else {
			ctx.ui?.notify(`${model} is live again — new spawns go back to it`, "info");
		}
	};

	/**
	 * Plan-quota verdict, for credentials whose provider reports usage (the
	 * Anthropic subscription, Codex plans, …).
	 *
	 * This is the *only* honest check for an OAuth credential: the harness shapes
	 * those requests itself (`pi-ai` provider logic, no raw passthrough), so a
	 * hand-built HTTP request with the same token comes back `429 rate_limit_error`
	 * even while the account is fine — measured against a live opus-5 credential
	 * that served a real subagent turn seconds later. Quota is also the failure
	 * that actually takes a plan model away.
	 */
	const usageVerdict = async (model: string, ctx: ExtensionContext): Promise<ProbeOutcome | undefined> => {
		const provider = model.slice(0, model.indexOf("/"));
		if (!provider) return undefined;
		const storage = asRecord(asRecord(ctx.modelRegistry)?.authStorage);
		const fetchReports = storage?.fetchUsageReports;
		if (typeof fetchReports !== "function") return undefined;
		const started = Date.now();
		let reports: unknown;
		try {
			reports = await fetchReports.call(storage, [provider]);
		} catch {
			return undefined;
		}
		if (!Array.isArray(reports)) return undefined;
		const report = reports.map(asRecord).find((entry) => entry?.provider === provider);
		const limits = Array.isArray(report?.limits) ? report.limits.map(asRecord) : [];
		if (limits.length === 0) return undefined;
		const ms = Date.now() - started;
		for (const limit of limits) {
			const status = typeof limit?.status === "string" ? limit.status : "";
			const amount = asRecord(limit?.amount);
			const remaining = typeof amount?.remaining === "number" ? amount.remaining : undefined;
			const spent = /exhaust|deplet|blocked|locked|over.?limit|limit.?reached/i.test(status) || remaining === 0;
			if (!spent) continue;
			const label = typeof limit?.label === "string" ? limit.label : "quota";
			const resetsAt = asRecord(limit?.window)?.resetsAt;
			const resets =
				typeof resetsAt === "number" ? `, resets in ${Math.max(1, Math.round((resetsAt - Date.now()) / 60_000))}m` : "";
			return { live: false, detail: `plan quota: ${label} ${status || "spent"}${resets}`, ms };
		}
		const worst = limits
			.map((limit) => asRecord(limit?.amount)?.usedFraction)
			.filter((value): value is number => typeof value === "number")
			.reduce((high, value) => Math.max(high, value), 0);
		return { live: true, detail: `plan quota ok (${Math.round(worst * 100)}% of the tightest window used)`, ms };
	};

	/**
	 * Liveness for one model: plan quota when the provider reports it, otherwise a
	 * real 16-token generation with the harness's credentials. An OAuth credential
	 * with no usage report is left inconclusive rather than probed over raw HTTP,
	 * which lies.
	 */
	const probe = async (model: string, ctx: ExtensionContext): Promise<ProbeOutcome> => {
		const active = roster();
		const timeoutMs = (active?.failover.probeTimeoutSec ?? 25) * 1000;
		const maxTokens = active?.failover.probeMaxTokens ?? 16;
		const meta = metaOf(ctx, model);
		if (!meta) return { live: false, detail: "not in the model catalog", ms: 0 };

		const fromUsage = await usageVerdict(model, ctx);
		if (fromUsage) return fromUsage;

		const registry = ctx.modelRegistry as
			| {
					getProviderBaseUrl?: (provider: string) => string | undefined;
					getApiKeyAndHeaders?: (model: unknown) => Promise<unknown> | unknown;
					isUsingOAuth?: (model: unknown) => boolean;
			  }
			| undefined;
		let resolved: unknown;
		try {
			resolved = await registry?.getApiKeyAndHeaders?.(ctx.models?.resolve?.(model));
		} catch (err) {
			return { live: false, detail: `credentials: ${err instanceof Error ? err.message : String(err)}`, ms: 0 };
		}
		const auth = asRecord(resolved);
		const apiKey = typeof auth?.apiKey === "string" ? auth.apiKey : undefined;
		if (auth?.ok === false || !apiKey) {
			const detail = typeof auth?.error === "string" ? auth.error : "no credentials";
			return { live: false, detail: `auth: ${detail}`, ms: 0 };
		}
		// The harness shapes OAuth requests itself; a hand-built one is rejected
		// even when the credential is healthy, so there is nothing honest to send.
		let oauth = apiKey.startsWith("sk-ant-oat");
		try {
			if (registry?.isUsingOAuth?.(ctx.models?.resolve?.(model)) === true) oauth = true;
		} catch {
			// leave the prefix heuristic in charge
		}
		if (oauth) {
			return {
				live: true,
				detail: "OAuth credential with no usage report — not probed (raw requests are rejected by shaping)",
				ms: 0,
				inconclusive: true,
			};
		}
		const base = registry?.getProviderBaseUrl?.(meta.provider) ?? meta.baseUrl;
		if (!base) return { live: false, detail: "no base url", ms: 0 };

		const anthropic = meta.api === "anthropic-messages";
		const headers: Record<string, string> = { "content-type": "application/json", ...meta.headers };
		for (const [key, value] of Object.entries(asRecord(auth.headers) ?? {})) {
			if (typeof value === "string") headers[key] = value;
		}
		if (anthropic) {
			// Only plain API keys reach here; OAuth returned above.
			headers["anthropic-version"] ??= "2023-06-01";
			headers["x-api-key"] = apiKey;
		} else if (!headers.authorization && !headers.Authorization) {
			headers.authorization = `Bearer ${apiKey}`;
		}

		const efforts = meta.thinking?.efforts ?? [];
		const body = anthropic
			? { model: meta.id, max_tokens: maxTokens, messages: [{ role: "user", content: PROBE_PROMPT }] }
			: {
					model: meta.id,
					max_tokens: maxTokens,
					messages: [{ role: "user", content: PROBE_PROMPT }],
					stream: false,
					...(meta.thinking?.requiresEffort && efforts.length > 0 ? { reasoning_effort: efforts[0] } : {}),
				};
		const path = anthropic ? (base.endsWith("/v1") ? "/messages" : "/v1/messages") : "/chat/completions";
		const started = Date.now();
		try {
			const response = await fetch(`${base}${path}`, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			});
			const ms = Date.now() - started;
			if (response.ok) return { live: true, detail: `HTTP ${response.status} in ${ms}ms`, ms };
			const text = (await response.text()).slice(0, 300);
			// 400 usually means the probe body was wrong for this provider, not that
			// the model is down — unless the body says the model is unknown.
			if (response.status === 400 && !MISSING_MODEL.test(text)) {
				return { live: true, detail: `HTTP 400 but model exists (${text.slice(0, 80)})`, ms };
			}
			return { live: false, detail: `HTTP ${response.status}: ${text.slice(0, 120)}`, ms };
		} catch (err) {
			const ms = Date.now() - started;
			return { live: false, detail: err instanceof Error ? err.message.slice(0, 120) : String(err), ms };
		}
	};

	const probeAndMark = async (model: string, ctx: ExtensionContext): Promise<ProbeOutcome | undefined> => {
		if (probing.has(model)) return undefined;
		probing.add(model);
		try {
			const outcome = await probe(model, ctx);
			// An inconclusive probe proves nothing; recorded state stands.
			if (!outcome.inconclusive) mark(model, outcome.live ? "live" : "offline", outcome.detail, ctx);
			return outcome;
		} finally {
			probing.delete(model);
		}
	};

	/**
	 * The promotion walk. For every configured chain whose head is not the model
	 * currently in use, probe from the top down and stop at the active model:
	 * anything below it is already known-worse, and its own state is unchanged.
	 */
	const walkChains = async (ctx: ExtensionContext): Promise<string[]> => {
		const active = roster();
		if (!active?.failover.enabled || walking) return [];
		walking = true;
		const promoted: string[] = [];
		try {
			const now = Date.now();
			const seen = new Set<string>();
			for (const key of Object.keys(active.failover.chains)) {
				// A wildcard key has no concrete head to promote; its members are
				// covered by their own chains.
				if (key.endsWith("/*")) continue;
				const chain = chainFor(active, key);
				let health = readHealth();
				const activeAt = chain.findIndex((entry) => !isOffline(active, health, entry, now));
				// Head already in use, or the whole chain is down: nothing above to try.
				if (activeAt === 0) continue;
				const upper = activeAt < 0 ? chain : chain.slice(0, activeAt);
				for (const entry of upper) {
					if (seen.has(entry)) continue;
					seen.add(entry);
					const state = health[entry];
					// Respect the grace window: a model that just failed is not asked again.
					if (state && now - state.since < active.failover.graceSec * 1000) continue;
					const outcome = await probeAndMark(entry, ctx);
					if (!outcome || outcome.inconclusive) continue;
					health = readHealth();
					if (outcome.live) {
						promoted.push(entry);
						break;
					}
				}
			}
		} finally {
			walking = false;
		}
		return promoted;
	};

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		rosterCwd = ctx.cwd;
		const active = roster(true);
		if (rosterProblems.length > 0) ctx.ui?.notify(`Failover: ${rosterProblems.slice(0, 2).join(" · ")}`, "warning");
		if (!active) return;

		// Hand the same chains to the harness's own retry path, so a turn that is
		// already in flight can switch models mid-request instead of failing. The
		// roster is the single source; this override replaces whatever was in
		// config.yml and is never persisted.
		if (active.failover.enabled) {
			// `ExtensionContext` exposes no session handle; the process-global
			// registry is the only route to the live settings object.
			const ctor = exports.AgentRegistry as { global?: () => { get: (id: string) => unknown } } | undefined;
			const ref = asRecord(ctor?.global?.()?.get("Main"));
			const settingsRecord = asRecord(asRecord(ref?.session)?.settings);
			const override = settingsRecord?.override;
			const native: Record<string, string[]> = {};
			for (const [key, entries] of Object.entries(active.failover.chains)) native[key] = [...entries];
			try {
				if (typeof override === "function") override.call(settingsRecord, "retry.fallbackChains", native);
			} catch {
				// a session without runtime overrides keeps its configured chains
			}
		}

		// Probing costs a request, so the timer only does work while something is
		// demoted; an all-live roster just re-reads a small JSON file.
		ctx.setInterval(
			() => {
				const current = roster();
				if (!current?.failover.enabled) return;
				const health = readHealth();
				const now = Date.now();
				const demoted = Object.keys(health).filter((model) => isOffline(current, health, model, now));
				if (demoted.length === 0) return;
				void walkChains(ctx);
			},
			Math.max(active.failover.probeIntervalSec, 15) * 1000,
		);
	});

	// A retry that switched models is direct evidence the old one is unusable.
	const busEvents = (pi as unknown as { events?: { on?: (channel: string, cb: (payload: unknown) => void) => void } }).events;
	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		for (const channel of ["retry_fallback_applied", "retry_fallback_succeeded"]) {
			busEvents?.on?.(channel, (payload: unknown) => {
				const event = asRecord(payload);
				const from = event?.from;
				const to = event?.to;
				const model = event?.model;
				if (channel === "retry_fallback_applied" && typeof from === "string") {
					mark(from, "offline", "harness fell back off it", ctx);
					if (typeof to === "string") mark(to, "live", "serving after fallback", ctx);
					return;
				}
				if (typeof model === "string") mark(model, "live", "served after retry", ctx);
			});
		}
	});

	pi.on("auto_retry_start", async (event, ctx: ExtensionContext) => {
		const active = roster();
		if (!active?.failover.enabled) return;
		const record = asRecord(event);
		const message = typeof record?.errorMessage === "string" ? record.errorMessage : "";
		if (!PROVIDER_FAULT.test(message)) return;
		const model = asRecord(ctx.model);
		const provider = model?.provider;
		const id = model?.id;
		if (typeof provider !== "string" || typeof id !== "string") return;
		mark(`${provider}/${id}`, "offline", `retrying: ${message.slice(0, 80)}`, ctx);
	});

	// A subagent that died may have died because its model is gone; confirm with a
	// probe before demoting, since a failed run is usually the agent's own fault.
	const exports = (pi as unknown as { pi: Record<string, unknown> }).pi;
	const lifecycleChannel =
		typeof exports.TASK_SUBAGENT_LIFECYCLE_CHANNEL === "string"
			? exports.TASK_SUBAGENT_LIFECYCLE_CHANNEL
			: "task:subagent:lifecycle";
	let lifecycleBound = false;

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		if (lifecycleBound) return;
		lifecycleBound = true;
		busEvents?.on?.(lifecycleChannel, (payload: unknown) => {
			const event = asRecord(payload);
			if (event?.status !== "failed") return;
			const active = roster();
			if (!active?.failover.enabled) return;
			const id = event.id;
			if (typeof id !== "string") return;
			const ctor = exports.AgentRegistry as { global?: () => { get: (id: string) => unknown } } | undefined;
			const ref = asRecord(ctor?.global?.()?.get(id));
			const model = asRecord(ref?.model);
			const provider = model?.provider;
			const modelId = model?.id;
			if (typeof provider !== "string" || typeof modelId !== "string") return;
			void probeAndMark(`${provider}/${modelId}`, ctx);
		});
	});

	const z = pi.zod;

	const statusLines = (): string[] => {
		const active = roster();
		if (!active) return [`Roster unusable: ${rosterProblems.join("; ")}`];
		const health = readHealth();
		const now = Date.now();
		const lines = [
			`Failover ${active.failover.enabled ? "on" : "off"} — probe every ${active.failover.probeIntervalSec}s while demoted, ${active.failover.probeTimeoutSec}s timeout, ${active.failover.graceSec}s grace, ${active.failover.offlineTtlSec}s TTL`,
			"",
			"Chains (→ = fallback order; the entry in use is marked):",
		];
		for (const key of Object.keys(active.failover.chains)) {
			if (key.endsWith("/*")) {
				lines.push(`  ${key}: ${active.failover.chains[key]?.join(" → ")} (wildcard)`);
				continue;
			}
			const chain = chainFor(active, key);
			const activeAt = chain.findIndex((entry) => !isOffline(active, health, entry, now));
			lines.push(
				`  ${chain
					.map((entry, index) => {
						const down = isOffline(active, health, entry, now);
						const detail = down ? `offline ${Math.round((now - (health[entry]?.since ?? now)) / 1000)}s` : "live";
						return `${index === activeAt ? "▶ " : "  "}${entry} [${detail}]`;
					})
					.join("\n  ")}`,
				"",
			);
		}
		const known = Object.entries(health);
		lines.push(
			known.length === 0
				? "No recorded health yet (nothing has failed or been probed)."
				: `Recorded: ${known.map(([model, entry]) => `${model}=${entry.state}${entry.reason ? ` (${entry.reason.slice(0, 60)})` : ""}`).join("; ")}`,
		);
		return lines;
	};

	pi.registerTool({
		name: "model_health",
		label: "Model health",
		description: [
			"Inspect and steer per-model failover: which model of each chain is in use, what is offline and why.",
			"",
			"`status` — chains with the active entry marked, plus recorded health.",
			"`probe` — run a liveness probe now (one model, or every demoted model) and update state.",
			"`offline` / `online` — force a model's state, e.g. after the user tells you a provider is down or recovered.",
			"",
			"Fallback is automatic: a spawn never starts on a model recorded offline, and a recovered higher model is promoted back by the prober.",
		].join("\n"),
		parameters: z.object({
			op: z.enum(["status", "probe", "offline", "online"]).describe("Operation"),
			model: z.string().optional().describe("Model selector, e.g. anthropic/claude-opus-5 (probe: omit to probe all demoted)"),
			reason: z.string().optional().describe("offline/online: why, recorded in the health file"),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			if (params.op === "status") return { content: [{ type: "text", text: statusLines().join("\n") }] };

			if (params.op === "offline" || params.op === "online") {
				const model = params.model?.trim();
				if (!model) return { content: [{ type: "text", text: "`model` is required." }], isError: true };
				mark(model, params.op === "offline" ? "offline" : "live", params.reason?.trim() || "set manually", ctx);
				return { content: [{ type: "text", text: [`${model} marked ${params.op}.`, "", ...statusLines()].join("\n") }] };
			}

			const active = roster();
			if (!active) return { content: [{ type: "text", text: `Roster unusable: ${rosterProblems.join("; ")}` }], isError: true };
			const single = params.model?.trim();
			if (single) {
				const outcome = await probe(single, ctx);
				if (!outcome.inconclusive) mark(single, outcome.live ? "live" : "offline", outcome.detail, ctx);
				return {
					content: [
						{
							type: "text",
							text: `${single}: ${outcome.inconclusive ? "inconclusive" : outcome.live ? "live" : "offline"} — ${outcome.detail} (${outcome.ms}ms)`,
						},
					],
					details: { model: single, ...outcome },
				};
			}
			const promoted = await walkChains(ctx);
			return {
				content: [
					{
						type: "text",
						text: [
							promoted.length > 0 ? `Promoted back: ${promoted.join(", ")}` : "No demoted model came back.",
							"",
							...statusLines(),
						].join("\n"),
					},
				],
				details: { promoted },
			};
		},
	});

	pi.registerCommand("failover", {
		description: "Model failover: status | probe [model] | offline <model> | online <model>",
		handler: async (args, ctx) => {
			const [action, target] = args.trim().split(/\s+/, 2);
			if (action === "offline" || action === "online") {
				if (!target) {
					ctx.ui.notify(`Usage: /failover ${action} <provider/model>`, "warning");
					return;
				}
				mark(target, action === "offline" ? "offline" : "live", "set from /failover", ctx as ExtensionContext);
				ctx.ui.notify(`${target} marked ${action}`, "info");
				return;
			}
			if (action === "probe") {
				if (target) {
					const outcome = await probe(target, ctx as ExtensionContext);
					if (!outcome.inconclusive) mark(target, outcome.live ? "live" : "offline", outcome.detail, ctx as ExtensionContext);
					ctx.ui.notify(
						`${target}: ${outcome.inconclusive ? "inconclusive" : outcome.live ? "live" : "offline"} — ${outcome.detail}`,
						outcome.live ? "info" : "warning",
					);
					return;
				}
				const promoted = await walkChains(ctx as ExtensionContext);
				ctx.ui.notify(promoted.length > 0 ? `Promoted back: ${promoted.join(", ")}` : "No demoted model came back", "info");
				return;
			}
			ctx.ui.notify(statusLines().join("\n"), "info");
		},
	});
}
