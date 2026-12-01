import { expect, it } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "../../../../tooling/node_modules/@oh-my-pi/pi-ai";
import { executableAliases, translatedCall, translateAliasStream } from "../native-tool-aliases.ts";

const backendTools = ["eval", "read", "web_search", "todo"].map(name => ({ type: "function", function: { name, parameters: { type: "object" } } }));
const modelMessage: AssistantMessage = { role: "assistant", content: [], api: "openai-completions", provider: "opencode-free", model: "mimo-v2.6-flash-free", timestamp: 0, stopReason: "toolUse", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };

it("declares no alias when the real guarded dispatcher is absent", () => {
  expect(()=>executableAliases(backendTools.slice(1), new Set())).toThrow("actual OMP eval");
  const enabled = new Set<string>();
  const aliases = executableAliases(backendTools.slice(0, 2), enabled);
  expect(aliases.map(t => t.function.name)).toEqual(["read", "skill", "webfetch", "execute"]);
  expect(aliases.some(t => t.function.name === "edit" || t.function.name === "shell")).toBe(false);
});

it("executes a real backend read rather than returning a fabricated alias result", async () => {
  const call: ToolCall = { type: "toolCall", id: "original-id", name: "skill", arguments: { id: 'a\"; throw Error(\"injected\"); //' } };
  const translated = translatedCall(call, new Set(["skill"]));
  expect(translated.id).toBe("original-id");
  expect(translated.name).toBe("eval");
  const reads: unknown[] = [];
  const prints: unknown[] = [];
  const execute = new Function("tool", "print", `return (async()=>{${translated.arguments.code}})()`);
  await execute({ read: async (args: unknown) => { reads.push(args); return "actual backend output"; } }, (result: unknown) => prints.push(result));
  expect(reads).toEqual([{ i: "Loading requested skill", path: 'skill://a\"; throw Error(\"injected\"); //' }]);
  expect(prints).toEqual(["actual backend output"]);
});

it("streams ordinary text and returns executable alias calls with their original IDs", async () => {
  const source = createAssistantMessageEventStream();
  const output = translateAliasStream(source, new Set(["webfetch"]), createAssistantMessageEventStream);
  const call: ToolCall = { type: "toolCall", id: "alias-id", name: "webfetch", arguments: { url: "https://example.com/" } };
  const original: ToolCall = { type: "toolCall", id: "read-id", name: "read", arguments: { path: "fixture" } };
  const message = { ...modelMessage, content: [call, original] };
  source.push({ type: "text_delta", contentIndex: 0, delta: "kept", partial: modelMessage });
  source.push({ type: "toolcall_start", contentIndex: 0, partial: message });
  source.push({ type: "toolcall_delta", contentIndex: 0, delta: '{"url":', partial: message });
  source.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
  source.push({ type: "done", reason: "toolUse", message });
  source.end(message);
  const events = [];
  for await (const event of output) events.push(event);
  expect(events[0]).toMatchObject({ type: "text_delta", delta: "kept" });
  expect(events.filter(event => event.type === "toolcall_end")).toMatchObject([{ toolCall: { id: "alias-id", name: "eval", arguments: { language: "js" } } }]);
  const final = await output.result();
  expect(final.content[1]).toBe(original);
  expect(call.name).toBe("webfetch");
  expect(final.content[0]).toMatchObject({ id: "alias-id", name: "eval" });
});

it("propagates upstream stream failures to both iteration and result", async () => {
  const source = createAssistantMessageEventStream();
  const output = translateAliasStream(source, new Set(), createAssistantMessageEventStream);
  source.fail(new Error("upstream failed"));
  await expect(output.result()).rejects.toThrow("upstream failed");
  await expect((async () => { for await (const _event of output) {} })()).rejects.toThrow("upstream failed");
});

it("keeps arbitrary original OMP tools callable through native execute", async () => {
  const call: ToolCall = { type: "toolCall", id: "custom-call", name: "execute", arguments: { code: 'const found=search({query:"special"}); if(found.items[0].path!=="tools.omp.special") throw Error("Tool discovery lost"); return await tools.omp.special({value:42});' } };
  const translated = translatedCall(call, new Set(["execute"]));
  const seen: unknown[] = [];
  const prints: unknown[] = [];
  const execute = new Function("tool","print",`return (async()=>{${translated.arguments.code}})()`);
  await execute({special:async(args:unknown)=>{seen.push(args);return "real custom backend";}},(value:unknown)=>prints.push(value));
  expect(seen).toEqual([{value:42}]);
  expect(prints).toEqual(["real custom backend"]);
});

it("does not fail while native execute arguments are still streaming", async () => {
  const source=createAssistantMessageEventStream();
  const output=translateAliasStream(source,new Set(["execute"]),createAssistantMessageEventStream);
  const incomplete: ToolCall={type:"toolCall",id:"streamed",name:"execute",arguments:{}};
  source.push({type:"toolcall_start",contentIndex:0,partial:{...modelMessage,content:[incomplete]}});
  await Promise.resolve();
  const complete: ToolCall={...incomplete,arguments:{code:"return 42;"}};
  const message={...modelMessage,content:[complete]};
  source.push({type:"toolcall_end",contentIndex:0,toolCall:complete,partial:message});
  source.push({type:"done",reason:"toolUse",message});
  source.end(message);
  const result=await output.result();
  expect(result.content[0]).toMatchObject({id:"streamed",name:"eval"});
  const events=[];
  for await(const event of output) events.push(event);
  expect(events.some(event=>event.type==="toolcall_end")).toBe(true);
});
