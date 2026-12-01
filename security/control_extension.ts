import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { clearInterval, setInterval } from "node:timers";
import { installRequestPolicy } from "./request_policy";
import { installClipboardInput } from "./native_input";

type GateState = "BLOCKED" | "TRIPPED" | "ARMED";
type GateStatus = { state: GateState; reason: string };
type Action = "status" | "arm" | "trip";

function request(action: Action | "routes" | "clipboard"): Promise<Record<string, unknown>> {
  const path = process.env.OMP_PRIVACY_CONTROL_SOCKET;
  if (!path) return Promise.reject(new Error("Privacy session control unavailable"));
  try {
    const info = lstatSync(path);
    if (!info.isSocket() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      return Promise.reject(new Error("Invalid private operator socket"));
    }
  } catch {
    return Promise.reject(new Error("Privacy session control unavailable"));
  }
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
  const socket = createConnection({ path });
  let body = "";
  let settled = false;
  const finish = (value?: Record<string, unknown>) => {
    if (settled) return;
    settled = true;
    socket.destroy();
    if (value) resolve(value);
    else reject(new Error("Privacy operator request refused or unavailable"));
  };
  socket.setEncoding("utf8");
  socket.setTimeout(action === "arm" ? 65_000 : action === "clipboard" ? 12_000 : 5_000, () => finish());
  socket.once("connect", () => socket.end(`${action}\n`));
  socket.once("error", () => finish());
  socket.once("close", () => finish());
  socket.on("data", (data: string) => {
    body += data;
    if (body.length > 2048) return finish();
    const end = body.indexOf("\n");
    if (end < 0) return;
    try {
      const value = JSON.parse(body.slice(0, end));
      if (!value || value.ok !== true) return finish();
      finish(value);
    } catch { finish(); }
  });
  return promise;
}

async function control(action: Action): Promise<GateStatus> {
  const value = await request(action);
  if (!["BLOCKED", "TRIPPED", "ARMED"].includes(String(value.state))
      || typeof value.reason !== "string" || !/^[a-z-]{1,64}$/.test(value.reason)) {
    throw new Error("Invalid privacy state");
  }
  return { state: value.state as GateState, reason: value.reason };
}

export default function privacyControl(pi: ExtensionAPI) {
  if (process.env.OMP_DEFAULT_BOUNDARY !== "v1" || !process.env.OMP_PRIVACY_CONTROL_SOCKET) return;
  let timer: NodeJS.Timeout | undefined;
  let context: ExtensionContext | undefined;
  let polling = false;
  let checking = false;
  let stopped = false;
  let restoreInput: (() => void) | undefined;
  const restoreFetch = installRequestPolicy({
    status: () => control("status"),
    routeToken: async () => {
      const value = await request("routes");
      if (typeof value.token !== "string" || !/^[a-f0-9]{64}$/.test(value.token)) {
        throw new Error("Native routing capability unavailable");
      }
      return value.token;
    },
    blocked: message => context?.ui.notify(message, "warning"),
  });

  const display = (ctx: ExtensionContext, status?: GateStatus) => {
    ctx.ui.setStatus("privacy", `privacy: ${status?.state ?? "UNAVAILABLE"}${checking ? " (checking exit)" : ""}`);
  };
  const refresh = async () => {
    if (polling || stopped || !context) return;
    polling = true;
    try {
      const status = await control("status");
      if (!stopped && context) display(context, status);
    } catch {
      if (!stopped && context) display(context);
    } finally { polling = false; }
  };

  pi.registerCommand("privacy", {
    description: "Privacy admission: /privacy status, /privacy arm, /privacy trip",
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase() || "status";
      if (action !== "status" && action !== "arm" && action !== "trip") {
        ctx.ui.notify("Use /privacy status, /privacy arm, or /privacy trip", "info");
        return;
      }
      if (action !== "status" && (ctx.mode !== "tui" || !ctx.hasUI
          || !process.stdin.isTTY || !process.stdout.isTTY)) {
        ctx.ui.notify("Privacy control requires the primary interactive operator terminal", "error");
        return;
      }
      checking = action === "arm";
      if (checking) ctx.ui.setStatus("privacy", "privacy: checking approved exit");
      try {
        const status = await control(action);
        checking = false;
        display(ctx, status);
        ctx.ui.notify(`Privacy: ${status.state} (${status.reason})`, status.state === "ARMED" || action !== "arm" ? "info" : "warning");
      } catch {
        checking = false;
        display(ctx);
        ctx.ui.notify("Privacy control unavailable or refused; no automatic arm. Use /privacy status", "error");
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    stopped = false;
    clearInterval(timer);
    await refresh();
    restoreInput?.();
    if (ctx.mode === "tui" && ctx.hasUI && process.stdin.isTTY && process.stdout.isTTY) {
      restoreInput = installClipboardInput(ctx, async () => {
        const value = await request("clipboard");
        if (value.kind === "empty") return { kind: "empty" };
        if ((value.kind !== "image" && value.kind !== "text") || typeof value.path !== "string") {
          throw new Error("Invalid clipboard input");
        }
        return { kind: value.kind, path: value.path };
      });
    }
    timer = setInterval(() => { void refresh(); }, 3_000);
    timer.unref();
  });
  pi.on("session_shutdown", async () => {
    stopped = true;
    restoreInput?.();
    restoreInput = undefined;
    restoreFetch();
    clearInterval(timer);
    timer = undefined;
    context = undefined;
  });
}
