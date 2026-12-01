import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { audit, ROOT, manifest } from "../scripts/inventory.ts";
import { install } from "../scripts/setup.ts";
const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function home() { const path = mkdtempSync(join(tmpdir(), "omp-colleague-")); temporary.push(path); return path; }
function copyExport() {
  const root = home();
  for (const file of manifest().files) { const target = join(root, file); mkdirSync(dirname(target), { recursive: true }); cpSync(join(ROOT, file), target); }
  return root;
}
test("Clean-home installation installs the complete dependency-resolved harness", async () => {
  const target = home(); install(target, "example/model");
  const agent = join(target, ".omp/agent");
  expect(existsSync(join(agent, "extensions/harness-reliability.ts"))).toBe(true);
  const entry = await import(join(agent, "extensions/harness-reliability.ts"));
  const tools: string[] = [], commands: string[] = [], labels: string[] = [];
  const z = await import("../agent/tooling/node_modules/@oh-my-pi/omptype/src/zod.ts");
  entry.default({ zod: z, pi: { getAgentDir: () => agent }, setLabel: (label: string) => labels.push(label), on() {}, registerTool: (tool: { name: string }) => tools.push(tool.name), registerCommand: (name: string) => commands.push(name) });
  expect(tools).toContain("harness"); expect(commands).toContain("harness"); expect(labels).toContain("Harness reliability");
  const roster = JSON.parse(readFileSync(join(agent, "roster.jsonc"), "utf8"));
  expect(roster.roles.default[0].model).toBe("example/model");
});
test("Publication audit rejects private runtime skills and browser data", () => {
  for (const file of ["agent/auth.json", "agent/history.db", "agent/skills/private.txt", "browser-profiles/zen/prefs.js", "agent/reliability/tasks.sqlite"]) {
    const root = copyExport(), target = join(root, file); mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, "private fixture");
    expect(() => audit(root)).toThrow();
  }
});
test("Publication audit rejects symlinks", () => {
  const root = copyExport(); symlinkSync(join(root, "package.json"), join(root, "private-link")); expect(() => audit(root)).toThrow("symlink");
});
test("Installation refuses changed existing files", () => {
  const target = home(), file = join(target, ".omp/agent/extensions/harness-reliability.ts"); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "operator-owned bytes");
  expect(() => install(target, "example/model")).toThrow("differs"); expect(readFileSync(file, "utf8")).toBe("operator-owned bytes");
  expect(existsSync(join(target, ".omp/agent/roster.jsonc"))).toBe(false);
});
test("Setup never installs owner accounts browser profiles or skills", () => {
  const target = home(); install(target, "example/model");
  for (const path of ["auth.json", "config.yml", "models.yml", "skills", "sessions", "reliability", "history.db", "blobs"]) expect(existsSync(join(target, ".omp/agent", path))).toBe(false);
  expect(existsSync(join(target, ".mozilla"))).toBe(false);
  expect(existsSync(join(target, ".config/omp-claude-privacy"))).toBe(false);
});
