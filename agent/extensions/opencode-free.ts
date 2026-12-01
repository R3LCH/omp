import { streamSimple, createAssistantMessageEventStream, getProviderDefinition } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createFreeStream, FREE_API, FREE_ENDPOINT, FREE_MODEL_IDS } from "./lib/network/opencode-free-adapter.ts";
import { registerNativeQuestion } from "./lib/network/native-question.ts";
import { installNativeNetwork } from "./lib/network/network-runtime.ts";
import { originalFetch } from "./lib/network/regional-fetch.ts";
import { containedSessionProxy, throughSessionProxy } from "./lib/opencode-free-route.ts";

export default async function opencodeFree(pi: ExtensionAPI) {
  let cwd = process.cwd();
  registerNativeQuestion(pi);
  const sessionProxy = containedSessionProxy();
  if (sessionProxy) {
    if (process.env.PI_PROXY_GOOGLE_ANTIGRAVITY) {
      containedSessionProxy(process.env, "PI_PROXY_GOOGLE_ANTIGRAVITY");
    } else {
      pi.on("before_provider_request", (_event, ctx) => {
        if (ctx.model?.provider === "google-antigravity") {
          throw new Error("Antigravity session bridge unavailable; restart ordinary OMP from a host terminal");
        }
      });
    }
  }
  const network = installNativeNetwork(pi, getProviderDefinition("google-antigravity"));
  const synchronizeContext = async (_event: unknown, ctx: ExtensionContext) => {
    cwd = ctx.cwd;
    const active = pi.getActiveTools();
    const enable = ctx.model?.provider === "opencode-free" && (ctx.model.id === "mimo-v2.6-flash-free" || ctx.model.id === "deepseek-v4.1-flash-free");
    if (enable !== active.includes("question")) await pi.setActiveTools(enable ? [...active, "question"] : active.filter(name => name !== "question"));
  };
  pi.on("session_start", synchronizeContext);
  pi.on("before_agent_start", synchronizeContext);
  const config = Bun.YAML.parse(await Bun.file(new URL("./lib/network/free-models.yml", import.meta.url)).text());
  if (!config || typeof config !== "object" || !("providers" in config)) return;
  const providers = config.providers;
  if (!providers || typeof providers !== "object" || !("opencode-free" in providers)) return;
  const provider = providers["opencode-free"];
  if (!provider || typeof provider !== "object" || !("models" in provider)) return;
  const ModelConfig = pi.arktype({
    id: "string", "name?": "string", reasoning: "boolean", contextWindow: "number", maxTokens: "number",
    input: "('text' | 'image')[]",
    cost: { input: "number", output: "number", cacheRead: "number", cacheWrite: "number" },
  });
  const models = ModelConfig.array().assert(provider.models);
  for (const model of models) {
    if (FREE_MODEL_IDS[model.id] !== true || model.cost.input !== 0 || model.cost.output !== 0) {
      throw new Error(`opencode-free refuses public credentials for ${model.id}`);
    }
  }
  const template = await Bun.file(new URL("./lib/network/native-cli-v1-prompt.txt", import.meta.url)).text();
  const strictTemplate = await Bun.file(new URL("./lib/network/native-cli-v2-prompt.txt", import.meta.url)).text();
  const freeStream = createFreeStream(template, streamSimple, createAssistantMessageEventStream, () => cwd, strictTemplate);
  pi.registerProvider("opencode-free", {
    api: FREE_API, apiKey: "public", baseUrl: FREE_ENDPOINT,
    models: models.map(model => ({
      ...model, name: model.name ?? model.id, api: FREE_API,
      compat: { reasoningContentField: "reasoning_content", requiresReasoningContentForToolCalls: true, allowsSyntheticReasoningContentForToolCalls: false },
    })),
    streamSimple: (model, context, options) => {
      const transport = options?.fetch ?? originalFetch;
      return freeStream(model, context, {
        ...options,
        fetch: sessionProxy ? throughSessionProxy(transport, sessionProxy) : network.wrap(transport),
      });
    },
  });
}
