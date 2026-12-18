import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { nativeBrowserRunner, nativeTestRunner, parseJUnit } from "../reports.ts";

describe("JUnit artifacts", () => {
  test("preserves consumer identities, outcomes, escaped text, properties and attachments", () => {
    const xml = `<?xml version="1.0"?><testsuites tests="4" failures="1" errors="1" skipped="1">
      <testsuite name="outer" tests="4" failures="1" errors="1" skipped="1">
        <properties><property name="browser" value="chromium &amp; webkit"/></properties>
        <testsuite name="inner" tests="4" failures="1" errors="1" skipped="1">
          <testcase classname="checkout &amp; cart" name="renders &lt;total&gt;" file="ui/cart.spec.ts">
            <properties><property name="viewport"><![CDATA[mobile & tablet]]></property></properties>
            <system-out><![CDATA[visible result\n[[ATTACHMENT|results/cart screenshot.png]]]]></system-out>
          </testcase>
          <testcase classname="checkout &amp; cart" name="fails"><failure message="bad"/></testcase>
          <testcase classname="checkout &amp; cart" name="errors"><error message="crash"/></testcase>
          <testcase classname="checkout &amp; cart" name="skips"><skipped/></testcase>
        </testsuite>
      </testsuite></testsuites>`;
    const report = parseJUnit(xml);
    expect(report.format).toBe("junit");
    expect(report.digest).toBe(createHash("sha256").update(xml).digest("hex"));
    expect(report.cases.map(item => item.outcome)).toEqual(["passed", "failed", "error", "skipped"]);
    expect(report.cases[0]).toEqual({ id: JSON.stringify(["checkout & cart", "renders <total>"]), suite: "checkout & cart", name: "renders <total>", outcome: "passed", file: "ui/cart.spec.ts", properties: { browser: "chromium & webkit", viewport: "mobile & tablet" }, attachments: ["results/cart screenshot.png"] });
  });
  test("empty Bun classnames retain file suites without aggregate runner labels", () => {
    const report = parseJUnit(`<testsuites name="bun test" tests="4">
      <testsuite name="tests/a.test.ts" tests="1"><testcase classname="" name="result"/></testsuite>
      <testsuite name="tests/b.test.ts" tests="1"><testcase classname="  " name="result"/></testsuite>
      <testsuite name="outer" tests="1"><testsuite name="inner" tests="1"><testcase name="result"/></testsuite></testsuite>
      <testsuite name="file" tests="1"><testcase classname="explicit" name="result"/></testsuite>
    </testsuites>`);
    expect(report.cases.map(item => item.id)).toEqual([
      '["tests/a.test.ts","result"]', '["tests/b.test.ts","result"]',
      '["outer / inner","result"]', '["explicit","result"]',
    ]);
    expect(() => parseJUnit('<testsuite name="file"><testcase classname="" name="result"/><testcase name="result"/></testsuite>')).toThrow("Duplicate");
    expect(parseJUnit('<testsuites name="runner"><testsuite><testcase classname="" name="result"/></testsuite></testsuites>').cases[0].suite).toBe("");
  });
  test("disabled and not-run cases never become passing evidence", () => {
    const report = parseJUnit('<testsuite tests="3" skipped="3"><testcase classname="ui" name="disabled" disabled="true"/><testcase classname="ui" name="not run" status="notrun"/><testcase classname="ui" name="skipped" status="skipped"/></testsuite>');
    expect(report.cases.map(item => item.outcome)).toEqual(["skipped", "skipped", "skipped"]);
  });
  test("same case name in different suites remains distinct, duplicate identities are rejected", () => {
    const valid = '<testsuites><testsuite name="a"><testcase name="same"/></testsuite><testsuite name="b"><testcase name="same"/></testsuite></testsuites>';
    expect(parseJUnit(valid).cases.map(item => item.id)).toEqual([JSON.stringify(["a", "same"]), JSON.stringify(["b", "same"])]);
    expect(() => parseJUnit('<testsuite name="a"><testcase name="same"/><testcase name="same"/></testsuite>')).toThrow();
  });
  test("rejects incomplete or misleading artifacts", () => {
    for (const xml of [
      '<testsuite><testcase name="unfinished">',
      '<!DOCTYPE testsuite [<!ENTITY x SYSTEM "file:///etc/passwd">]><testsuite><testcase name="x"/></testsuite>',
      '<testsuite tests="2"><testcase name="only"/></testsuite>',
      '<testsuite tests="1" failures="0"><testcase name="failed"><failure/></testcase></testsuite>',
      '<testsuite tests="1" skipped="0"><testcase name="skipped"><skipped/></testcase></testsuite>',
      '<testsuite tests="1" errors="0"><testcase name="error"><error/></testcase></testsuite>',
      '<testsuite><testcase name="x" status="unknown"/></testsuite>',
    ]) expect(() => parseJUnit(xml)).toThrow();
  });
  test("rejects resource exhaustion in input size, case count and nesting", () => {
    expect(() => parseJUnit(`<testsuite>${"x".repeat(8 * 1024 * 1024)}</testsuite>`)).toThrow();
    expect(() => parseJUnit(`<testsuite>${"<suite>".repeat(64)}${"</suite>".repeat(64)}</testsuite>`)).toThrow();
    expect(() => parseJUnit(`<testsuite>${Array.from({ length: 20_001 }, (_, i) => `<testcase name="case-${i}"/>`).join("")}</testsuite>`)).toThrow();
  });
});

