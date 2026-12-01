import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

// Swarm may resolve a reviewer to an _r.<agent>.<model>.<effort> alias.
const GOLDFISH_NAME = /^(?:_r\.)?egm-(?:codebase-details|comprehension|design|implementation-readiness|inventive-catalyst|structural|style|zoom-out)(?:\.|$)/;
const READ_ONLY_TOOLS: Readonly<Record<string, true>> = {
  read: true,
  grep: true,
  glob: true,
  yield: true,
};

function isGoldfish(ctx: ExtensionContext): boolean {
  return ctx.agent.kind === "sub" && GOLDFISH_NAME.test(ctx.agent.name ?? "");
}

export default function (pi: ExtensionAPI) {
  async function restrictTools(ctx: ExtensionContext): Promise<void> {
    if (!isGoldfish(ctx)) return;
    const active = pi.getActiveTools();
    if (active.some(name => READ_ONLY_TOOLS[name] !== true)) {
      await pi.setActiveTools(active.filter(name => READ_ONLY_TOOLS[name] === true));
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    await restrictTools(ctx);
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    await restrictTools(ctx);
  });
  // Fail closed if another extension reactivates a mutating/custom tool later.
  pi.on("tool_call", (event, ctx) => {
    if (isGoldfish(ctx) && READ_ONLY_TOOLS[event.toolName] !== true) {
      return {
        block: true,
        reason: "EGM Goldfish reviewers may only read and search. The Elephant or synthesizer writes reports and applies approved edits.",
      };
    }
  });
}
