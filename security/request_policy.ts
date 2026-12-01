type GateStatus = { state: string; reason: string };

type PolicyAccess = {
  status(): Promise<GateStatus>;
  routeToken(): Promise<string>;
  blocked(message: string): void;
};

function claudeHost(host: string): boolean {
  host = host.toLowerCase().replace(/\.+$/, "");
  return ["anthropic.com", "claude.ai", "claude.com"].some(domain => host === domain || host.endsWith(`.${domain}`));
}

export function installRequestPolicy(access: PolicyAccess): () => void {
  const original = globalThis.fetch;
  let token: string | undefined;
  const proxy = () => {
    const value = new URL(process.env.HTTP_PROXY || "");
    if (value.protocol !== "http:" || value.hostname !== "127.0.0.1") {
      throw new Error("Native session proxy unavailable");
    }
    value.username = "";
    value.password = "";
    return value;
  };
  const wrapped = Object.assign(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.protocol !== "http:" && url.protocol !== "https:") return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const authorization = headers.get("authorization") || "";
    const protectedHost = claudeHost(url.hostname);
    // Native Anthropic OAuth uses bearer authorization; API keys use x-api-key.
    // The token prefix also covers a deliberately configured custom Anthropic endpoint.
    const oauth = /^Bearer\s+sk-ant-oat/i.test(authorization) || (protectedHost && !headers.has("x-api-key"));
    if (oauth) {
      let status: GateStatus;
      try { status = await access.status(); }
      catch {
        const message = "Claude OAuth privacy unavailable; use /privacy status";
        access.blocked(message);
        throw new Error(message);
      }
      if (status.state !== "ARMED") {
        const message = `Claude OAuth is blocked (${status.state}); use /privacy arm`;
        access.blocked(message);
        throw new Error(message);
      }
      const protectedProxy = proxy();
      if (!protectedHost) {
        token ??= await access.routeToken();
        protectedProxy.username = token;
        protectedProxy.password = "protected";
      }
      return original(input, { ...init, proxy: protectedProxy.toString() });
    }
    if (protectedHost) {
      token ??= await access.routeToken();
      const ordinary = proxy();
      ordinary.username = token;
      ordinary.password = "native";
      return original(input, { ...init, proxy: ordinary.toString() });
    }
    // Other providers keep their existing payload/auth and ordinary proxy selection.
    return original(input, init);
  }, {
    preconnect: ((url: string | URL, options?: Parameters<typeof original.preconnect>[1]) => {
      const target = new URL(url.toString());
      // Auth is not known during speculative warmup. Real requests take the checked path.
      if (claudeHost(target.hostname) || ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) return;
      original.preconnect?.(url, options);
    }) as typeof original.preconnect,
  });
  globalThis.fetch = wrapped as typeof globalThis.fetch;
  return () => {
    if (globalThis.fetch === wrapped) globalThis.fetch = original;
  };
}
