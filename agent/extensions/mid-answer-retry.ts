import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/**
 * Built-in auto-retry (TurnRecovery) refuses a transient failure once the stream has
 * committed visible output — replaying would duplicate text the user already saw.
 * That leaves "200 + partial answer + error frame" needing a manual F5.
 *
 * This extension covers exactly that gap: instead of replaying the turn, it asks the
 * model to continue from the truncation point, with the same backoff shape the harness
 * uses for its own retries (exponential, jittered, capped).
 */

const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 8000;

/** Wait past the built-in decision so we never race TurnRecovery for the same failure. */
const HANDOFF_GRACE_MS = 1000;

/** AIError `Flag.Transient`; set for network/5xx/capacity/decode failures. */
const TRANSIENT_FLAG = 131072;

/** Fallback for gateway wording that arrives without a classified errorId. */
const TRANSIENT_TEXT =
	/network error|socket (?:connection )?(?:was )?closed|error decoding response body|stream disconnected|transport error|timed? out|timeout|fetch failed|other side closed|terminated|overloaded|(?:at|no|over|insufficient) capacity|rate.?limit|too many requests|service.?unavailable|server.?error|internal.?error|\b(?:429|500|502|503|504)\b/i;

interface FailedAssistant {
	stopReason: string;
	errorId: number;
	errorMessage: string;
	committedOutput: boolean;
}

/**
 * Narrows a `message_end` payload to the assistant-failure fields this extension needs.
 * `committedOutput` mirrors the host's replay-safety test: visible text, images, tool
 * calls, and Anthropic server-tool blocks all make a replay unsafe.
 */
function readAssistantFailure(value: unknown): FailedAssistant | undefined {
	if (typeof value !== "object" || value === null || !("message" in value)) return undefined;
	const message = value.message;
	if (typeof message !== "object" || message === null) return undefined;
	if (!("role" in message) || message.role !== "assistant") return undefined;

	const stopReason = "stopReason" in message && typeof message.stopReason === "string" ? message.stopReason : "";
	const errorId = "errorId" in message && typeof message.errorId === "number" ? message.errorId : 0;
	const errorMessage =
		"errorMessage" in message && typeof message.errorMessage === "string" ? message.errorMessage : "";

	let committedOutput = false;
	if ("content" in message && Array.isArray(message.content)) {
		for (const block of message.content) {
			if (typeof block !== "object" || block === null || !("type" in block)) continue;
			if (block.type === "image" || block.type === "toolCall" || block.type === "anthropicServerTool") {
				committedOutput = true;
				break;
			}
			if (block.type === "text" && "text" in block && typeof block.text === "string" && block.text.trim() !== "") {
				committedOutput = true;
				break;
			}
		}
	}

	return { stopReason, errorId, errorMessage, committedOutput };
}

export default function (pi: ExtensionAPI) {
	pi.setLabel("Mid-answer retry");

	let attempts = 0;
	let claimedByBuiltIn = false;
	let cancelPending: (() => void) | undefined;

	const clearSaga = () => {
		cancelPending?.();
		cancelPending = undefined;
	};

	// The built-in engine took this failure: it was replay-safe, so stay out of its way.
	pi.on("auto_retry_start", async () => {
		claimedByBuiltIn = true;
		clearSaga();
	});

	// A new user prompt is a fresh saga.
	pi.on("input", async () => {
		attempts = 0;
		claimedByBuiltIn = false;
		clearSaga();
	});

	pi.on("message_end", async (event, ctx: ExtensionContext) => {
		const failure = readAssistantFailure(event);
		if (failure === undefined) return;

		if (failure.stopReason !== "error") {
			// Any complete assistant turn ends the saga.
			attempts = 0;
			claimedByBuiltIn = false;
			clearSaga();
			return;
		}

		const transient = (failure.errorId & TRANSIENT_FLAG) !== 0 || TRANSIENT_TEXT.test(failure.errorMessage);
		if (!transient) return;

		// Only the replay-unsafe shape is ours. Replay-safe failures belong to
		// TurnRecovery and its retry.* budget.
		if (!failure.committedOutput) return;

		const reason = (failure.errorMessage || "transient provider failure").split("\n")[0];

		if (attempts >= MAX_ATTEMPTS) {
			ctx.ui?.notify(`Mid-answer retry gave up after ${MAX_ATTEMPTS} attempts: ${reason}`, "error");
			attempts = 0;
			return;
		}

		const attempt = attempts + 1;
		const nominal = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
		const delayMs = Math.round(nominal * (0.75 + Math.random() * 0.25));

		claimedByBuiltIn = false;
		clearSaga();
		const handle = ctx.setTimeout(async () => {
			cancelPending = undefined;
			if (claimedByBuiltIn) return;
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return;

			attempts = attempt;
			ctx.ui?.notify(`Continuing truncated answer (${attempt}/${MAX_ATTEMPTS}): ${reason}`, "warning");
			await pi.sendMessage(
				{
					customType: "dev.omp.mid-answer-retry.continue",
					content: `The previous response was cut off mid-answer by a transient provider failure: ${reason}\n\nContinue from exactly where your text stopped. Do not repeat text you already produced, do not restart the answer, and do not apologize. If the cut fell mid-sentence, resume that sentence. Attempt ${attempt} of ${MAX_ATTEMPTS}.`,
					// Hidden from the transcript; the notify above is the user-facing signal.
					display: false,
					details: { attempt, delayMs, reason },
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
		}, HANDOFF_GRACE_MS + delayMs);
		cancelPending = () => ctx.clearTimer(handle);
	});

	pi.on("session_shutdown", async () => {
		clearSaga();
	});
}
