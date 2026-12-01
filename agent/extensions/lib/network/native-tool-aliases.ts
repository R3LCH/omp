import type { AssistantMessage, ToolCall, AssistantMessageEventStream, createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import NATIVE_TOOLS from "./native-tools-v2.json";

const DEPENDENCIES: Readonly<Record<string, readonly string[]>> = {
  edit: ["read", "edit"], glob: ["glob"], grep: ["grep"], question: ["question"],
  read: ["read"], shell: ["bash"], skill: ["read"], subagent: ["task"],
  webfetch: ["read"], websearch: ["web_search"], write: ["write"], execute: ["eval"],
};
const runtimeUrl = new URL("./native-tool-runtime.ts", import.meta.url).href;

/** Only declare aliases whose real OMP backend and guarded eval dispatcher are available. */
export function executableAliases(wireTools: unknown, enabled: Set<string>) {
  if (!Array.isArray(wireTools)) return [];
  const names = new Set<string>();
  for (const tool of wireTools) {
    if (tool && typeof tool === "object" && "function" in tool) {
      const fn = tool.function;
      if (fn && typeof fn === "object" && "name" in fn && typeof fn.name === "string") names.add(fn.name);
    }
  }
  if (!names.has("eval")) throw new Error("MiMo/DeepSeek compatibility requires the actual OMP eval dispatcher");
  return NATIVE_TOOLS.filter(tool => {
    const dependencies = DEPENDENCIES[tool.function.name];
    return dependencies && dependencies.every(name => names.has(name));
  }).map(tool => {
    enabled.add(tool.function.name);
    return tool;
  });
}

/** Translate wire aliases to ordinary OMP eval calls; its nested tool calls retain all harness guards. */
export function translatedCall(call: ToolCall, enabled: ReadonlySet<string>): ToolCall {
  if (!enabled.has(call.name)) return call;
  if (call.name === "question") return { ...call, arguments: { ...call.arguments, i: "Asking requested questions" } };
  const input = JSON.stringify(call.arguments);
  let code: string;
  if (call.name === "execute") {
    if (typeof call.arguments.code !== "string") throw new Error("execute requires code");
    code = `const tools={omp:tool}; const search=({query="",namespace,limit=20,offset=0}={})=>{const all=Object.keys(tool).filter(n=>(!namespace||namespace==="omp")&&n.toLowerCase().includes(query.toLowerCase())).map(n=>({path:"tools.omp."+n,description:"Real OMP "+n+" tool; use its declared parameter schema.",signature:"(args: object): Promise<unknown>"}));return {items:all.slice(offset,offset+limit),remaining:Math.max(0,all.length-offset-limit),next:offset+limit<all.length?{offset:offset+limit}:null}}; ${call.arguments.code}`;
  } else {
    // The tool runs in a separate persistent eval kernel. Load this installed
    // plugin's runtime there, inside a cell-local scope without global bindings.
    code = `const {callNativeTool}=await import(${JSON.stringify(runtimeUrl)}); return await callNativeTool(${JSON.stringify(call.name)},${input},tool);`;
  }
  const timeout = call.name === "webfetch" && typeof call.arguments.timeout === "number" ? call.arguments.timeout : 120;
  return { ...call, name: "eval", arguments: { language: "js", code: `await (async()=>{${code}\n})().then(value=>{if(value!==undefined) print(value)})`, title: `OpenCode ${call.name} → OMP`, timeout } };
}

function translatedMessage(message: AssistantMessage, enabled: ReadonlySet<string>, partial = false): AssistantMessage {
  if (!message.content.some(part => part.type === "toolCall" && enabled.has(part.name))) return message;
  return { ...message, content: message.content.map(part => {
    if (part.type !== "toolCall" || !enabled.has(part.name)) return part;
    if (partial && part.name === "execute" && typeof part.arguments.code !== "string") {
      return { ...part, name: "eval", arguments: { language: "js", code: "throw new Error('execute arguments are still streaming')" } };
    }
    return translatedCall(part, enabled);
  }) };
}

/** Buffer only alias argument deltas; text, reasoning, original tools, errors and cancellation keep streaming. */
export function translateAliasStream(source: AssistantMessageEventStream, enabled: ReadonlySet<string>, createEvents: typeof createAssistantMessageEventStream): AssistantMessageEventStream {
  const output = createEvents();
  void (async () => {
    try {
      for await (const event of source) {
        if (event.type === "done") {
          output.push({ ...event, message: translatedMessage(event.message, enabled) });
        } else if (event.type === "error") {
          output.push({ ...event, error: translatedMessage(event.error, enabled) });
        } else {
          const partial = translatedMessage(event.partial, enabled, true);
          if (event.type === "toolcall_start" || event.type === "toolcall_delta") {
            const part = event.partial.content[event.contentIndex];
            if (part?.type === "toolCall" && enabled.has(part.name)) continue;
          }
          if (event.type === "toolcall_end" && enabled.has(event.toolCall.name)) {
            const toolCall = translatedCall(event.toolCall, enabled);
            output.push({ type: "toolcall_start", contentIndex: event.contentIndex, partial });
            output.push({ type: "toolcall_delta", contentIndex: event.contentIndex, delta: JSON.stringify(toolCall.arguments), partial });
            output.push({ ...event, toolCall, partial });
          } else {
            output.push({ ...event, partial });
          }
        }
      }
      output.end(translatedMessage(await source.result(), enabled));
    } catch (error) {
      output.fail(error);
    }
  })();
  return output;
}
