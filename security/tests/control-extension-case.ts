import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import activate from "../control_extension.ts";

function request(command: string) {
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
  const socket = createConnection({ path: process.env.OMP_PRIVACY_CONTROL_SOCKET! });
  let text = "";
  socket.setEncoding("utf8");
  socket.setTimeout(5_000, () => socket.destroy(new Error("Broker response timed out")));
  socket.once("connect", () => socket.end(`${command}\n`));
  socket.once("error", reject);
  socket.on("data", chunk => {
    text += chunk;
    if (!text.includes("\n")) return;
    socket.destroy();
    resolve(JSON.parse(text.split("\n", 1)[0]!));
  });
  return promise;
}

if (process.argv.includes("--foreign-exec")) {
  const denied = await request("arm");
  assert.equal(denied.ok, false, "Registered PID must not retain authority after executing a foreign binary");
  assert.equal((await request("status")).state, "TRIPPED");
  console.log(JSON.stringify({ foreignExecArmDenied: true }));
} else {
  const token = process.env.OMP_PRIVACY_REGISTER_TOKEN!;
  delete process.env.OMP_PRIVACY_REGISTER_TOKEN;
  assert.equal((await request(`register ${token}`)).ok, true);
  const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
  const events = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const notifications: string[] = [];
  let status = "";
  const context = {
    mode: "rpc", hasUI: false,
    ui: {
      notify(text: string) { notifications.push(text); },
      setStatus(_key: string, text: string) { status = text; },
    },
  } as unknown as ExtensionCommandContext;
  activate({
    registerCommand(name: string, value: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
      commands.set(name, value.handler);
    },
    on(name: string, handler: (event: never, ctx: ExtensionContext) => unknown) { events.set(name, handler); },
  } as unknown as ExtensionAPI);
  const command = commands.get("privacy");
  assert.ok(command);
  await command("arm", context);
  assert.ok(notifications.some(text => text.includes("interactive operator terminal")));
  assert.equal((await request("status")).state, "TRIPPED");
  await command("status", context);
  assert.ok(status.includes("TRIPPED"));
  await events.get("session_shutdown")!({} as never, context);
  console.log(JSON.stringify({ headlessArmDenied: true }));
}