describe("native browser process detection", () => {
  test("recognizes actual Playwright test spawn argv, not echoed shell text", () => {
    for (const argv of [["/usr/bin/npx", "playwright", "test", "--reporter=junit"], ["bunx", "@playwright/test", "test"], ["node", "/repo/node_modules/playwright/cli.js", "test"], ["playwright", "test"]]) {
      expect(nativeBrowserRunner({ trace: { history: [{ kind: "CmdExpanded", resolved: "external", argv }, { kind: "Spawn", argv }] } })).toBe(true);
    }
    for (const details of [undefined, { output: "npx playwright test" }, { trace: { history: [{ kind: "Spawn", argv: ["echo", "npx playwright test"] }] } }, { trace: { history: [{ kind: "Spawn", argv: ["npx", "playwright", "install"] }] } }, { trace: { history: [{ kind: "Exit", argv: ["playwright", "test"] }] } }]) {
      expect(nativeBrowserRunner(details)).toBe(false);
    }
  });

  test("test-runner provenance rejects compound commands and mismatched spawn argv", () => {
    const argv = ["bun", "test", "consumer.test.ts"];
    const command = { kind: "CmdExpanded", resolved: "external", argv };
    const spawn = { kind: "Spawn", argv };
    expect(nativeTestRunner({ trace: { history: [command, spawn] } })).toBe(true);
    expect(nativeTestRunner({ trace: { history: [spawn] } })).toBe(false);
    expect(nativeTestRunner({ trace: { history: [command, spawn, { kind: "CmdExpanded", resolved: "external", argv: ["echo", "forged"] }] } })).toBe(false);
    expect(nativeTestRunner({ trace: { history: [command, { kind: "Spawn", argv: ["echo", "bun test"] }] } })).toBe(false);
    expect(nativeTestRunner({ trace: { history: [{ ...command, resolved: "builtin" }, spawn] } })).toBe(false);
  });

  test("truncated or malformed shell history cannot establish native test-runner provenance", () => {
    const argv = ["bun", "test", "consumer.test.ts"];
    const history = [{ kind: "CmdExpanded", resolved: "external", argv }, { kind: "Spawn", argv }];
    expect(nativeTestRunner({ trace: { history } })).toBe(true);
    expect(nativeTestRunner({ trace: { history, historyTruncated: false } })).toBe(true);
    expect(nativeTestRunner({ trace: { history, historyTruncated: true } })).toBe(false);
    expect(nativeTestRunner({ trace: { history, historyTruncated: "false" } })).toBe(false);
  });
});
