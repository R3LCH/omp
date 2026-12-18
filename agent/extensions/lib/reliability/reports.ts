import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { TestCaseResult, TestReport, TestReportReference } from "./types.ts";
import type * as Saxes from "../../../tooling/node_modules/saxes/saxes.js";

const requireTooling = createRequire(import.meta.url);
type XmlModule = typeof Saxes;

/** Parse runner artifacts, not a model-authored summary. DTDs and external entities are never accepted. */
export function parseJUnit(xml: string): TestReport {
  if (Buffer.byteLength(xml) > 8 * 1024 * 1024) throw new Error("JUnit report exceeds 8 MiB");
  const { SaxesParser } = requireTooling("../../../tooling/node_modules/saxes/saxes.js") as XmlModule;
  const parser = new SaxesParser({ xmlns: false });
  const cases: TestCaseResult[] = [];
  const stack: string[] = [];
  const suites: Array<{ name: string; start: number; tests?: number; failures?: number; skipped?: number; errors?: number; properties: Record<string, string> }> = [];
  let current: TestCaseResult | undefined;
  let root = "";
  let errors = 0;
  let systemOut = "";
  let property: { name: string; value?: string; text: string; target: Record<string, string> } | undefined;
  const integer = (value: string | undefined, field: string): number | undefined => {
    if (value === undefined) return;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Invalid JUnit ${field}`);
    return Number(value);
  };
  parser.on("doctype", () => { throw new Error("JUnit DTDs are not permitted"); });
  parser.on("opentag", tag => {
    stack.push(tag.name);
    if (stack.length > 64) throw new Error("JUnit nesting exceeds 64 levels");
    const attributes = tag.attributes as Record<string, string>;
    if (stack.length === 1) {
      root = tag.name;
      if (root !== "testsuites" && root !== "testsuite") throw new Error("Expected a JUnit testsuite(s) root");
    }
    if (tag.name === "testsuite" || tag.name === "testsuites") {
      if (current) throw new Error("A test case cannot contain a suite");
      suites.push({ name: tag.name === "testsuite" ? attributes.name ?? "" : "", start: cases.length, tests: integer(attributes.tests, "test count"), failures: integer(attributes.failures, "failure count"), skipped: integer(attributes.skipped ?? attributes.disabled, "skipped count"), errors: integer(attributes.errors, "error count"), properties: Object.create(null) });
      // Parent counts include child errors; use the maximum declared aggregate, not their sum.
      errors = Math.max(errors, integer(attributes.errors, "error count") ?? 0);
    } else if (tag.name === "testcase") {
      if (current || !suites.length || !attributes.name?.trim()) throw new Error("Invalid or unnamed JUnit testcase");
      const suite = attributes.classname?.trim() ? attributes.classname : suites.map(item => item.name).filter(name => name.trim()).join(" / ");
      current = { id: JSON.stringify([suite, attributes.name]), suite, name: attributes.name, outcome: "passed", properties: Object.create(null), attachments: [], ...(attributes.file ? { file: attributes.file } : {}) };
      if (attributes.status !== undefined && !["run", "passed", "notrun", "disabled", "skipped"].includes(attributes.status)) throw new Error("Unsupported JUnit execution status");
      if (["notrun", "disabled", "skipped"].includes(attributes.status) || attributes.disabled === "true") current.outcome = "skipped";
      cases.push(current);
      if (cases.length > 20_000) throw new Error("JUnit report exceeds 20000 test cases");
    } else if (tag.name === "failure" && current) current.outcome = current.outcome === "error" ? "error" : "failed";
    else if (tag.name === "error" && current) current.outcome = "error";
    else if (tag.name === "skipped" && current && current.outcome === "passed") current.outcome = "skipped";
    else if (tag.name === "property") {
      const target = current?.properties ?? suites.at(-1)?.properties;
      if (!target || !attributes.name?.trim() || property) throw new Error("Malformed JUnit property");
      property = { name: attributes.name, value: attributes.value, text: "", target };
    }
  });
  const text = (value: string) => {
    if (property) property.text += value;
    if (current && stack.at(-1) === "system-out") systemOut += value;
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", tag => {
    if (tag.name === "property" && property) {
      if (Object.hasOwn(property.target, property.name)) throw new Error(`Duplicate JUnit property ${property.name}`);
      property.target[property.name] = property.value ?? property.text.trim();
      property = undefined;
    } else if (tag.name === "system-out" && current) {
      for (const match of systemOut.matchAll(/\[\[ATTACHMENT\|([^\]\r\n]+)\]\]/g)) current.attachments.push(match[1]);
      systemOut = "";
    } else if (tag.name === "testcase") current = undefined;
    else if (tag.name === "testsuite" || tag.name === "testsuites") {
      const suite = suites.pop();
      if (!suite || suite.tests !== undefined && cases.length - suite.start !== suite.tests) throw new Error("JUnit declared count does not match observed cases");
      for (let i = suite.start; i < cases.length; i++) for (const [name, value] of Object.entries(suite.properties)) {
        if (!Object.hasOwn(cases[i].properties, name)) cases[i].properties[name] = value;
      }
      let failures = 0, skipped = 0, caseErrors = 0;
      for (let i = suite.start; i < cases.length; i++) {
        if (cases[i].outcome === "failed") failures++;
        else if (cases[i].outcome === "skipped") skipped++;
        else if (cases[i].outcome === "error") caseErrors++;
      }
      if (suite.failures !== undefined && failures !== suite.failures || suite.skipped !== undefined && skipped !== suite.skipped || suite.errors !== undefined && caseErrors !== suite.errors) throw new Error("JUnit declared outcomes do not match observed outcomes");
    }
    stack.pop();
  });
  parser.write(xml).close();
  if (!root || stack.length || suites.length || current || property) throw new Error("Incomplete JUnit report");
  if (new Set(cases.map(item => item.id)).size !== cases.length) throw new Error("Duplicate JUnit test identities are ambiguous");
  return { format: "junit", digest: createHash("sha256").update(xml).digest("hex"), cases, errors };
}

/** Actual native shell execution trace, not command text printed by the model/program. */
function nativeRunner(details: unknown): string | undefined {
  if (!details || typeof details !== "object" || !("trace" in details)) return;
  const trace = details.trace;
  if (!trace || typeof trace !== "object" || !("history" in trace) || !Array.isArray(trace.history)) return;
  if ("historyTruncated" in trace && trace.historyTruncated !== false) return;
  // A compound shell script can run one real test and then forge/replace its report.
  // Typed artifacts require one native external command; generic receipts still support scripts.
  const commands = trace.history.filter(event => event?.kind === "CmdExpanded");
  const spawns = trace.history.filter(event => event?.kind === "Spawn");
  if (commands.length !== 1 || spawns.length !== 1 || commands[0].resolved !== "external" || JSON.stringify(commands[0].argv) !== JSON.stringify(spawns[0].argv)) return;
  for (const event of trace.history) {
    if (!event || typeof event !== "object" || event.kind !== "Spawn" || !Array.isArray(event.argv) || !event.argv.every((arg: unknown) => typeof arg === "string")) continue;
    const args = event.argv as string[];
    const executable = args[0]?.split(/[\\/]/).at(-1) ?? "";
    if (executable === "playwright" && args.includes("test") ||
      ["bunx", "npx"].includes(executable) && ["playwright", "@playwright/test"].includes(args[1] ?? "") && args.includes("test") ||
      ["bun", "node"].includes(executable) && /(?:^|\/)node_modules\/(?:@playwright\/test|playwright)\/cli\.(?:m?js)$/.test(args[1] ?? "") && args.includes("test")) return "playwright";
    if (executable === "bun" && args[1] === "test") return "bun";
    if (executable === "pytest" || /^python(?:\d+(?:\.\d+)?)?$/.test(executable) && args[1] === "-m" && ["pytest", "unittest"].includes(args[2] ?? "")) return "python";
    if (["jest", "vitest"].includes(executable) || ["bunx", "npx"].includes(executable) && ["jest", "vitest"].includes(args[1] ?? "")) return "javascript";
    if (executable === "node" && (args.includes("--test") || /(?:^|\/)node_modules\/(?:jest|jest-cli)\/bin\/jest\.js$/.test(args[1] ?? ""))) return "node";
  }
}

export function nativeBrowserRunner(details: unknown): boolean { return nativeRunner(details) === "playwright"; }
export function nativeTestRunner(details: unknown): boolean { return nativeRunner(details) !== undefined; }

export function testReportReference(report: TestReport): TestReportReference {
  let passed = 0, failed = 0, skipped = 0;
  for (const test of report.cases) {
    if (test.outcome === "passed") passed++;
    else if (test.outcome === "skipped") skipped++;
    else failed++;
  }
  return { format: report.format, digest: report.digest, caseCount: report.cases.length, passed, failed, skipped, errors: report.errors };
}
