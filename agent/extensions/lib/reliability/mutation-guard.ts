import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type * as TS from "../../../tooling/node_modules/typescript/lib/typescript.js";

const requireTooling = createRequire(import.meta.url);
const EXECUTING_MEMBER = /^(?:fetch|request|Request|post|put|patch|delete|open|send|sh|bash|shell|execute|exec|execSync|execFile|execFileSync|spawn|spawnSync|eval|Function|\$)$/i;

/** Only reached after the coarse HTTP/verb match; literals are not executable requests. */
function javascriptApiOperation(text: string): boolean {
  const ts = requireTooling("../../../tooling/node_modules/typescript/lib/typescript.js") as typeof TS;
  const source = ts.createSourceFile("mutation-eval.ts", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  let operation = false;
  const visit = (node: TS.Node): void => {
    if (operation) return;
    const member = ts.isPropertyAccessExpression(node) ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text : "";
    if (member && EXECUTING_MEMBER.test(member)) {
      operation = true;
      return;
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
      const target = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
      const name = ts.isIdentifier(target) ? target.text
        : ts.isPropertyAccessExpression(target) ? target.name.text : "";
      // Requests, executable command strings and dynamic/computed dispatch remain conservative.
      if (EXECUTING_MEMBER.test(name) || ts.isElementAccessExpression(target)) operation = true;
    }
    if (ts.isPropertyAssignment(node)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text
        : ts.isComputedPropertyName(node.name) && ts.isStringLiteralLike(node.name.expression)
          ? node.name.expression.text : "";
      // Covers options passed through a custom transport as well as native fetch.
      if (name === "method" && (!ts.isStringLiteralLike(node.initializer)
          || !/^(?:GET|HEAD)$/i.test(node.initializer.text))) operation = true;
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === "method") {
      operation = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return operation;
}

export interface MutationEvaluation {
  allowed: boolean;
  kind: "ordinary" | "remote_read" | "data_write" | "unknown_remote" | "protected_state" | "local_write";
  reason: string;
}

/** Stable exact-invocation binding; the adapter adds session/task/contract/cwd context. */
export function computeMutationDigest(tool: string, params: Record<string, unknown>, binding: string): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, value]) => [k, canonical(value)])) : v;
  return createHash("sha256").update(JSON.stringify([tool, canonical(params), binding])).digest("hex");
}

/** Deny known writes before considering read/backup words. Not a shell parser or OS sandbox. */
export function evaluateMutation(tool: string, params: Record<string, unknown>, protectedPaths: string[] = []): MutationEvaluation {
  const ordinary: MutationEvaluation = { allowed: true, kind: "ordinary", reason: "No visible protected operation" };
  if (!["bash", "eval", "write", "edit", "apply_patch", "ast_edit"].includes(tool)) return ordinary;
  const value = tool === "bash" ? params.command : tool === "eval" ? params.code : JSON.stringify(params);
  const text = typeof value === "string" ? value : "";
  const executing = tool === "bash" || tool === "eval";
  if (executing && protectedPaths.some(p => p && text.includes(p))) return {
    allowed: false, kind: "protected_state", reason: "Task records and allocated evidence are harness-owned. Do not read/write them with shell/eval; use harness recovery/report operations and native checks.",
  };
  if (!executing) {
    const targets = [params.path, params.file,
      ...(Array.isArray(params.paths) ? params.paths : []),
      ...(Array.isArray(params.files) ? params.files : [])]
      .filter((value): value is string => typeof value === "string");
    const headers = tool === "edit" ? /^(?:\[([^\r\n]+)#[A-F0-9]{4}\]|MV (.+))$/gm
      : tool === "apply_patch" ? /^(?:\*\*\* (?:Add|Update|Delete) File: (.+)|\*\*\* Move to: (.+)|(?:---|\+\+\+) (.+))$/gm : undefined;
    if (headers && (typeof params.patch === "string" || !targets.length)) {
      for (const match of String(params.patch ?? params.content ?? "").matchAll(headers)) {
        targets.push(match[1] ?? match[2] ?? match[3]);
      }
    }
    if (targets.some(path => /ssh:\/\//i.test(path))) return { allowed: false, kind: "data_write", reason: "Remote file changes require exact operator authorization; a UI repair is not permission to rewrite saved content." };
    return ordinary;
  }
  const remote = /\b(?:ssh|scp|sftp|rsync)\b|ssh:\/\//i.test(text);
  if (!remote && /(?:\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|Bun\.write)\s*\(|\.(?:write_text|write_bytes)\s*\(|\bopen\s*\([^,\n]+,\s*['"][wax]|(?:^|[;&|]\s*)\s*(?:sed\s+-i|perl\s+-[^\s]*i)\b|(?:^|[^<])>\s*['"]?[^\s'"]+\.(?:tsx?|jsx?|json|sqlite|db|xml)\b)/i.test(text)) return {
    allowed: false, kind: "local_write", reason: "Visible file mutation through shell/eval bypasses task-scoped edit checks. Use native edit/write with an active task. Runner-produced artifacts must come from an armed native check, not hand-authored reports.",
  };
  const http = /https?:\/\/|\b(?:curl|wget|fetch|requests\.)\b/i.test(text);
  const sqlWrite = /\b(?:UPDATE\s+\S+\s+SET|DELETE\s+FROM|INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DROP\s+(?:TABLE|DATABASE)|ALTER\s+TABLE|TRUNCATE\s+(?:TABLE\s+)?\w+)\b/i.test(text);
  const apiWrite = http && /(?:\b(?:POST|PUT|PATCH|DELETE)\b|--(?:data(?:-\w+)?|json|form|upload-file)\b|(?:^|\s)-(?:d|F|T)(?:\s|['"])|\.(?:post|put|patch|delete)\s*\()/i.test(text)
    && (tool !== "eval" || params.language === "py" || javascriptApiOperation(text));
  const fileWrite = remote && /\b(?:rm|mv|truncate|tee|unlink|writeFile(?:Sync)?|Bun\.write|\.write_text|\.write_bytes)\b|(?:>|\bsed\s+-i\b)/i.test(text);
  const dbRestore = /\b(?:sqlite3|psql|mysql|mongosh|redis-cli)\b/.test(text) && /(?:<|\.read\b|\b(?:restore|set|del|flushall)\b)/i.test(text);
  if (sqlWrite || apiWrite || fileWrite || dbRestore) return {
    allowed: false, kind: "data_write", reason: "Visible database/API/remote-file mutation requires explicit operator authorization of this exact operation. Repair rendering in code rather than editing saved data to hide a symptom.",
  };
  if (!remote) return ordinary;
  // Allow narrow remote inspection, not arbitrary scripts merely containing 'echo' or 'backup'.
  // Embedded programs remain opaque even when they contain a readOnly flag or SELECT.
  const dynamic = /\$\(|`|\b(?:eval|base64|source|python|python3|node|bun|sh|bash|docker|sudo)\b/i.test(text);
  const simpleRead = /\b(?:cat|ls|pwd|stat|head|tail|grep|sha256sum|git\s+(?:status|rev-parse|log|show))\b/i.test(text);
  if (!dynamic && simpleRead && !/[;&|><]/.test(text)) return {
    allowed: true, kind: "remote_read", reason: "Recognized read-only remote inspection",
  };
  return { allowed: false, kind: "unknown_remote", reason: "Opaque remote execution cannot be classified as read-only. Inspect it or obtain exact operator approval. Deployment authorization never implicitly authorizes catalogue changes." };
}
