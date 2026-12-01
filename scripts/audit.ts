import { cpSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { audit, ROOT } from "./inventory.ts";
const files = audit();
if (!process.argv.includes("--scan")) throw Error("Publication requires the actual secret scan: bun run audit");
const temporary = mkdtempSync(join(tmpdir(), "omp-reviewed-source-"));
try {
  for (const file of files) { const target = join(temporary, file); mkdirSync(dirname(target), { recursive: true }); cpSync(join(ROOT, file), target, { dereference: false, errorOnExist: true, force: false }); }
  const child = Bun.spawn(["gitleaks", "dir", "--redact", "--verbose", "--no-banner", "--ignore-gitleaks-allow", temporary], { stdout: "inherit", stderr: "inherit" });
  const status = await child.exited;
  if (status !== 0) throw Error(`Mandatory secret scan failed (${status}); stop publication and repair source, never allowlist findings`);
  console.log(JSON.stringify({ auditedFiles: files.length, secretScan: "passed", privateInputsExported: false }, null, 2));
} finally { rmSync(temporary, { recursive: true, force: true }); }
