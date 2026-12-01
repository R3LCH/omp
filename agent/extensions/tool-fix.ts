import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/**
 * /tool-fix [on] enables OMP's existing XML tool dialect; /tool-fix off restores
 * the previous PI_DIALECT value; /tool-fix status reports the override.
 *
 * Load by restarting OMP. A capability_not_supported assistant failure (or the
 * equivalent Chinese error) automatically enables the fallback and starts one
 * continuation after a 1-second settling delay. Failures already using the
 * fallback do not retry again. New input, session changes/shutdown, manual
 * on/off commands, or a built-in retry cancel the pending continuation.
 *
 * Manual activation requires an idle session; retry that turn with F5.
 * The override lasts for this process (including child agents), not future
 * launches. Config and permissions stay unchanged; existing history is not
 * rewritten. An automatic retry appends a hidden continuation message.
 * Explicit tools.format dialects take precedence. Images remain on the wire;
 * this cannot repair a merchant that rejects images or other non-tool features.
 */

interface ToolFixState {
	enabled: boolean;
	previousDialect?: string;
}

// Keep the restoration snapshot across runtime reloads and subagent factories.
const stateKey = Symbol.for("omp.extension.tool-fix.state");
const shared = globalThis as unknown as Record<symbol, ToolFixState | undefined>;
const state = (shared[stateKey] ??= { enabled: false });

export default function (pi: ExtensionAPI) {
	pi.setLabel("Tool capability workaround");

	let lastRequestHadNativeTools = false;
	let cancelPendingRetry: (() => void) | undefined;
	const cancelRetry = () => {
		cancelPendingRetry?.();
		cancelPendingRetry = undefined;
	};

	pi.on("input", cancelRetry);
	pi.on("auto_retry_start", cancelRetry);
	pi.on("session_switch", cancelRetry);
	pi.on("session_shutdown", cancelRetry);

	const enableFallback = (ctx: ExtensionContext, automatic = false) => {
		if (!state.enabled) state.previousDialect = process.env.PI_DIALECT;
		process.env.PI_DIALECT = "xml";
		state.enabled = true;
		ctx.ui.notify(
			(automatic ? "Provider capability error detected. " : "") +
				"XML tool-call fallback enabled for this harness process, including subagents. " +
				"Tools stay executable; history stays intact. " +
				(automatic ? "Retrying the failed turn once after it settles. " : "Retry the failed turn with F5. ") +
				"Images and other unsupported capabilities are not removed.",
			"warning",
		);
	};

	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant" || message.stopReason !== "error") return;
		if (state.enabled && process.env.PI_DIALECT === "xml" && !lastRequestHadNativeTools) return;
		if (!/capability_not_supported|当前模型或商家不支持请求中的能力/.test(message.errorMessage ?? "")) return;
		// The failed request is finished; only subsequent requests use the override.
		enableFallback(ctx, true);
		cancelRetry();
		// Allow the failed turn and the host's retry decision to finish first.
		const handle = ctx.setTimeout(async () => {
			cancelPendingRetry = undefined;
			if (!state.enabled || process.env.PI_DIALECT !== "xml") return;
			if (!ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Tool-fix retry skipped because the session is busy; retry with F5 when idle.", "warning");
				return;
			}
			try {
				await pi.sendMessage(
					{
						customType: "omp.tool-fix.retry",
						content:
							"The previous request failed because the provider rejected a requested capability. " +
							"The harness has switched to XML text-based tool calls. " +
							"Continue the last user request from the existing state. Do not repeat completed actions or output.",
						display: false,
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
			} catch (error) {
				ctx.ui.notify(`Tool-fix could not start its retry: ${String(error)}`, "error");
			}
		}, 1000);
		cancelPendingRetry = () => ctx.clearTimer(handle);
	});

	pi.registerCommand("tool-fix", {
		description: "Use XML tool calls instead of native API tools; off restores, status inspects",
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase() || "on";
			if (action === "status") {
				ctx.ui.notify(
					`Tool-fix ${state.enabled ? "on" : "off"}; PI_DIALECT=${process.env.PI_DIALECT ?? "unset"}. ` +
						"Explicit tools.format dialects take precedence over this environment fallback.",
					"info",
				);
				return;
			}
			if (action !== "on" && action !== "off") {
				ctx.ui.notify("Usage: /tool-fix [on|off|status]", "warning");
				return;
			}
			if (!ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Stop the current turn and clear queued prompts before changing tool transport.", "warning");
				return;
			}
			cancelRetry();
			if (action === "off") {
				if (!state.enabled) {
					ctx.ui.notify("Tool-fix is already off.", "info");
					return;
				}
				// Do not overwrite an environment change made by another extension.
				if (process.env.PI_DIALECT !== "xml") {
					state.enabled = false;
					ctx.ui.notify("Tool-fix released; another PI_DIALECT override was left unchanged.", "warning");
					return;
				}
				if (state.previousDialect === undefined) delete process.env.PI_DIALECT;
				else process.env.PI_DIALECT = state.previousDialect;
				state.enabled = false;
				ctx.ui.notify("Previous tool dialect restored. No configuration or history was changed.", "info");
				return;
			}
			enableFallback(ctx);
		},
	});

	pi.on("before_provider_request", (event) => {
		const payload = event.payload;
		lastRequestHadNativeTools =
			typeof payload === "object" &&
			payload !== null &&
			"tools" in payload &&
			Array.isArray(payload.tools) &&
			payload.tools.length > 0;
		if (!state.enabled || process.env.PI_DIALECT !== "xml") return;
		if (lastRequestHadNativeTools) {
			throw new Error(
				"Tool-fix could not remove native API tools on this transport. " +
					"Select tools.format: xml explicitly, or use a tool-capable provider. " +
					"/tool-fix off restores the previous environment.",
			);
		}
	});
}
