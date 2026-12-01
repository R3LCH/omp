import { test } from "bun:test";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const cases = [
  ["recovery", "Technical recovery admits new traffic only after approved verification; initial and manual blocks persist"],
  ["observations", "Failed empty and unapproved recovery observations keep real upstream traffic closed"],
  ["manual-race", "Manual trip wins over held recovery and an older queued arm without replay"],
  ["stale-check", "Stale armed-check outcomes cannot turn an operator trip into automatic recovery"],
  ["persistence", "Failed recovery state persistence stays closed and disables further automatic attempts"],
  ["cancellation", "Cancelled recovery cannot rearm from a late successful witness"],
  ["no-queue", "Requests arriving during recovery are rejected instead of queued for later forwarding"],
  ["legacy-drift", "Candidate retains existing live stream drift cutoff and explicit manual recovery"],
  ["legacy-loss", "Candidate retains existing live transport-loss cutoff"],
  ["legacy-cancellation", "Candidate retains per-client cancellation isolation"],
  ["legacy-persistence", "Candidate retains fail-closed initial state persistence"],
  ["legacy-stale-dns", "Candidate retains stale DNS rejection after trip"],
  ["legacy-slow-probe", "Candidate retains slow successful witness behavior"],
  ["legacy-destinations", "Candidate retains IPv6 private destination and unapproved exit rejection"],
  ["legacy-approved-set", "Candidate retains transitions within the closed approved pair without admitting new exits"],
] as const;

for (const [scenario, name] of cases) {
  test(name, async () => {
    const child = Bun.spawn(["python3", "-B", "tests/recovery_scenarios.py", scenario], {
      cwd: root, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [status, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (status !== 0) throw new Error(`Scenario ${scenario} exited ${status}\n${stdout}\n${stderr}`);
    if (stdout.trim()) console.log(stdout.trim());
  }, 15_000);
}
