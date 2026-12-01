import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const MARKER = "[OMP ENTIRE-FIRST VERSION CONTROL]";
const POLICY = `${MARKER}
Use Entire primarily for agent session history, checkpoints, provenance, and version-control workflows that Entire supports. Inspect the installed CLI help rather than inventing Entire equivalents for Git commands.
Use Git directly only for GitHub Pages deployments, when the user specifically requests Git, or when the task requires Git functionality that Entire does not provide (Entire itself uses Git underneath). Keep such Git usage limited to what the task requires; do not commit or push merely because files changed.
Entire-first does not authorize publishing session data: keep checkpoints local, never upload transcripts or shadow refs, and preserve every publication guard and pre-push secret scan. Git exceptions never bypass these protections.`;

// Register for every factory instance, including task and swarm children.
export default function (omp: ExtensionAPI) {
  omp.on("before_agent_start", (event) => {
    const prompt = event.systemPrompt;
    if (Array.isArray(prompt)) {
      if (prompt.some((part) => part.includes(MARKER))) return;
      return { systemPrompt: [...prompt, POLICY] };
    }
    if (prompt.includes(MARKER)) return;
    return { systemPrompt: `${prompt}\n\n${POLICY}` };
  });
}
