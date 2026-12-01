import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { audit, ROOT, sha256 } from "./inventory.ts";

export function install(home: string, model: string, root = ROOT): string[] {
  if (!model.includes("/") || /[\s\x00-\x1f]/.test(model)) throw Error("Select an available authorized provider/model; no account configuration is exported");
  const files = audit(root).filter(file => file.startsWith("agent/") && !file.includes("/tests/") && !file.startsWith("agent/tooling/") && file !== "agent/tsconfig.json");
  const destination = join(resolve(home), ".omp", "agent");
  const deps = join(root, "agent/tooling/node_modules");
  if (!existsSync(join(deps, "@oh-my-pi/pi-coding-agent/dist/cli.js"))) throw Error("Install locked tooling dependencies first");
  // Preflight every destination before mutation; never merge somebody else's config.
  const planned = files.map(file => ({ source: join(root, file), target: join(destination, file.slice(6)) }));
  const roster = join(destination, "roster.jsonc");
  const dependencyTarget = join(destination, "tooling/node_modules");
  for (const { source, target } of planned) {
    if (existsSync(target) && (!lstatSync(target).isFile() || sha256(source) !== sha256(target))) throw Error(`Existing file differs; explicit operator migration required: ${target}`);
    for (let parent = dirname(target); parent !== dirname(home) && parent !== dirname(parent); parent = dirname(parent)) {
      if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw Error(`Symlinked installation parent refused: ${parent}`);
    }
  }
  const rosterValue = {
    difficulty: ["trivial", "easy", "moderate", "hard", "extreme"], models: { [model]: { min: "minimal", max: "max" } },
    roles: { default: [{ upTo: "extreme", model, effort: "medium", fallback: [] }] }, agents: {},
    defaults: { role: "default", difficulty: "moderate" }, effortHints: { lo: "easy", med: "moderate", hi: "hard" },
    hierarchy: { mode: "advise", directSpawnLimit: 4, mainMaySpawn: ["scout", "researcher", "architect"] },
    failover: { enabled: false, chains: {} },
  };
  const rosterBytes = JSON.stringify(rosterValue, null, 2) + "\n";
  if (existsSync(roster) && readFileSync(roster, "utf8") !== rosterBytes) throw Error("Existing roster differs; no overwrite");
  if (existsSync(dependencyTarget) && realpathSync(dependencyTarget) !== realpathSync(deps)) throw Error("Existing tooling directory differs; no overwrite");
  for (const { source, target } of planned) { mkdirSync(dirname(target), { recursive: true, mode: 0o700 }); if (!existsSync(target)) cpSync(source, target, { errorOnExist: true, force: false }); }
  mkdirSync(dirname(dependencyTarget), { recursive: true, mode: 0o700 });
  if (!existsSync(dependencyTarget)) symlinkSync(deps, dependencyTarget, "dir");
  if (!existsSync(roster)) writeFileSync(roster, rosterBytes, { flag: "wx", mode: 0o600 });
  return planned.map(item => item.target);
}
if (import.meta.main) {
  const args = process.argv.slice(2), modelAt = args.indexOf("--model"), homeAt = args.indexOf("--home");
  if (modelAt < 0 || !args[modelAt + 1]) throw Error("Usage: bun run setup --model provider/model [--home /absolute/clean-home]");
  const home = homeAt >= 0 ? args[homeAt + 1] : homedir();
  if (!home || !home.startsWith("/")) throw Error("Absolute installation home required");
  const installed = install(home, args[modelAt + 1]);
  console.log(JSON.stringify({ installedFiles: installed.length, privateInputsExported: false, browserPolicyChanged: false, restartRequired: true }, null, 2));
}
