import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * File-shift notices — the "code moved under your feet" half of a swarm.
 *
 * OMP's edit tool already fails a stale hashline anchor at apply time, but that is
 * a pull-based check: nothing tells an agent that a file it read minutes ago was
 * rewritten by a sibling subagent, a peer omp process, a build step, or the user.
 * This extension tracks every workspace file the session actually read and polls
 * their (mtime, size). A drift produces one non-interrupting aside so the agent
 * re-reads instead of reasoning from a dead snapshot.
 *
 * Self-inflicted writes never notify: `edit`/`write` results refresh the baseline
 * (and drop the entry when the file is gone, covering `REM` and the source side of
 * an `MV`). Changes made by anything else — including this session's own bash —
 * do notify, because the staleness is real either way.
 *
 * Scope is the session cwd subtree; a session's own subagents each run their own
 * tracker, so B is told when A rewrites what B read.
 */

const POLL_MS = 4_000;
/** Newest-wins cap on tracked paths; keeps the poll a bounded number of stats. */
const MAX_TRACKED = 300;
/** Paths listed in one notice before the rest are summarized as a count. */
const MAX_REPORTED = 8;
/** Per-path silence window, so a watch/build loop cannot spam the transcript. */
const RENOTIFY_MS = 30_000;

const IGNORED_SEGMENT =
	/(^|[\\/])(\.git|node_modules|dist|build|out|target|\.venv|venv|__pycache__|\.next|\.turbo|coverage|\.omp[\\/](sessions|blobs))([\\/]|$)/;

/** `[path/to/file.ts#A1B2]` section headers of a hashline edit payload. */
const HASHLINE_SECTION = /^\[([^\]\r\n]+?)#[0-9A-Fa-f]{4}\]\s*$/gm;

interface Baseline {
	mtimeMs: number;
	size: number;
	notifiedAt: number;
}

interface Drift {
	path: string;
	kind: "modified" | "deleted";
}

/**
 * Peels `read`-style selectors off a path until something on disk answers.
 * `src/a.ts:50-200`, `db.sqlite:users:42` and `pkg.zip:inner/x` all resolve to the
 * real container file; URLs and internal schemes resolve to nothing.
 */
async function resolveTrackablePath(raw: unknown, cwd: string): Promise<string | undefined> {
	if (typeof raw !== "string") return undefined;
	let candidate = raw.trim();
	if (candidate === "" || candidate.includes("://")) return undefined;

	for (let depth = 0; depth < 4; depth++) {
		const abs = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
		const info = await stat(abs).catch(() => undefined);
		if (info?.isFile()) {
			const rel = relative(cwd, abs);
			// Repo-scoped: outside the workspace is someone else's business.
			if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
			if (IGNORED_SEGMENT.test(rel)) return undefined;
			return abs;
		}
		// Windows drive letters (`C:\...`) must survive the selector peel.
		const cut = candidate.lastIndexOf(":");
		if (cut <= 1) return undefined;
		candidate = candidate.slice(0, cut);
	}
	return undefined;
}

/** Every workspace path a single tool call touched. */
function pathsFromToolCall(toolName: string, input: unknown): string[] {
	if (typeof input !== "object" || input === null) return [];
	const record = input as Record<string, unknown>;

	if (toolName === "read" || toolName === "write") {
		return typeof record.path === "string" ? [record.path] : [];
	}
	if (toolName === "edit") {
		const payload = typeof record.input === "string" ? record.input : "";
		const paths: string[] = [];
		for (const match of payload.matchAll(HASHLINE_SECTION)) paths.push(match[1]);
		return paths;
	}
	return [];
}

