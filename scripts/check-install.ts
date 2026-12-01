import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install } from "./setup.ts";
import { ROOT } from "./inventory.ts";

type Frame = {
  type: string; command?: string; success?: boolean; error?: string;
  data?: { commands?: { name: string }[]; models?: { provider: string; id: string }[];
    providers?: { id: string }[]; model?: { provider: string; id: string } };
};

/** Real native host loading; no credentials, model prompt or owner state is supplied. */
export async function verifyInstallation() {
  const home = mkdtempSync(join(tmpdir(), "omp-native-install-"));
  try {
    const work = join(home, "work"); mkdirSync(work);
    install(home, "opencode-free/deepseek-v4.1-flash-free");
    const adapter = await import(join(home, ".omp/agent/extensions/lib/network/opencode-free-adapter.ts"));
    const { streamSimple, createAssistantMessageEventStream } = await import("../agent/tooling/node_modules/@oh-my-pi/pi-ai");
    const { buildModel } = await import(new URL("../agent/tooling/node_modules/@oh-my-pi/pi-catalog/src/build.ts", import.meta.url).href) as typeof import("../agent/tooling/node_modules/@oh-my-pi/pi-catalog/dist/types/build.d.ts");
    const fixtureModel = buildModel({ provider: "opencode-free", id: "big-pickle", name: "Big Pickle",
      api: adapter.FREE_API, baseUrl: adapter.FREE_ENDPOINT, reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 32000 });
    const template = await Bun.file(join(home, ".omp/agent/extensions/lib/network/native-cli-v1-prompt.txt")).text();
    let preserved = false;
    const stream = adapter.createFreeStream(template, streamSimple, createAssistantMessageEventStream, () => work);
    const answer = await stream(fixtureModel, {
      systemPrompt: ["Keep native OMP guards."],
      messages: [{ role: "user", content: "Offline installation fixture", timestamp: 0 }],
      tools: [{ name: "read", description: "Native guarded read", parameters: { type: "object" } }],
    }, { sessionId: "portable-install-fixture", maxHttpAttempts: 1,
      fetch: async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        preserved = body.tools.some((tool: { function: { name: string } }) => tool.function.name === "read") &&
          body.messages.some((message: { content?: unknown }) => typeof message.content === "string" && message.content.includes("Keep native OMP guards."));
        return new Response('data: {"id":"fixture","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"portable stream"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } });
      },
    }).result();
    if (!preserved || answer.stopReason !== "stop" ||
        !answer.content.some((part: { type: string; text?: string }) => part.type === "text" && part.text === "portable stream")) {
      throw Error("Installed adapter lost source guards, tools or streamed output");
    }
    const child = Bun.spawn([process.execPath,
      join(ROOT, "agent/tooling/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js"),
      "--cwd", work, "--model", "opencode-free/deepseek-v4.1-flash-free", "--mode", "rpc",
      "--no-session", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--offline"], {
      cwd: work, env: { HOME: home, PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: join(home, ".omp/agent") },
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill(), 60_000);
    try {
      for (const type of ["get_state", "get_available_commands", "get_available_models", "get_login_providers"]) {
        child.stdin.write(JSON.stringify({ id: type, type }) + "\n");
      }
      child.stdin.end();
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      if (status !== 0) throw Error(`Native clean-home host failed (${status}): ${stderr}`);
      const frames: Frame[] = stdout.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
      if (!frames.some(frame => frame.type === "ready")) throw Error("Native host never became ready");
      function response(command: string) {
        const frame = frames.find(item => item.type === "response" && item.command === command);
        if (!frame?.success || !frame.data) throw Error(`Native ${command} failed: ${frame?.error ?? stderr}`);
        return frame.data;
      }
      const commands = response("get_available_commands").commands?.map(command => command.name) ?? [];
      for (const name of ["harness", "swarm", "roster", "failover", "network"]) {
        if (!commands.includes(name)) throw Error(`Installed extension command missing: ${name}`);
      }
      const models = response("get_available_models").models?.filter(model => model.provider === "opencode-free") ?? [];
      const catalog = Bun.YAML.parse(await Bun.file(join(home, ".omp/agent/extensions/lib/network/free-models.yml")).text()) as { providers: { "opencode-free": { models: { id: string }[] } } };
      for (const model of catalog.providers["opencode-free"].models) {
        if (!models.some(actual => actual.id === model.id)) throw Error(`Installed provider model missing: ${model.id}`);
      }
      const selected = response("get_state").model;
      if (selected?.provider !== "opencode-free" || selected.id !== "deepseek-v4.1-flash-free") throw Error("Native host cannot select the installed provider");
      if (!response("get_login_providers").providers?.some(provider => provider.id === "google-antigravity")) throw Error("Native Google OAuth registration missing");
      return { nativeReady: true, providerSelected: { provider: selected.provider, id: selected.id },
        freeModels: models.map(model => model.id), googleOAuthRegistered: true, installedStreamingVerified: true,
        privateInputsExported: false, authenticatedModelRequestSent: false };
    } finally { clearTimeout(timer); if (child.exitCode === null) { child.kill(); await child.exited; } }
  } finally { rmSync(home, { recursive: true, force: true }); }
}
if (import.meta.main) console.log(JSON.stringify(await verifyInstallation(), null, 2));
