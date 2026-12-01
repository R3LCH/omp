/// <reference path="../../tooling/node_modules/bun-types/index.d.ts" />
import type { FetchImpl } from "../../tooling/node_modules/@oh-my-pi/pi-ai/dist/types/types.d.ts";

/** Host loopback listeners are not reachable from the protected namespace. */
export function containedSessionProxy(environment: NodeJS.ProcessEnv = process.env,
  variable: "PI_PROXY" | "PI_PROXY_GOOGLE_ANTIGRAVITY" = "PI_PROXY"): string | undefined {
  if (environment.OMP_DEFAULT_BOUNDARY !== "v1") return undefined;
  const value = environment[variable];
  if (!value) throw new Error(`Protected OMP has no ${variable}; restart ordinary OMP from a host terminal; refusing host-proxy or direct fallback`);
  const proxy = new URL(value);
  if (proxy.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(proxy.hostname)
      || !proxy.port || Number(proxy.port) === 0 || proxy.username || proxy.password
      || proxy.pathname !== "/" || proxy.search || proxy.hash) {
    throw new Error("Protected OMP requires its loopback session proxy; refusing another route");
  }
  return proxy.href;
}

/** No egress probes, quota rotation or request replay in the contained route. */
export function throughSessionProxy(transport: FetchImpl, proxy: string): FetchImpl {
  return (input, init) => {
    const routed: RequestInit & { proxy: string } = { ...init, proxy };
    return transport(input, routed);
  };
}

/** SDK error formats carry HTTP failures, unlike local connection errors. */
export function providerErrorStatus(message: string): number | undefined {
  const status = /^(?:([45]\d\d)\b|Cloud Code Assist API error \(([45]\d\d)\):)/.exec(message);
  return status ? Number(status[1] ?? status[2]) : undefined;
}
