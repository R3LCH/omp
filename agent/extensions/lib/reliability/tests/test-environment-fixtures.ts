import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export interface FixtureService { child: ChildProcess; url: string; stop(): Promise<void> }

/** Caller issues and records the lease before entering this fixed foreground fixture. */
export async function service(startup: unknown, ignoreTerm = false): Promise<FixtureService> {
  assert.ok(startup !== null && typeof startup === "object" && "environment" in startup);
  const data = startup.environment;
  assert.ok(data !== null && typeof data === "object");
  const env = { ...process.env };
  for (const [key, value] of Object.entries(data)) { assert.equal(typeof value, "string"); env[key] = value; }
  assert.ok(env.OMP_HARNESS_TEST_ENV, "Ownership must be issued before service startup");
  const script = `${ignoreTerm ? 'process.on("SIGTERM", () => {});' : ''}
const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response("owned test service")});
process.stdout.write(server.url.href + "\\n"); process.stdout.end();`;
  const child = spawn(process.execPath, ["-e", script], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const closed = Promise.withResolvers<void>(), ready = Promise.withResolvers<string>();
  let stderr = "";
  child.stderr.on("data", bytes => { stderr = (stderr + String(bytes)).slice(-8192); });
  child.once("error", error => ready.reject(error));
  child.once("close", () => { closed.resolve(); ready.reject(new Error(`Service exited before readiness: ${stderr}`)); });
  const lines = createInterface({ input: child.stdout });
  lines.once("line", line => ready.resolve(line));
  const timer = setTimeout(() => ready.reject(new Error(`Service startup timed out: ${stderr}`)), 5000);
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.promise;
  };
  try {
    const url = new URL(await ready.promise);
    assert.equal(url.hostname, "127.0.0.1");
    assert.ok(Number(url.port) > 0);
    return { child, url: url.href, stop };
  } catch (error) { await stop(); throw error; }
  finally { clearTimeout(timer); lines.close(); }
}
