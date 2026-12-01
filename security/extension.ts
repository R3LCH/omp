import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, readlinkSync, readdirSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";

function protectedNamespace(): boolean {
  try {
    const parent = process.env.OMP_PRIVACY_HOST_NETNS;
    return !!parent && readlinkSync("/proc/self/ns/net") !== parent && readdirSync("/sys").length === 0 && Object.keys(networkInterfaces()).every(name => name === "lo");
  } catch { return false; }
}

function claudeHost(host: string): boolean {
  host = host.toLowerCase().replace(/\.$/, "");
  return host === "claude.ai" || host.endsWith(".claude.ai") || host === "claude.com" || host.endsWith(".claude.com") || host === "anthropic.com" || host.endsWith(".anthropic.com");
}

export default function (pi: ExtensionAPI) {
  if (protectedNamespace()) return;
  const message = "Claude privacy: use omp-claude-privacy run. Unprotected Anthropic requests and login are blocked; other OMP providers are unchanged.";
  const state = globalThis as typeof globalThis & { __ompClaudePrivacyGuard?: boolean };
  if (!state.__ompClaudePrivacyGuard) {
    state.__ompClaudePrivacyGuard = true;
    // Defense in depth for the normal native transport and OAuth fetch paths.
    process.env.PI_PROXY_ANTHROPIC = "http://127.0.0.1:9";
    const original = globalThis.fetch;
    globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (claudeHost(url.hostname)) return Promise.reject(new Error(message));
      return original(input, init);
    }, { preconnect: original.preconnect ? ((url: string | URL, options?: Parameters<typeof original.preconnect>[1]) => {
      if (claudeHost(new URL(url).hostname)) throw new Error(message);
      return original.preconnect(url, options);
    }) : original.preconnect });
    const directory = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "omp-claude-privacy");
    try {
      const install = JSON.parse(readFileSync(join(directory, "install.json"), "utf8"));
      if (typeof install.shims === "string") {
        process.env.PATH = install.shims + ":" + (process.env.PATH || "");
        process.env.BROWSER = join(install.shims, "xdg-open");
      }
    } catch {
      // Missing private installation metadata never enables an Anthropic request.
    }
  }
  pi.on("before_provider_request", (_event, context) => {
    if (context.model?.provider !== "anthropic") return;
    context.abort();
    context.ui.notify(message, "error");
  });
  pi.on("input", (event, context) => {
    if (/^\/login\s+(?:anthropic|claude)(?:\s|$)/i.test(event.text)) {
      context.ui.notify(message, "error");
      return { action: "handled" };
    }
  });
}