export default function (pi: ExtensionAPI) {
	pi.setLabel("File-shift notices");

	const tracked = new Map<string, Baseline>();
	let enabled = true;
	let polling = false;

	const remember = async (abs: string, notifiedAt = 0): Promise<void> => {
		const info = await stat(abs).catch(() => undefined);
		if (!info?.isFile()) {
			// Our own delete or move: stop watching instead of reporting it back.
			tracked.delete(abs);
			return;
		}
		// Re-insert so the cap evicts least-recently-touched paths.
		tracked.delete(abs);
		tracked.set(abs, { mtimeMs: info.mtimeMs, size: info.size, notifiedAt });
		while (tracked.size > MAX_TRACKED) {
			const oldest = tracked.keys().next();
			if (oldest.done) break;
			tracked.delete(oldest.value);
		}
	};

	pi.on("tool_result", async (event, ctx: ExtensionContext) => {
		if (!enabled) return;
		const toolName = (event as { toolName?: unknown }).toolName;
		if (typeof toolName !== "string") return;
		const raws = pathsFromToolCall(toolName, (event as { input?: unknown }).input);
		if (raws.length === 0) return;

		for (const raw of raws) {
			const abs = await resolveTrackablePath(raw, ctx.cwd);
			if (abs === undefined) continue;
			// A read establishes the snapshot; a write/edit re-baselines it, which is
			// exactly what keeps our own mutations silent.
			const previous = tracked.get(abs);
			await remember(abs, previous?.notifiedAt ?? 0);
		}
	});

	const collectDrift = async (): Promise<Drift[]> => {
		const drift: Drift[] = [];
		const now = Date.now();
		for (const [abs, baseline] of [...tracked]) {
			const info = await stat(abs).catch(() => undefined);
			if (!info?.isFile()) {
				tracked.delete(abs);
				if (now - baseline.notifiedAt >= RENOTIFY_MS) drift.push({ path: abs, kind: "deleted" });
				continue;
			}
			if (info.mtimeMs === baseline.mtimeMs && info.size === baseline.size) continue;
			// Re-baseline first: one notice per change, not one per poll.
			tracked.set(abs, { mtimeMs: info.mtimeMs, size: info.size, notifiedAt: now });
			if (now - baseline.notifiedAt >= RENOTIFY_MS) drift.push({ path: abs, kind: "modified" });
		}
		return drift;
	};

	const announce = async (drift: Drift[], ctx: ExtensionContext): Promise<void> => {
		const shown = drift.slice(0, MAX_REPORTED);
		const lines = shown.map((entry) => `  - ${relative(ctx.cwd, entry.path) || entry.path} (${entry.kind})`);
		const overflow = drift.length - shown.length;
		if (overflow > 0) lines.push(`  - …and ${overflow} more`);

		const content = [
			"Files you already read changed on disk after you read them (another agent, a command, or the user):",
			...lines,
			"",
			"Those snapshots are stale. Re-read any of them you are about to edit, and re-check conclusions that depended on their previous contents.",
		].join("\n");

		const idle = ctx.isIdle();
		ctx.ui?.notify(
			`${drift.length} file${drift.length === 1 ? "" : "s"} changed under you: ${shown
				.map((entry) => relative(ctx.cwd, entry.path) || entry.path)
				.join(", ")}`,
			"warning",
		);
		await pi.sendMessage(
			{
				customType: "dev.omp.file-shift.notice",
				content,
				display: true,
				details: { drift: drift.map((entry) => ({ path: entry.path, kind: entry.kind })) },
				attribution: "user",
			},
			// Mid-turn: land at the next step boundary without interrupting the tool
			// batch. Idle: ride the next prompt instead of starting a turn by itself.
			{ deliverAs: idle ? "nextTurn" : "aside", triggerTurn: false },
		);
	};

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		const timer = ctx.setInterval(async () => {
			if (!enabled || polling || tracked.size === 0) return;
			polling = true;
			try {
				const drift = await collectDrift();
				if (drift.length > 0) await announce(drift, ctx);
			} finally {
				polling = false;
			}
		}, POLL_MS);
		pi.on("session_shutdown", () => ctx.clearTimer(timer));
	});

	pi.registerCommand("fileshift", {
		description: "File-shift notices: on | off | status",
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase();
			if (action === "on" || action === "off") {
				enabled = action === "on";
				if (!enabled) tracked.clear();
				ctx.ui.notify(`File-shift notices ${enabled ? "enabled" : "disabled"}`, "info");
				return;
			}
			ctx.ui.notify(
				`File-shift notices ${enabled ? "on" : "off"}; watching ${tracked.size} file${tracked.size === 1 ? "" : "s"}`,
				"info",
			);
		},
	});
}
