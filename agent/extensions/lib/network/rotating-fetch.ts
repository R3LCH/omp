import type { FetchImpl } from "@oh-my-pi/pi-ai";
import type { Egress } from "./warp-egress.ts";

interface Route { egress: Egress; active: number; retired: boolean }
export interface RotationStatus {
  generation: number;
  ip?: string;
  prefix?: string;
  country?: string;
  activeStreams: number;
  rotating: boolean;
  closed: boolean;
}
export interface RotationDependencies {
  initial(signal: AbortSignal): Promise<Egress>;
  fresh(signal: AbortSignal): Promise<Egress>;
  spent(): Promise<Set<string>>;
  markSpent(prefix: string): Promise<void>;
}

export function isFreeLimit(status: number, body: string): boolean {
  return (status === 429 || status === 402) && /free[\s_-]*(?:usage[\s_-]*)?(?:limit|quota)|go[\s_-]*upsell|free[_ -]tier[^\n]{0,100}(?:limit|quota|exhaust)/i.test(body);
}

async function errorBody(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > 65_536) throw new Error("OpenCode error response exceeded 64 KiB; no automatic replay");
      chunks.push(result.value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** Never replays a started SSE stream. Retired tunnels survive until their last body closes. */
export class RotatingFetch {
  private current?: Route;
  private initializing?: Promise<Route>;
  private changing?: Promise<Route>;
  private readonly routes = new Set<Route>();
  private readonly shutdown = new AbortController();
  private generation = 0;
  private closed = false;
  private exhaustedDay = "";
  private exhausted = new Set<string>();

  constructor(private readonly dependencies: RotationDependencies) {}

  status() {
    const route = this.current;
    return { generation: this.generation, ip: route?.egress.ip, prefix: route?.egress.prefix, country: route?.egress.country,
      activeStreams: [...this.routes].reduce((count, item) => count + item.active, 0), rotating: !!this.changing, closed: this.closed };
  }

  private signal(signal?: AbortSignal | null): AbortSignal {
    return signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal;
  }

  private async wait<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const stopped = Promise.withResolvers<never>();
    const abort = () => stopped.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    try { return await Promise.race([work, stopped.promise]); }
    finally { signal.removeEventListener("abort", abort); }
  }

  private async initial(): Promise<Route> {
    if (this.closed) throw new Error("OMP egress manager is closed");
    if (this.current) return this.current;
    if (!this.initializing) {
      this.initializing = (async () => {
        const egress = await this.dependencies.initial(this.shutdown.signal);
        if (this.closed) { await egress.close(); throw new Error("OMP egress manager is closed"); }
        const route = { egress, active: 0, retired: false };
        this.routes.add(route);
        this.current = route;
        return route;
      })().finally(() => { this.initializing = undefined; });
    }
    return this.initializing;
  }

  private async retire(route: Route) {
    if (route.retired && route.active === 0 && this.routes.delete(route)) await route.egress.close();
  }

  async rotate(signal?: AbortSignal, failed?: Route): Promise<RotationStatus> {
    const requestSignal = this.signal(signal);
    const prior = await this.wait(this.initial(), requestSignal);
    // Another failing request already moved this generation. Reuse that successful hop.
    if (failed && prior !== failed) return this.status();
    if (!this.changing) {
      this.changing = (async () => {
        const today = new Date().toISOString().slice(0, 10);
        if (today !== this.exhaustedDay) { this.exhaustedDay = today; this.exhausted = await this.dependencies.spent(); }
        this.exhausted.add(prior.egress.prefix);
        await this.dependencies.markSpent(prior.egress.prefix);
        for (let attempt = 0; attempt < 3; attempt++) {
          this.shutdown.signal.throwIfAborted();
          const egress = await this.dependencies.fresh(this.shutdown.signal);
          if (this.closed) { await egress.close(); throw new Error("OMP egress manager is closed"); }
          if (egress.prefix === prior.egress.prefix || this.exhausted.has(egress.prefix)) { await egress.close(); continue; }
          const route = { egress, active: 0, retired: false };
          this.routes.add(route);
          this.current = route;
          this.generation++;
          prior.retired = true;
          await this.retire(prior);
          return route;
        }
        throw new Error("WARP did not provide a new unspent public /64 or /32 after three registrations; original route retained, no quota reset claimed");
      })().finally(() => { this.changing = undefined; });
    }
    await this.wait(this.changing, requestSignal);
    return this.status();
  }

  wrap(transport: FetchImpl): FetchImpl {
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      // A public OpenCode credential never routes Google, paid providers or tool requests.
      if (url.hostname !== "opencode.ai" || !url.pathname.startsWith("/inference/")) return transport(input, init);
      const signal = this.signal(init?.signal ?? (input instanceof Request ? input.signal : undefined));
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const route = await this.wait(this.initial(), signal);
        route.active++;
        let released = false;
        const release = async () => {
          if (released) return;
          released = true;
          route.active--;
          await this.retire(route);
        };
        try {
          const request: RequestInit & { proxy: string } = { ...init, proxy: route.egress.proxy, signal };
          const response = await transport(input, request);
          if (response.status === 429 || response.status === 402) {
            const body = await errorBody(response);
            await release();
            const replayable = !(input instanceof Request) && (init?.body === undefined || typeof init.body === "string");
            if (attempt === 0 && replayable && isFreeLimit(response.status, body)) {
              await this.rotate(signal, route);
              continue;
            }
            return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
          }
          if (!response.body) { await release(); return response; }
          const reader = response.body.getReader();
          const abort = () => { void reader.cancel(signal.reason).catch(() => {}).finally(release); };
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
          const finish = async () => { signal.removeEventListener("abort", abort); await release(); };
          const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                signal.throwIfAborted();
                const next = await reader.read();
                if (next.done) { controller.close(); await finish(); }
                else controller.enqueue(next.value);
              } catch (error) { controller.error(error); await reader.cancel(error).catch(() => {}); await finish(); }
            },
            async cancel(reason) { try { await reader.cancel(reason); } finally { await finish(); } },
          });
          return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
        } catch (error) { await release(); throw error; }
      }
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.shutdown.abort(new DOMException("OMP session closed", "AbortError"));
    await Promise.allSettled([this.initializing, this.changing]);
    await Promise.all([...this.routes].map(route => route.egress.close()));
    this.routes.clear();
    this.current = undefined;
  }
}
