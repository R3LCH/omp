import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

interface CompactSession {
	readonly isDisposed: boolean;
	readonly isCompacting: boolean;
	readonly sessionManager: { getSessionId(): string };
	compact(instructions?: string): Promise<{ tokensBefore?: number }>;
	abortCompaction(reason?: unknown): void;
}

interface AgentRef {
	id: string;
	kind: string;
	parentId?: string;
	status: string;
	sessionFile: string | null;
	session: CompactSession | null;
}

interface Registry {
	list(): AgentRef[];
	get(id: string): AgentRef | undefined;
}

/** Compact live children through the host's manual /compact lifecycle, never by rewriting transcripts. */
export default function (pi: ExtensionAPI) {
	pi.setLabel("Subagent compaction");
	// The installed host exports its registry through pi.pi, outside ExtensionAPI's public types.
	const runtime = pi as unknown as { pi: { AgentRegistry?: { global(): Registry } } };
	const host = runtime.pi;
	const z = pi.zod;

	pi.registerTool({
		name: "compact_agent",
		label: "Compact subagent",
		description: [
			"Compact a live direct subagent's context in place, preserving its identity, assignment, and persisted history.",
			"Works for children spawned by task or swarm. Use the exact child id from task/swarm, not an agent type.",
			"Native /compact interrupts an active turn and resumes it after success when compaction.autoContinue is enabled; idle children stay idle.",
			"Optional instructions focus what the summary must preserve. Self, parents, peers, parked/disposed agents, and concurrent compactions are rejected.",
			"Compaction can call the child's configured summarizer and incur model cost. On failure/cancellation an interrupted worker may remain idle; inspect it before continuing.",
		].join("\n"),
		parameters: z.object({
			agentId: z.string().min(1).describe("Exact id of your live direct child"),
			instructions: z.string().optional().describe("Facts, decisions, paths, and remaining work the summary must preserve"),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
			const reg = host.AgentRegistry?.global();
			if (!reg) return fail("Agent registry unavailable in this host.");
			const sessionId = ctx.sessionManager.getSessionId();
			const me = sessionId ? reg.list().find(ref => ref.session?.sessionManager.getSessionId() === sessionId) : undefined;
			if (!me) return fail("Cannot identify the calling session; refusing to compact another agent.");
			const ref = reg.get(params.agentId);
			if (!ref || ref.kind !== "sub" || ref.parentId !== me.id || ref.id === me.id) {
				return fail(`Agent "${params.agentId}" is not your direct subagent.`);
			}
			const session = ref.session;
			if (!session || session.isDisposed || ref.status === "parked" || ref.status === "aborted") {
				return fail(`Agent "${ref.id}" has no live session to compact. Parked/aborted agents are not revived by this tool.`);
			}
			if (typeof session.compact !== "function" || typeof session.abortCompaction !== "function") {
				return fail("This host does not expose native subagent compaction.");
			}
			if (session.isCompacting) return fail(`Agent "${ref.id}" is already compacting.`);
			if (signal?.aborted) return fail("Compaction cancelled before starting.");
			const cancel = () => session.abortCompaction(signal?.reason);
			try {
				// compact() claims native maintenance synchronously, before its first await.
				const operation = session.compact(params.instructions?.trim() || undefined);
				signal?.addEventListener("abort", cancel, { once: true });
				if (signal?.aborted) cancel();
				const result = await operation;
				return {
					content: [{ type: "text" as const, text: `Compacted subagent "${ref.id}" in place. Native continuation policy applies; idle agents are not started.` }],
					details: { agentId: ref.id, tokensBefore: result.tokensBefore },
				};
			} catch (error) {
				return fail(`Compaction of "${ref.id}" failed: ${error instanceof Error ? error.message : String(error)}. Inspect the worker state before continuing it.`);
			} finally {
				signal?.removeEventListener("abort", cancel);
			}
		},
	});
}
