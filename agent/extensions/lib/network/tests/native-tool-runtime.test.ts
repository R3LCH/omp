import { expect, it } from "bun:test";
import { callNativeTool } from "../native-tool-runtime.ts";

it.each(["missing\n", "alpha\nalpha\n"])("never mutates when exact replacement is absent or ambiguous: %s", async source => {
  let edits = 0;
  await expect(callNativeTool("edit", { path: "fixture", oldString: "alpha", newString: "beta" }, {
    read: async () => ({ text: source }),
    edit: async () => { edits++; return "unexpected mutation"; },
  })).rejects.toThrow();
  expect(edits).toBe(0);
});

it("refuses to overwrite a change made before the anchored snapshot", async () => {
  let rawReads = 0;
  let edits = 0;
  await expect(callNativeTool("edit", { path: "fixture", oldString: "alpha", newString: "beta" }, {
    read: async args => String(args.path).endsWith(":raw") ? { text: rawReads++ === 0 ? "alpha\n" : "concurrent work\n" } : { text: "[fixture#ABCD]\n1:concurrent work" },
    edit: async () => { edits++; return "would overwrite concurrent work"; },
  })).rejects.toThrow("File changed");
  expect(edits).toBe(0);
});

it("propagates a real edit guard refusal without a write fallback", async () => {
  const refusal = new Error("stale snapshot refused by actual backend");
  let writes = 0;
  await expect(callNativeTool("edit", { path: "fixture", oldString: "alpha", newString: "beta" }, {
    read: async args => ({ text: String(args.path).endsWith(":raw") ? "alpha\n" : "[fixture#ABCD]\n1:alpha" }),
    edit: async () => { throw refusal; },
    write: async () => { writes++; return "must not fall back"; },
  })).rejects.toBe(refusal);
  expect(writes).toBe(0);
});
