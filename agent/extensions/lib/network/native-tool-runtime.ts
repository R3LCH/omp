type Dispatcher = Record<string, (args: Record<string, unknown>) => Promise<unknown>>;

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}

function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object" && "text" in result && typeof result.text === "string") return result.text;
  throw new Error("OMP did not return a textual tool result");
}

/** Exact replacements become guarded hashline edits against a freshly read snapshot. */
async function replaceText(args: Record<string, unknown>, tool: Dispatcher): Promise<unknown> {
  const path = requiredString(args, "path");
  const oldString = requiredString(args, "oldString");
  const newString = requiredString(args, "newString");
  if (!oldString) throw new Error("oldString must identify non-empty text; use write for a new file");
  if (oldString === newString) throw new Error("oldString and newString must differ");
  const source = resultText(await tool.read({ i: "Reading exact replacement source", path: path + ":raw" }));
  const positions: number[] = [];
  for (let offset = 0; ; ) {
    const at = source.indexOf(oldString, offset);
    if (at === -1) break;
    positions.push(at);
    offset = at + oldString.length;
  }
  if (!positions.length) throw new Error("oldString not found in content");
  if (positions.length > 1 && args.replaceAll !== true) throw new Error("oldString matches multiple locations; provide unique context or replaceAll");
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n" && i + 1 < source.length) starts.push(i + 1);
  const lineAt = (position: number) => {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle] <= position) low = middle;
      else high = middle;
    }
    return low;
  };
  const groups: Array<{ first: number; last: number; positions: number[] }> = [];
  for (const position of positions) {
    const first = lineAt(position);
    const last = lineAt(position + oldString.length);
    const previous = groups[groups.length - 1];
    if (previous && first <= previous.last) {
      previous.last = Math.max(previous.last, last);
      previous.positions.push(position);
    } else groups.push({ first, last, positions: [position] });
  }
  const selector = groups.map(group => `${group.first + 1}-${group.last + 1}`).join(",");
  const snapshot = resultText(await tool.read({ i: "Reading replacement snapshot anchors", path: `${path}:${selector}` }));
  const tag = /^\[[^\n]*#([0-9A-F]{4})\]/m.exec(snapshot)?.[1];
  if (!tag) throw new Error("OMP did not provide a hashline snapshot anchor");
  const current = resultText(await tool.read({ i: "Checking replacement source consistency", path: path + ":raw" }));
  if (current !== source) throw new Error("File changed while preparing the native edit; read it again");
  const operations: string[] = [];
  for (const group of groups) {
    const begin = starts[group.first];
    const end = starts[group.last + 1] ?? source.length;
    let replacement = source.slice(begin, end);
    for (let index = group.positions.length - 1; index >= 0; index--) {
      const relative = group.positions[index] - begin;
      replacement = replacement.slice(0, relative) + newString + replacement.slice(relative + oldString.length);
    }
    if (!replacement) {
      operations.push(`CUT ${group.first + 1}.=${group.last + 1}`);
    } else {
      const rows = replacement.split("\n");
      if (rows[rows.length - 1] === "") rows.pop();
      operations.push(`PUT ${group.first + 1}.=${group.last + 1}:\n` + rows.map(row => "+" + row.replace(/\r$/, "")).join("\n"));
    }
  }
  return await tool.edit({ i: "Applying requested exact text replacements", input: `*** Begin Patch\n[${path}#${tag}]\n${operations.join("\n")}\n*** End Patch\n` });
}

/** All IO goes through the actual OMP session dispatcher, including edit and shell approvals. */
export async function callNativeTool(name: string, args: Record<string, unknown>, tool: Dispatcher): Promise<unknown> {
  switch (name) {
    case "read": {
      let path = requiredString(args, "path");
      if (typeof args.offset === "number" || typeof args.limit === "number") {
        const first = Math.max(1, typeof args.offset === "number" ? args.offset : 1);
        path += typeof args.limit === "number" ? `:${first}+${args.limit}:raw` : `:${first}-:raw`;
      }
      return await tool.read({ i: "Reading requested file", path });
    }
    case "write":
      return await tool.write({ i: "Writing requested file", path: requiredString(args, "path"), content: requiredString(args, "content") });
    case "edit":
      return await replaceText(args, tool);
    case "glob": {
      const pattern = requiredString(args, "pattern");
      const root = typeof args.path === "string" && !pattern.startsWith("/") ? args.path.replace(/\/$/, "") + "/" : "";
      return await tool.glob({ i: "Finding requested file paths", path: root + pattern, ...(args.hidden === undefined ? {} : { hidden: args.hidden }), ...(args.limit === undefined ? {} : { limit: args.limit }) });
    }
    case "grep": {
      const pattern = requiredString(args, "pattern");
      const escaped = args.literal === true ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
      const root = typeof args.path === "string" ? args.path : ".";
      const path = typeof args.include === "string" ? root.replace(/\/$/, "") + "/**/" + args.include : root;
      const result = await tool.grep({ i: "Searching requested file contents", pattern: escaped, path, ...(args.caseSensitive === undefined ? {} : { case: args.caseSensitive }) });
      if (typeof args.limit !== "number") return result;
      return resultText(result).split("\n").slice(0, args.limit).join("\n");
    }
    case "shell":
      return await tool.bash({ i: "Executing requested shell command", command: requiredString(args, "command"), ...(args.workdir === undefined ? {} : { cwd: args.workdir }), ...(typeof args.timeout === "number" ? { timeout: args.timeout === 0 ? 0 : args.timeout / 1000 } : {}), ...(args.background === undefined ? {} : { async: args.background }) });
    case "skill":
      return await tool.read({ i: "Loading requested skill", path: "skill://" + requiredString(args, "id") });
    case "webfetch": {
      const url = new URL(requiredString(args, "url"));
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("webfetch requires HTTP(S)");
      return await tool.read({ i: "Fetching requested web page", path: url.href + (args.format === "html" ? ":raw" : "") });
    }
    case "websearch":
      return await tool.web_search({ i: "Searching requested web query", query: requiredString(args, "query") });
    case "subagent":
      return await tool.task({ i: requiredString(args, "description"), context: "Native compatibility request in this OMP session; preserve all current harness constraints.", tasks: [{ agent: args.agent === "explore" ? "scout" : args.agent === "general" ? "task" : requiredString(args, "agent"), task: requiredString(args, "prompt"), solutionSpace: "Task explicitly delegated by the model through the native compatibility tool" }] });
    default:
      throw new Error(`Unsupported native operation: ${name}`);
  }
}
