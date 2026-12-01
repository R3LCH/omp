import { existsSync } from "node:fs";
import { join } from "node:path";
import { audit, ROOT } from "./inventory.ts";
const files = audit();
const required = ["typescript/lib/typescript.js", "saxes/saxes.js", "ignore/index.js", "@oh-my-pi/omptype/src/zod.ts", "@oh-my-pi/pi-coding-agent/dist/cli.js"];
const missing = required.filter(path => !existsSync(join(ROOT, "agent/tooling/node_modules", path)));
if (missing.length) throw Error(`Missing pinned dependencies: ${missing.join(", ")}`);
const extension = await import("../agent/extensions/harness-reliability.ts");
if (typeof extension.default !== "function") throw Error("Real harness entry missing");
const catalog = Bun.YAML.parse(await Bun.file(new URL("../agent/extensions/lib/network/free-models.yml", import.meta.url)).text()) as { providers: { "opencode-free": { models: { id: string }[] } } };
console.log(JSON.stringify({ filesAudited: files.length, harnessEntryResolved: true,
  integrationsIncluded: ["opencode-free", "native-question", "native-tool-aliases", "google-antigravity-oauth", "provider-network", "warp-egress"],
  freeModelCatalog: catalog.providers["opencode-free"].models.map(model => model.id),
  privateInputsExported: false, browserSecurityInstalled: false, nativeHostVerified: false,
  requiredHost: "OMP 18.20.3 compatible ExtensionAPI/AgentRegistry; native shared budgets require costGate", missing: [] }, null, 2));
