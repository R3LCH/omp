import { expect, test } from "bun:test";

test("Colleague bootstrap accepts explicit countries but refuses unapproved exits and changed reviews", async () => {
  const child = Bun.spawn(["python3", "-B", "tests/portable_scenarios.py"], { cwd: import.meta.dir + "/..", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (status !== 0) throw Error(stderr || stdout);
  expect(stdout).toContain("unknown exits and changed countries denied");
}, 10_000);
