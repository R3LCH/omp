import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { ProviderDefinition } from "@oh-my-pi/pi-ai";
import { RotatingFetch } from "./rotating-fetch.ts";
import { openWarp, traceEgress, markSpent, spentPrefixes, wireproxyExecutable } from "./warp-egress.ts";
import { RegionalFetch, installOAuthScope, originalFetch, scopedOAuth } from "./regional-fetch.ts";
import { adaptAntigravityPayload } from "./antigravity-context.ts";

/** Extends the installed host, never launches another coding client. */
export function installNativeNetwork(pi: ExtensionAPI, nativeGoogle: ProviderDefinition | undefined): RotatingFetch {
  if (!nativeGoogle?.login || !nativeGoogle.refreshToken) throw new Error("Installed OMP is missing its native Antigravity OAuth implementation");
  const login = nativeGoogle.login;
  const refresh = nativeGoogle.refreshToken;
  const freeProxy = Bun.env.PI_PROXY_OPENCODE_FREE || "http://127.0.0.1:10809";
  const googleProxy = Bun.env.PI_PROXY_GOOGLE_ANTIGRAVITY || "http://127.0.0.1:53129";
  const rotation = new RotatingFetch({
    async initial(signal) {
      return { proxy: freeProxy, ...await traceEgress(freeProxy, signal, false), async close() {} };
    },
    fresh: openWarp,
    spent: spentPrefixes,
    markSpent,
  });
  const google = new RegionalFetch(googleProxy);
  const releaseGoogle = installOAuthScope(google.nativeTransport);
  pi.on("before_provider_request", (event, context) => {
    if (context.model?.provider !== "google-antigravity") return;
    return adaptAntigravityPayload(event.payload).payload;
  });
  pi.registerProvider("google-antigravity", {
    oauth: {
      name: "Google Antigravity — Gemini subscription",
      async login(callbacks) {
        const fetcher = google.wrap(callbacks.fetch ?? originalFetch);
        return scopedOAuth(fetcher, () => login({ ...callbacks, fetch: fetcher }));
      },
      async refreshToken(credentials, signal?: AbortSignal) {
        return scopedOAuth(google.transport, () => refresh(credentials, signal));
      },
      getApiKey(credentials) {
        return JSON.stringify({ token: credentials.access, projectId: credentials.projectId, expiresAt: credentials.expires,
          refreshToken: credentials.refresh, email: credentials.email, accountId: credentials.accountId });
      },
    },
  });
  pi.registerCommand("network", {
    description: "OMP provider-only egress: status | rotate | google (reachability only)",
    async handler(args, ctx) {
      try {
        const action = args.trim() || "status";
        if (action === "rotate") {
          const status = await rotation.rotate();
          ctx.ui.notify(`Public egress changed: ${status.prefix} (${status.country}). Existing streams retained.`, "info");
        } else if (action === "status") {
          const dependency = await Bun.file(wireproxyExecutable).exists();
          ctx.ui.notify(JSON.stringify({ free: rotation.status(), wireproxyInstalled: dependency, google: google.status(), subscriptionAccess: "only established by a successful authenticated model request" }, null, 2), "info");
        } else if (action === "google") {
          const response = await google.transport("https://daily-cloudcode-pa.googleapis.com/", { signal: AbortSignal.timeout(15_000) });
          await response.body?.cancel();
          ctx.ui.notify(`Antigravity route HTTP ${response.status}; unauthenticated reachability only, not subscription/model access.`, "info");
        } else throw new Error("Usage: /network status | rotate | google");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
  pi.on("session_shutdown", async () => {
    releaseGoogle();
    await Promise.all([rotation.close(), google.close()]);
  });
  return rotation;
}
