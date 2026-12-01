import puppeteer from "../../../tooling/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import type { BehaviorEvidence, TestReport } from "./types.ts";

export interface BrowserStep {
  kind: "click" | "fill" | "press" | "visible" | "text" | "attribute" | "count" | "before";
  selector: string;
  id?: string;
  value?: string;
  name?: string;
  other?: string;
  count?: number;
}
export interface BrowserScenario {
  url: string;
  viewports: Array<{ width: number; height: number }>;
  steps: BrowserStep[];
}
export interface BrowserRun {
  report: TestReport;
  screenshots: BehaviorEvidence["screenshots"];
  observations: Array<{ id: string; url: string; viewport: { width: number; height: number }; passed: boolean; error?: string }>;
  passed: boolean;
}

/** No arbitrary expressions, existing profiles or caller-authored outcomes enter this API. */
export function validateBrowserScenario(value: unknown): BrowserScenario {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("browser requires a declarative scenario");
  const s = value as Record<string, unknown>;
  if (Object.keys(s).some(k => !["url", "viewports", "steps"].includes(k)) || typeof s.url !== "string") throw new Error("Unknown browser scenario field or missing URL");
  const url = new URL(s.url);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || !url.port) throw new Error("Browser evidence requires a disposable loopback HTTP fixture at an explicit port, not a live site or logged-in browser.");
  if (!Array.isArray(s.viewports) || !s.viewports.length || s.viewports.length > 4 || !Array.isArray(s.steps) || !s.steps.length || s.steps.length > 40) throw new Error("Browser requires 1–4 viewports and 1–40 steps");
  for (const v of s.viewports) if (!v || Object.keys(v).some(k => !["width", "height"].includes(k)) || !Number.isInteger(v.width) || !Number.isInteger(v.height) || v.width < 240 || v.width > 2560 || v.height < 240 || v.height > 2160) throw new Error("Invalid browser viewport");
  const ids = new Set<string>();
  for (const raw of s.steps) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid browser step");
    const step = raw as Record<string, unknown>;
    if (Object.keys(step).some(k => !["kind", "selector", "id", "value", "name", "other", "count"].includes(k))) throw new Error("Unknown browser step field; arbitrary code/results are forbidden");
    if (!["click", "fill", "press", "visible", "text", "attribute", "count", "before"].includes(String(step.kind)) || typeof step.selector !== "string" || !step.selector || step.selector.length > 1024) throw new Error("Browser step needs a supported kind and CSS selector");
    if (["value", "name", "other"].some(k => step[k] !== undefined && (typeof step[k] !== "string" || String(step[k]).length > 16000))) throw new Error("Invalid browser expected value");
    if (["fill", "press", "text", "attribute"].includes(String(step.kind)) && typeof step.value !== "string") throw new Error("Step requires value");
    if (step.kind === "press" && !["Tab", "Enter", "Space", "Escape", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(String(step.value))) throw new Error("Unsupported native key");
    if (step.kind === "attribute" && (typeof step.name !== "string" || !step.name)) throw new Error("Attribute assertion needs name");
    if (step.kind === "before" && (typeof step.other !== "string" || !step.other)) throw new Error("before assertion needs other selector");
    if (step.kind === "count" && (!Number.isInteger(step.count) || Number(step.count) < 0 || Number(step.count) > 10000)) throw new Error("count assertion needs a bounded count");
    if (!["click", "fill", "press"].includes(String(step.kind))) {
      if (typeof step.id !== "string" || !step.id.trim() || ids.has(step.id)) throw new Error("Assertions require unique ids");
      ids.add(step.id);
    } else if (step.id !== undefined) throw new Error("Actions are not assertions; do not give them proof IDs");
  }
  if (!ids.size) throw new Error("Browser scenario needs actual assertions");
  return structuredClone(value) as BrowserScenario;
}

