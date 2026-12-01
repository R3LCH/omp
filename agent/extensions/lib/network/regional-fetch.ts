import { AsyncLocalStorage } from "node:async_hooks";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { GATE_HOSTS, startRegionalRelay, type RegionalRelay } from "./regional-relay.ts";

const OAUTH_HOSTS = new Set(["accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com", "openidconnect.googleapis.com"]);
// Public native OAuth application id, also present in OMP's Antigravity auth policy.
const ANTIGRAVITY_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";

function isAntigravityToken(url: URL, body: unknown): boolean {
  if (url.hostname !== "oauth2.googleapis.com" || url.pathname !== "/token") return false;
  if (typeof body !== "string" && !(body instanceof URLSearchParams)) return false;
  const parameters = typeof body === "string" ? new URLSearchParams(body) : body;
  return parameters.get("client_id") === ANTIGRAVITY_CLIENT_ID;
}
const scope = new AsyncLocalStorage<FetchImpl>();
export const originalFetch: FetchImpl = globalThis.fetch;
const nativeRoutes = new Set<FetchImpl>();
let nativeRoute: FetchImpl | undefined;
let installed = false;

/** Native post-exchange hooks use async scope; native discovery/inference carries Antigravity's exact UA. */
export function installOAuthScope(fetcher: FetchImpl): () => void {
  nativeRoutes.add(fetcher);
  nativeRoute = fetcher;
  if (!installed) {
    installed = true;
    const wrapped: FetchImpl = (input, init) => (scope.getStore() ?? nativeRoute ?? originalFetch)(input, init);
    wrapped.preconnect = originalFetch.preconnect;
    globalThis.fetch = wrapped as typeof fetch;
  }
  return () => {
    nativeRoutes.delete(fetcher);
    nativeRoute = undefined;
    for (const route of nativeRoutes) nativeRoute = route;
  };
}

export function scopedOAuth<T>(fetcher: FetchImpl, work: () => Promise<T>): Promise<T> {
  return scope.run(fetcher, work);
}

export function isRegionalRefusal(status: number, message: string): boolean {
  return (status === 400 || status === 403) && /(?:user\s+)?location\s+is\s+not\s+supported|unsupported[_ -](?:location|region)|(?:country|region)\s+(?:is\s+)?not\s+(?:supported|available|eligible)/i.test(message);
}

/** Mirror the upstream client's regional eligibility patch, not a subscription entitlement. */
export function adaptEligibility(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const payload = value as Record<string, unknown>;
  const output = { ...payload };
  if (Array.isArray(payload.ineligibleTiers)) {
    output.ineligibleTiers = payload.ineligibleTiers.filter(tier => {
      if (!tier || typeof tier !== "object") return true;
      const message = String(tier.reasonMessage ?? tier.reasonCode ?? "");
      return !/location|region|country/i.test(message);
    });
  }
  // Native provisioning checks currentTier. Preserve the real paid tier instead of enrolling a paid account into free-tier.
  if (!payload.currentTier && payload.paidTier && typeof payload.paidTier === "object") output.currentTier = payload.paidTier;
  return output;
}

export class RegionalFetch {
  private relay?: Promise<RegionalRelay>;
  private useRelay = false;
  private closed = false;
  readonly transport: FetchImpl;
  readonly nativeTransport: FetchImpl;
  private readonly oauthTokens = new Map<string, number>();

  constructor(readonly proxy: string, raw: FetchImpl = originalFetch) {
    const parsed = new URL(proxy);
    if (!new Set(["http:", "https:"]).has(parsed.protocol)) throw new Error("Google route must be an HTTP CONNECT proxy");
    this.transport = this.wrap(raw);
    this.nativeTransport = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      return this.isNativeRequest(url, input, init) ? this.transport(input, init) : raw(input, init);
    };
  }

  status() { return { route: this.useRelay ? "public-dns-sni-relay" : "configured-connect-proxy", closed: this.closed }; }

  private isNativeRequest(url: URL, input: string | URL | Request, init?: RequestInit): boolean {
    if (url.protocol !== "https:") return false;
    if (isAntigravityToken(url, init?.body)) return true;
    const userinfo = (url.hostname === "www.googleapis.com" && url.pathname === "/oauth2/v1/userinfo")
      || (url.hostname === "openidconnect.googleapis.com" && url.pathname === "/v1/userinfo");
    if (!GATE_HOSTS.has(url.hostname) && !userinfo) return false;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (GATE_HOSTS.has(url.hostname)) return /^antigravity\//i.test(headers.get("User-Agent") ?? "");
    const authorization = headers.get("Authorization") ?? "";
    if (!/^Bearer /i.test(authorization)) return false;
    const token = authorization.slice(7);
    const expires = this.oauthTokens.get(token);
    if (expires !== undefined && expires > Date.now()) return true;
    this.oauthTokens.delete(token);
    return false;
  }

  wrap(transport: FetchImpl): FetchImpl {
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.protocol !== "https:" || (!GATE_HOSTS.has(url.hostname) && !OAUTH_HOSTS.has(url.hostname))) return transport(input, init);
      if (this.closed) throw new Error("Antigravity regional route is closed");
      const usingRelay = this.useRelay && GATE_HOSTS.has(url.hostname);
      const proxy = usingRelay ? (await this.getRelay()).proxy : this.proxy;
      const request: RequestInit & { proxy: string } = { ...init, proxy };
      let response = await transport(input, request);
      if (GATE_HOSTS.has(url.hostname) && (response.status === 400 || response.status === 403)) {
        const text = await response.text();
        const replayable = !(input instanceof Request) && (init?.body === undefined || typeof init.body === "string");
        if (!usingRelay && replayable && isRegionalRefusal(response.status, text)) {
          init?.signal?.throwIfAborted();
          const relayed: RequestInit & { proxy: string } = { ...init, proxy: (await this.getRelay()).proxy };
          response = await transport(input, relayed);
          if (response.ok) this.useRelay = true;
        } else return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      if (response.ok && isAntigravityToken(url, init?.body)) {
        const credential = await response.clone().json() as { access_token?: unknown; expires_in?: unknown };
        if (typeof credential.access_token === "string" && credential.access_token) {
          const now = Date.now();
          for (const [token, expires] of this.oauthTokens) if (expires <= now) this.oauthTokens.delete(token);
          const seconds = Number(credential.expires_in);
          this.oauthTokens.set(credential.access_token, now + (Number.isFinite(seconds) && seconds > 0 ? seconds : 300) * 1000);
        }
      }
      if (response.ok && GATE_HOSTS.has(url.hostname) && url.pathname.endsWith(":loadCodeAssist")) {
        const payload = adaptEligibility(await response.json());
        const headers = new Headers(response.headers);
        headers.delete("Content-Length"); headers.delete("Content-Encoding");
        return new Response(JSON.stringify(payload), { status: response.status, headers });
      }
      return response;
    };
  }

  private async getRelay() {
    if (this.closed) throw new Error("Antigravity regional route is closed");
    this.relay ??= startRegionalRelay().catch(error => { this.relay = undefined; throw error; });
    return this.relay;
  }

  async close() {
    this.closed = true;
    this.oauthTokens.clear();
    if (this.relay) await (await this.relay).close();
  }
}
