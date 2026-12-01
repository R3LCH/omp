import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, extname } from "node:path";

type ClipboardItem = { kind: "empty" } | { kind: "image" | "text"; path: string };

export function installClipboardInput(ctx: ExtensionContext, capture: () => Promise<ClipboardItem>): () => void {
  const previous = ctx.ui.getEditorComponent();
  let active = true;
  const factory: NonNullable<typeof previous> = (tui, theme, keybindings) => {
    const editor = previous ? previous(tui, theme, keybindings) : new CustomEditor(tui, theme, keybindings);
    let original = editor.onPasteImage;
    const paste = async (): Promise<boolean> => {
      if (!active) return original ? original.call(editor) : false;
      try {
        const item = await capture();
        if (item.kind === "empty") return false;
        const info = lstatSync(item.path);
        if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0
            || dirname(item.path) !== dirname(process.env.OMP_PRIVACY_CONTROL_SOCKET || "")) {
          throw new Error("Invalid native clipboard input");
        }
        if (item.kind === "image") {
          if (![".png", ".jpg", ".webp", ".gif"].includes(extname(item.path)) || !editor.onPasteImagePath) {
            throw new Error("Native image attachment unavailable");
          }
          await editor.onPasteImagePath(item.path);
        } else {
          ctx.ui.pasteToEditor(readFileSync(item.path, "utf8"));
        }
        return true;
      } catch {
        ctx.ui.notify("Clipboard input unavailable; desktop access remains isolated", "error");
        return false;
      }
    };
    // Preserve the framework's callback for restoration. Its normal async paste
    // barrier still queues Enter until onPasteImagePath has attached the image.
    Object.defineProperty(editor, "onPasteImage", {
      configurable: true,
      get: () => active ? paste : original,
      set: (handler: typeof original) => { original = handler; },
    });
    return editor;
  };
  ctx.ui.setEditorComponent(factory);
  return () => {
    active = false;
    if (ctx.ui.getEditorComponent() === factory) ctx.ui.setEditorComponent(previous);
  };
}
