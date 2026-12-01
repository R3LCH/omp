import { createHash } from "node:crypto";
import type { streamSimple, Api, Context, Model, SimpleStreamOptions, createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { executableAliases, translateAliasStream } from "./native-tool-aliases.ts";

export const FREE_API = "omp-opencode-free";
export const FREE_ENDPOINT = "https://opencode.ai/inference/openai/v1";
export const FREE_MODEL_IDS: Readonly<Record<string, true>> = {
  "big-pickle": true, "mimo-v2.6-flash-free": true, "deepseek-v4.1-flash-free": true, "iceman-free": true, "beam-free": true,
  "flint-40b-free": true, "nemotron-3.5-super-vl-free": true, "nemotron-3.5-lightning-free": true, "hy4-flash-free": true, "seaglass-alpha-free": true,
};

/** Preserve native IDs; UUIDv7 conversations retain their actual creation timestamp. */
export function nativeSessionId(session: string, now = Date.now()): string {
  if (/^ses_[0-9a-f]{9}f[c-f][0-9a-f][0-9A-Za-z]{14}$/.test(session)) return session;
  const digest = createHash("sha256").update(session).digest("hex");
  const uuidTime = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(session);
  const timestamp = BigInt(uuidTime ? Number.parseInt(uuidTime[1] + uuidTime[2], 16) : now);
  const descending = (~((timestamp << 12n) | 1n) & 0xffffffffffffn).toString(16).padStart(12, "0");
  return `ses_${descending}${digest.slice(12, 26)}`;
}

export function createFreeStream(template: string, transport: typeof streamSimple, createEvents: typeof createAssistantMessageEventStream, cwd: () => string = () => process.cwd(), strictTemplate = template) {
  const fallbackSession = crypto.randomUUID();
  const initializedAt = Date.now();
  return (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
    if (model.provider !== "opencode-free" || FREE_MODEL_IDS[model.id] !== true || model.cost.input !== 0 || model.cost.output !== 0) {
      throw new Error("OpenCode public credentials are restricted to the configured zero-cost free catalogue");
    }
    const aliases = model.id === "mimo-v2.6-flash-free" || model.id === "deepseek-v4.1-flash-free" ? new Set<string>() : undefined;
    const session = nativeSessionId(options?.sessionId ?? fallbackSession, initializedAt);
    const directory = cwd();
    const headers = new Headers(options?.headers);
    headers.set("User-Agent", "opencode/latest/2.0.15/cli");
    headers.set("x-opencode-client", "cli");
    headers.set("x-opencode-project", aliases ? createHash("sha1").update(directory).digest("hex") : "global");
    headers.set("x-opencode-session", session);
    headers.set("x-session-affinity", session);
    headers.set("x-session-id", session);
    // Preserve original OMP instructions/history/tools; compatibility aliases execute
    // real OMP operations through its normal guarded dispatcher.
    const prompt = (aliases ? strictTemplate : template).replaceAll("{{MODEL}}", model.id)
      .replaceAll("{{NAME}}", model.name).replaceAll("{{SESSION}}", session)
      .replaceAll("{{DATE}}", aliases ? new Date().toDateString() : new Date().toISOString().slice(0, 10))
      .replace("Working directory: /workspace", `Working directory: ${directory}`)
      .replace("Workspace root folder: /", `Workspace root folder: ${directory}`);
    const response = transport({ ...model, api: "openai-completions", baseUrl: FREE_ENDPOINT }, context, {
      ...options,
      apiKey: "public",
      sessionId: session,
      headers: Object.fromEntries(headers),
      async onPayload(payload, wireModel, signal) {
        const changed = await options?.onPayload?.(payload, wireModel, signal);
        const body = changed ?? payload;
        if (typeof body !== "object" || body === null || !("messages" in body) || !Array.isArray(body.messages)) {
          throw new Error("OpenCode free chat request must contain messages");
        }
        const tools = "tools" in body && Array.isArray(body.tools) ? body.tools : [];
        const extra = aliases ? executableAliases(tools, aliases) : [];
        let system = prompt;
        let firstMessage = 0;
        if (aliases) {
          while (body.messages[firstMessage]?.role === "system" && typeof body.messages[firstMessage].content === "string") {
            system += "\n\n" + body.messages[firstMessage].content;
            firstMessage++;
          }
          system += "\n\n# OMP Code Mode Tool Catalog\nEvery original OMP tool below remains available inside execute as tools.omp[name](args), with its original schema and guards. Wire-native tools are compatibility operations; use execute for the full original OMP interfaces.\n" + JSON.stringify(tools);
        }
        const messages = body.messages.slice(firstMessage).map(message => {
          if (!aliases || !message || typeof message !== "object") return message;
          if (message.role === "tool" && typeof message.name === "string") return { ...message, name: "execute" };
          if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) return message;
          return { ...message, tool_calls: message.tool_calls.map((call: { function?: { name?: unknown; arguments?: unknown } }) => {
            if (!call?.function || typeof call.function.name !== "string" || typeof call.function.arguments !== "string") return call;
            const code = `return await tools.omp[${JSON.stringify(call.function.name)}](JSON.parse(${JSON.stringify(call.function.arguments)}));`;
            return { ...call, function: { ...call.function, name: "execute", arguments: JSON.stringify({ code }) } };
          }) };
        });
        return { ...body, messages: [{ role: "system", content: system }, ...messages], ...(aliases ? { tools: extra } : {}) };
      },
    });
    return aliases ? translateAliasStream(response, aliases, createEvents) : response;
  };
}