/** Trusted driver executes the recipe and constructs evidence from actual DOM/native input. */
export async function runBrowserScenario(input: unknown, artifactDir: string, options: { executablePath?: string; signal?: AbortSignal } = {}): Promise<BrowserRun> {
  const scenario = validateBrowserScenario(input);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  const origin = new URL(scenario.url).origin;
  const assertions = scenario.steps.filter(s => s.id);
  if (options.signal?.aborted) throw new Error("Browser check cancelled");
  const observations: BrowserRun["observations"] = [], screenshots: BrowserRun["screenshots"] = [];
  const browser = await puppeteer.launch({ executablePath: options.executablePath ?? "/usr/bin/google-chrome", headless: true, pipe: true, args: ["--disable-dev-shm-usage", "--no-first-run", "--disable-background-networking", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"], timeout: 15000 });
  let closing: Promise<void> | undefined;
  const abort = () => { closing ??= browser.close(); void closing.catch(() => {}); };
  options.signal?.addEventListener("abort", abort, { once: true });
  const deadline = setTimeout(abort, 90000);
  let fatal: string | undefined;
  let screenshotBytes = 0;
  const keyboardAssertions = new Set<string>();
  try {
    if (options.signal?.aborted) throw new Error("Browser check cancelled");
    for (const viewport of scenario.viewports) {
      const page = await browser.newPage();
      let blocked: string | undefined;
      let keyboard = false;
      try {
        await page.setViewport(viewport);
        page.setDefaultTimeout(5000);
        await page.setBypassServiceWorker(true);
        await page.setCacheEnabled(false);
        await page.setRequestInterception(true);
        page.on("request", request => {
          const url = new URL(request.url());
          if (["data:", "blob:"].includes(url.protocol)) { void request.continue(); return; }
          if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) || !["http:", "https:"].includes(url.protocol) || url.origin !== origin) {
            blocked = `Browser request blocked: ${request.method()} ${url.origin}`;
            void request.abort();
          } else void request.continue();
        });
        await page.goto(scenario.url, { waitUntil: "networkidle2", timeout: 15000 });
        if (blocked) throw new Error(blocked);
        for (const step of scenario.steps) {
          if (options.signal?.aborted) throw new Error("Browser check cancelled");
          if (step.kind === "click") { await page.click(step.selector); continue; }
          if (step.kind === "fill") {
            await page.focus(step.selector);
            await page.keyboard.down("Control"); await page.keyboard.press("KeyA"); await page.keyboard.up("Control");
            await page.keyboard.press("Backspace"); await page.type(step.selector, step.value!); continue;
          }
          if (step.kind === "press") { await page.focus(step.selector); await page.keyboard.press(step.value as "Enter"); keyboard = true; continue; }
          let error: string | undefined;
          try {
            await page.mainFrame().isolatedRealm().waitForFunction((s: BrowserStep) => {
              const element = document.querySelector(s.selector);
              if (s.kind === "count") return document.querySelectorAll(s.selector).length === s.count;
              if (!element) return false;
              const rect = element.getBoundingClientRect();
              const visible = element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && rect.width > 0 && rect.height > 0;
              if (s.kind === "visible") return visible;
              if (s.kind === "text") return visible && (element.textContent?.includes(s.value!) ?? false);
              if (s.kind === "attribute") return element.getAttribute(s.name!) === s.value;
              if (s.kind === "before") {
                const other = document.querySelector(s.other!);
                return visible && !!other?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && !!(element.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) && rect.bottom <= other.getBoundingClientRect().top + 1;
              }
              return false;
            }, { timeout: 5000 }, step);
          } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
          if (blocked) error = blocked;
          if (new URL(page.url()).href !== new URL(scenario.url).href) error = "Observed URL differs from the planned URL";
          if (keyboard) keyboardAssertions.add(step.id!);
          const path = join(artifactDir, `${observations.length}.png`);
          await page.screenshot({ path, type: "png" }); chmodSync(path, 0o600);
          const bytes = readFileSync(path);
          if (bytes.length > 16 * 1024 * 1024) throw new Error("Browser screenshot exceeds size bound");
          screenshotBytes += bytes.length;
          if (screenshotBytes > 64 * 1024 * 1024) throw new Error("Browser screenshot set exceeds 64 MiB");
          screenshots.push({ testId: JSON.stringify(["harness-browser", step.id!]), path, digest: createHash("sha256").update(bytes).digest("hex"), ...viewport });
          observations.push({ id: step.id!, url: page.url(), viewport, passed: !error, ...(error ? { error } : {}) });
        }
        if (blocked) throw new Error(blocked);
      } finally { await page.close(); }
    }
  } catch (failure) { fatal = failure instanceof Error ? failure.message : String(failure); }
  finally { clearTimeout(deadline); options.signal?.removeEventListener("abort", abort); abort(); await closing; }
  const cases = assertions.map(step => {
    const seen = observations.filter(o => o.id === step.id);
    const passed = !fatal && seen.length === scenario.viewports.length && seen.every(o => o.passed);
    const id = JSON.stringify(["harness-browser", step.id!]);
    return { id, suite: "harness-browser", name: step.id!, outcome: passed ? "passed" as const : "failed" as const, properties: { url: seen[0]?.url ?? "", ...(keyboardAssertions.has(step.id!) ? { input: "keyboard" } : {}) }, attachments: screenshots.filter(s => s.testId === id).map(s => s.path) };
  });
  const digest = createHash("sha256").update(JSON.stringify({ scenario, observations, fatal, screenshots })).digest("hex");
  return { report: { format: "native_browser", digest, cases, errors: fatal ? 1 : 0 }, observations, screenshots, passed: cases.every(c => c.outcome === "passed") && !fatal };
}
