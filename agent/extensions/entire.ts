import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Entire's Pi JSONL reader also accepts OMP sessions. Only capture in clones
// explicitly configured for local-only storage; never import old conversations.
// Start a new OMP process inside a configured repository to load this bridge.
// Inspect history with `entire session list` and `entire checkpoint list`.
// push_sessions=false plus clone push policy=manual keeps ordinary Git pushes
// from uploading checkpoints. Never publish entire/* branches or use push --mirror.
// This does not scan source commits or make explicitly uploaded transcripts safe.
export default function (omp: ExtensionAPI) {
  if (process.env.ENTIRE_PI_NESTED) return;
  process.env.ENTIRE_PI_NESTED = "1";
  let activeCwd: string | undefined;

  async function localOnly(cwd: string): Promise<boolean> {
    try {
      const settings = JSON.parse(await readFile(join(cwd, ".entire/settings.local.json"), "utf8"));
      return settings.enabled === true && settings.strategy_options?.push_sessions === false;
    } catch {
      return false;
    }
  }

  async function hook(name: string, cwd: string, data: Record<string, unknown>) {
    if (!(await localOnly(cwd))) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const child = execFile(process.env.ENTIRE_BIN ?? "entire", ["hooks", "pi", name], {
      cwd,
      env: { ...process.env, ENTIRE_TELEMETRY_OPTOUT: "1", GIT_TERMINAL_PROMPT: "0" },
      timeout: 10000,
      maxBuffer: 4 * 1024 * 1024,
    }, (error) => {
      if (error) console.error(`[entire] ${name} failed: ${error.message}`);
      resolve();
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ type: name, cwd, ...data }));
    await promise;
  }

  omp.on("session_start", async (_event, ctx) => {
    activeCwd = ctx.cwd;
    await hook("session_start", ctx.cwd, { session_file: ctx.sessionManager.getSessionFile() });
  });
  omp.on("before_agent_start", async (event, ctx) => {
    activeCwd = ctx.cwd;
    await hook("before_agent_start", ctx.cwd, {
      session_file: ctx.sessionManager.getSessionFile(),
      prompt: event.prompt,
    });
  });
  omp.on("agent_end", async (_event, ctx) => {
    await hook("agent_end", ctx.cwd, { session_file: ctx.sessionManager.getSessionFile() });
  });
  omp.on("session_shutdown", async () => {
    if (activeCwd) await hook("session_shutdown", activeCwd, {});
  });
}
