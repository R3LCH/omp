type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Known upstream OMP wording fingerprints, not a general instruction filter.
const WORDING = [
  ["You are omp's trusted coding assistant.", "In omp, act as a trusted coding assistant."],
  ["// - Touch displayed changed lines only; `…`, `..`, collapsed `N-M:` and out-of-window lines UNSEEN. Re-read first. Tight ranges: split nonadjacent changes; NEVER include keepers or start/end mid-expression/block. Pure addition uses gap PUT.", "// - Modify only changed lines you have actually inspected. Treat ellipsis markers (`…`, `..`), collapsed `N-M:` ranges, and off-screen regions as unread; read them before editing. Use separate tight ranges for nonadjacent changes. Keep unchanged lines intact and do not start or end a range inside an expression or block. Insert new content with gap PUT."],
  ["Read xd://<tool> for full docs + JSON schema before first use.", "Before using a device, read its full documentation and JSON schema at its xd:// address."],
  ["Write JSON args as `content` to xd://<tool> via `write`.", "Invoke a device by using `write` with its xd:// URI and JSON-encoded arguments in the `content` field."],
  ["selects only the lines you and your subagents wrote and never touches", "includes only edits produced by you or your subagents and leaves untouched"],
] as const;

/** Preserve every non-system field by reference and every rule through reversible equivalent wording. */
export function adaptAntigravityPayload(payload: unknown): { payload: unknown; rewrites: number } {
  if (!object(payload) || !object(payload.request) || !object(payload.request.systemInstruction)) return { payload, rewrites: 0 };
  const request = payload.request;
  const system = payload.request.systemInstruction;
  if (!Array.isArray(system.parts)) return { payload, rewrites: 0 };
  let rewrites = 0;
  const parts = system.parts.map(part => {
    if (!object(part) || typeof part.text !== "string") return part;
    const original = part.text;
    let text = original;
    const applied: (typeof WORDING)[number][] = [];
    for (const rule of WORDING) {
      const [before, after] = rule;
      if (rule === WORDING[0] ? !text.startsWith(before) : !text.includes(before)) continue;
      if (text.includes(after)) throw new Error("Antigravity equivalent wording is ambiguous; original instructions were not changed");
      text = rule === WORDING[0] ? after + text.slice(before.length) : text.replaceAll(before, after);
      applied.push(rule);
    }
    if (!applied.length) return part;
    let restored = text;
    for (let index = applied.length - 1; index >= 0; index--) {
      const [before, after] = applied[index];
      restored = restored.replaceAll(after, before);
    }
    if (restored !== original) throw new Error("Antigravity equivalent wording did not preserve the original instructions");
    rewrites += applied.length;
    return { ...part, text };
  });
  if (!rewrites) return { payload, rewrites };
  return { payload: { ...payload, request: { ...request, systemInstruction: { ...system, parts } } }, rewrites };
}
