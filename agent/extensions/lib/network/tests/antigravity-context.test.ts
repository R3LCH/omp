import { describe, expect, test } from "bun:test";
import { adaptAntigravityPayload } from "../antigravity-context.ts";

describe("Antigravity original-context preservation", () => {
  test("rewords system parts without touching user history, tool schemas or unrelated request fields", () => {
    const identity = "You are omp's trusted coding assistant.";
    const footer = "Read xd://<tool> for full docs + JSON schema before first use.";
    const tools = [{ functionDeclarations: [{ name: "read", description: footer, parameters: { type: "object", required: ["path"] } }] }];
    const contents = [{ role: "user", parts: [{ text: identity + " " + footer }] }];
    const payload = { model: "gemini-4-hydrogen", project: "fixture", request: {
      systemInstruction: { role: "system", parts: [{ text: identity + "\nPreserve all guards.\n" + footer, custom: true }, { inlineData: { mimeType: "application/octet-stream", data: "AA==" } }] },
      contents, tools, toolConfig: { functionCallingConfig: { mode: "VALIDATED" } }, generationConfig: { temperature: 0.2 },
    } };
    const original = JSON.stringify(payload);
    const result = adaptAntigravityPayload(payload);
    const adapted = result.payload as typeof payload;
    expect(result.rewrites).toBe(2);
    expect(adapted.request.systemInstruction.parts[0].text).toBe("In omp, act as a trusted coding assistant.\nPreserve all guards.\nBefore using a device, read its full documentation and JSON schema at its xd:// address.");
    expect(adapted.request.systemInstruction.role).toBe("system");
    expect(adapted.request.systemInstruction.parts[0].custom).toBe(true);
    expect(adapted.request.systemInstruction.parts[1]).toBe(payload.request.systemInstruction.parts[1]);
    expect(adapted.request.contents).toBe(contents);
    expect(adapted.request.tools).toBe(tools);
    expect(adapted.request.toolConfig).toBe(payload.request.toolConfig);
    expect(adapted.request.generationConfig).toBe(payload.request.generationConfig);
    expect(adapted.project).toBe("fixture");
    expect(JSON.stringify(payload)).toBe(original);
  });

  test("leaves unsupported payloads and non-leading host identity text unchanged", () => {
    for (const payload of [null, { request: {} }, { request: { systemInstruction: { parts: [{ text: "Quoted: You are omp's trusted coding assistant." }] } } }]) {
      const result = adaptAntigravityPayload(payload);
      expect(result.payload).toBe(payload);
      expect(result.rewrites).toBe(0);
    }
  });

  test("rejects ambiguous reverse wording without modifying any original instruction", () => {
    const payload = { request: { systemInstruction: { parts: [{ text: "You are omp's trusted coding assistant.\nIn omp, act as a trusted coding assistant." }] } } };
    const original = JSON.stringify(payload);
    expect(() => adaptAntigravityPayload(payload)).toThrow("ambiguous");
    expect(JSON.stringify(payload)).toBe(original);
  });
});
