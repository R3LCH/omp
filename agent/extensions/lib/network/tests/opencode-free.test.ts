import { describe, expect, it } from "bun:test";
import { streamSimple, createAssistantMessageEventStream, type Context, type Model } from "../../../../tooling/node_modules/@oh-my-pi/pi-ai";
const { buildModel } = await import(new URL("../../../../tooling/node_modules/@oh-my-pi/pi-catalog/src/build.ts", import.meta.url).href) as typeof import("../../../../tooling/node_modules/@oh-my-pi/pi-catalog/dist/types/build.d.ts");
import { createFreeStream, FREE_API, nativeSessionId } from "../opencode-free-adapter.ts";

function model(): Model<typeof FREE_API> {
  return buildModel({provider:"opencode-free",id:"big-pickle",name:"Big Pickle",api:FREE_API,baseUrl:"https://opencode.ai/inference/openai/v1",reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:200000,maxTokens:32000});
}
const context: Context = { systemPrompt:["Keep the original OMP instructions."],messages:[{role:"user",content:"Read the fixture.",timestamp:0}],tools:[{name:"read",description:"Read an actual file",parameters:{type:"object",properties:{path:{type:"string"}},required:["path"],additionalProperties:false}}] };
function sse() {
  return new Response('data: {"id":"test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{"Content-Type":"text/event-stream"}});
}

describe("OMP OpenCode free adapter",()=>{
  it("preserves a UUIDv7 conversation timestamp instead of inventing an older session",()=>{
    const now=Date.UTC(2026,10,25,12);
    const hex=now.toString(16).padStart(12,"0");
    const conversation=`${hex.slice(0,8)}-${hex.slice(8)}-7000-8000-000000000001`;
    const id=nativeSessionId(conversation,now+10000);
    expect(id).toMatch(/^ses_[0-9a-f]{9}ffe[0-9a-f]{14}$/);
    expect(nativeSessionId(conversation,now+90000)).toBe(id);
    expect(nativeSessionId(conversation.slice(0,-1)+"2",now)).not.toBe(id);
    const decoded=(~BigInt("0x"+id.slice(4,16)) & 0xffffffffffffn)>>12n;
    expect(decoded).toBe(BigInt(now)&0xfffffffffn);
    const fallback=nativeSessionId("unstructured session",now);
    expect((~BigInt("0x"+fallback.slice(4,16)) & 0xffffffffffffn)>>12n).toBe(BigInt(now)&0xfffffffffn);
  });
  it("refuses paid, unknown, and unrelated-provider models before a public request",()=>{
    const stream=createFreeStream("native {{MODEL}}",streamSimple,createAssistantMessageEventStream);
    expect(()=>stream({...model(),id:"paid-model"},context)).toThrow("restricted");
    expect(()=>stream({...model(),cost:{input:1,output:1,cacheRead:0,cacheWrite:0}},context)).toThrow("restricted");
    expect(()=>stream({...model(),provider:"opencode-zen"},context)).toThrow("restricted");
  });
  it("preserves real tools, original instructions, caller payload hooks and streamed output",async()=>{
    let sent:Record<string,unknown>|undefined;
    let requestHeaders:Headers|undefined;
    let hookInput:unknown;
    const fetchMock=async (_input:string|URL|Request,init?:RequestInit)=>{
      sent=JSON.parse(String(init?.body));
      requestHeaders=new Headers(init?.headers);
      return sse();
    };
    const events=[];
    const stream=createFreeStream("native {{MODEL}}\nWorking directory: /workspace\nWorkspace root folder: /",streamSimple,createAssistantMessageEventStream,()=>"/actual/session");
    const response=stream(model(),context,{sessionId:"original-omp-id",fetch:fetchMock as typeof fetch,headers:{"X-Custom":"kept"},onPayload(payload){hookInput=payload;return {...payload as object,temperature:0.25};}});
    for await(const event of response) events.push(event);
    const result=await response.result();
    expect(result.stopReason).toBe("stop");
    expect(result.content.some(part=>part.type==="text" && part.text==="answer")).toBe(true);
    expect(events.some(event=>event.type==="text_delta")).toBe(true);
    expect(requestHeaders?.get("authorization")).toBe("Bearer public");
    expect(requestHeaders?.get("X-Custom")).toBe("kept");
    expect(requestHeaders?.get("x-opencode-session")).toBe(requestHeaders?.get("x-session-affinity"));
    expect(sent?.temperature).toBe(0.25);
    if(!sent || typeof hookInput!=="object" || hookInput===null || !("messages" in hookInput) || !("tools" in hookInput)) throw Error("Missing request capture");
    const messages=sent.messages;
    expect(Array.isArray(messages)).toBe(true);
    if(!Array.isArray(messages) || !Array.isArray(hookInput.messages)) throw Error("Invalid captured messages");
    expect(messages[0].content).toContain("/actual/session");
    expect(messages.slice(1)).toEqual(hookInput.messages);
    expect(sent.tools).toEqual(hookInput.tools);
  });
  it("preserves caller cancellation instead of completing a pending request",async()=>{
    const controller=new AbortController();
    const started=Promise.withResolvers<void>();
    const fetchMock=async (_input:string|URL|Request,init?:RequestInit):Promise<Response>=>{
      started.resolve();
      const {promise,reject}=Promise.withResolvers<Response>();
      const abort=()=>reject(new DOMException("Aborted","AbortError"));
      if(init?.signal?.aborted) abort();
      else init?.signal?.addEventListener("abort",abort,{once:true});
      return await promise;
    };
    const strictContext: Context = {...context,tools:[...(context.tools??[]),{name:"eval",description:"Execute guarded JavaScript",parameters:{type:"object",properties:{language:{type:"string"},code:{type:"string"}},required:["language","code"]}}]};
    const response=createFreeStream("native {{MODEL}}",streamSimple,createAssistantMessageEventStream)({...model(),id:"mimo-v2.6-flash-free"},strictContext,{signal:controller.signal,fetch:fetchMock as typeof fetch,maxHttpAttempts:1});
    await started.promise;
    controller.abort();
    const result=await response.result();
    expect(result.stopReason).toBe("aborted");
  });
});
