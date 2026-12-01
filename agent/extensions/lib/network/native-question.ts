import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export function registerNativeQuestion(pi: ExtensionAPI) {
  const option = pi.arktype({ label: "string", description: "string" });
  const question = pi.arktype({ question: "string", header: "string", options: option.array(), "multiple?": "boolean" });
  const input = pi.arktype({ questions: question.array() });
  pi.registerTool({
    name: "question",
    label: "Question",
    description: "Ask questions using OMP's actual interactive dialog, supporting multiple selections and custom answers. Requires an interactive OMP session.",
    parameters: input,
    defaultInactive: true,
    loadMode: "essential",
    approval: "read",
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI || !ctx.ui.askDialog) throw new Error("Questions require an interactive OMP session");
      const args = input.assert(params);
      const result = await ctx.ui.askDialog(args.questions.map((item, index) => ({ id: String(index), question: item.question, header: item.header, options: item.options, multi: item.multiple })), { signal });
      if (!result) throw new DOMException("Question cancelled", "AbortError");
      const answer = result.kind === "chat" ? { status: "discussion_requested" } : { answers: result.results.map(item => ({ question: item.question, selected: item.selectedOptions, custom: item.customInput, note: item.note })) };
      return { content: [{ type: "text", text: JSON.stringify(answer) }], details: answer };
    },
  });
}
