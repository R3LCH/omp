import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const MARKER = "[OMP PUBLICATION GUARD]";
const POLICY = `${MARKER}
Never publish Entire transcripts, checkpoints, or shadow refs; never use git push --mirror or --all. Push only explicit normal branches, subject to the pre-push secret scan.
Never bypass hooks or the scanner, weaken local-only Entire settings, or upload private files or transcripts through gh or Git APIs. A direct user request is not permission to leak secrets.
Stop on scanner findings and fix the source; never automatically allowlist findings. Changes to this guard or its protective settings require an operator outside the agent, not self-bypass.
This extension is a best-effort accidental-action guard, not a shell parser or sandbox. Unrestricted shell and disabled extensions can bypass it; the Git pre-push hook is an independent layer, not a guarantee against all publication paths.`;

const REASON = "Publication guard: do not publish Entire data, bypass scanning, or modify protections. An operator outside the agent must change protective configuration.";
const protectedPath = /(?:^|[\s/\\])(?:publication-guard\.ts|omp-publication-guard(?:[\/\\]|$)|gitleaks(?:\.toml)?(?:$|[\s/\\'"])|pre-push(?:$|[\s/\\'"])|\.entire[\/\\]settings(?:\.local)?\.json|\.omp[\/\\]agent[\/\\]APPEND_SYSTEM\.md)/i;
const entireRef = /(?:^|[:+\/])(?:refs\/)?(?:heads\/)?entire(?:\/|$)|refs\/entire(?:\/|$)/i;

// This recognizes common shell syntax, including adjacent quoted word fragments.
// It deliberately does not expand variables, substitutions, aliases, or scripts:
// neither this lexer nor the checks below are a security boundary.
function shellWords(source: string): string[][] {
  const commands: string[][] = [[]];
  let word = "";
  let started = false;
  let quote = "";
  const flush = () => {
    if (started) commands[commands.length - 1].push(word);
    word = "";
    started = false;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && i + 1 < source.length) word += source[++i];
      else word += c;
      started = true;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "\\" && i + 1 < source.length) {
      word += source[++i];
      started = true;
    } else if (c === ";" || c === "|" || c === "&" || c === "\n") {
      flush();
      commands.push([]);
    } else if (c === ">" || c === "<") {
      flush();
      let operator = c;
      if (source[i + 1] === c) operator += source[++i];
      commands[commands.length - 1].push(operator);
    } else if (/\s/.test(c)) {
      flush();
    } else {
      word += c;
      started = true;
    }
  }
  flush();
  return commands;
}

function inspectShell(source: string, depth = 0): boolean {
  if (depth > 3) return false;
  // Common here-document bodies are data, not shell commands.
  const lines = source.split("\n");
  let delimiter = "";
  const executableLines: string[] = [];
  for (const line of lines) {
    if (delimiter) {
      if (line.trim() === delimiter) delimiter = "";
      continue;
    }
    executableLines.push(line);
    const heredoc = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z_0-9]*)['"]?/);
    if (heredoc) delimiter = heredoc[1];
  }
  for (const original of shellWords(executableLines.join("\n"))) {
    if (!original.length) continue;
    const words = [...original];
    while (words.length && (/^[A-Za-z_][A-Za-z_0-9]*=/.test(words[0]) || /^(?:env|sudo|command|builtin|nohup)$/.test(words[0]))) words.shift();
    if (!words.length) continue;
    const executable = (words[0].split(/[\\/]/).pop() || words[0]).toLowerCase();
    const args = words.slice(1);
    const joined = words.join(" ");
    const hasProtectedPath = words.some(word => protectedPath.test(word));

    // A redirection writes its destination, not a protected input being read.
    for (let i = 0; i + 1 < words.length; i++) {
      if ((words[i] === ">" || words[i] === ">>") && protectedPath.test(words[i + 1])) return true;
    }
    if (hasProtectedPath && /^(?:rm|unlink|truncate|chmod|chown|chgrp|mv|tee|touch|patch|vi|vim|nano|ed)$/.test(executable)) return true;
    if (/^(?:cp|install)$/.test(executable) && args.length && protectedPath.test(args[args.length - 1])) return true;
    if (hasProtectedPath && /^(?:sed|perl)$/.test(executable) && args.some(arg => /^-.*i/.test(arg))) return true;
    if (hasProtectedPath && /^(?:python\d*|node|bun|ruby)$/.test(executable) && /(?:write|append|unlink|remove|rename|replace|open\s*\([^)]*[, ]\s*['"]?[wa+]|-i\b)/i.test(joined)) return true;

    if (executable === "git") {
      const push = args.indexOf("push");
      const config = args.indexOf("config");
      if (config >= 0 && args.some(arg => /^core\.hookspath(?:=|$)/i.test(arg)) && !args.some(arg => /^(?:--get|--get-all|--list|-l)$/.test(arg))) return true;
      if (push >= 0) {
        if (args.some(arg => /^(?:--mirror|--all|--no-verify)(?:=|$)/i.test(arg) || entireRef.test(arg))) return true;
        if (args.some((arg, i) => /^-c$/i.test(arg) && /^core\.hookspath(?:=|$)/i.test(args[i + 1] || "") || /^-ccore\.hookspath=/i.test(arg))) return true;
        if (original.some(arg => /^(?:GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM|NOSYSTEM|PARAMETERS)|HUSKY|SKIP)=/i.test(arg))) return true;
      }
    }
    if (executable === "entire") {
      const checkpoint = args.findIndex(arg => /^(?:checkpoint|checkpoints|cp)$/i.test(arg));
      if (args.some(arg => /^(?:push|upload|publish)$/i.test(arg)) || (checkpoint >= 0 && args.slice(checkpoint + 1).some(arg => /^sync$/i.test(arg)))) return true;
      if (args.some(arg => /^(?:enable|configure)$/i.test(arg)) && args.some(arg => /^--force(?:=|$)/i.test(arg))) return true;
      if (args.some(arg => /^configure$/i.test(arg)) && args.some(arg => /^--absolute-git-hook-path(?:=|$)/i.test(arg))) return true;
      if (args.some(arg => /^configure$/i.test(arg)) && args.some((arg, i) =>
        /^--checkpoint-remote(?:=|$)/i.test(arg) ||
        /^--checkpoint-push-policy=automatic$/i.test(arg) ||
        (/^--checkpoint-push-policy$/i.test(arg) && /^automatic$/i.test(args[i + 1] || "")) ||
        /^--skip-push-sessions=false$/i.test(arg)
      )) return true;
    }
    if (/^(?:bash|sh|zsh|fish)$/.test(executable)) {
      const index = args.findIndex(arg => /^-[a-z]*c[a-z]*$/i.test(arg));
      if (index >= 0 && args[index + 1] && inspectShell(args[index + 1], depth + 1)) return true;
    }
  }
  return false;
}

function inspectEval(code: string): boolean {
  // Evaluate literal shell invocations, not arbitrary strings or prose in source.
  const shellCall = /(?:\b(?:sh|exec|execSync|execFile|spawn|system|popen)\s*\(\s*|\bsh\s*`|Bun\.\$\s*`)(["'`]?)([\s\S]*?)\1\s*(?:\)|`)/g;
  for (const match of code.matchAll(shellCall)) {
    if (inspectShell(match[2])) return true;
  }
  // Recognize literal process argv only; computed values and arbitrary code are
  // deliberately outside this best-effort check. Never execute the source.
  const literal = `(?:"[^"'\\\\]*"|'[^"'\\\\]*')`;
  const items = `${literal}(?:\\s*,\\s*${literal})*\\s*,?`;
  const arrays = [
    new RegExp(`\\bsubprocess\\.(?:run|Popen|check_call|check_output|call)\\s*\\(\\s*\\[\\s*(${items})\\s*\\]`, "g"),
    new RegExp(`\\b(?:execFile|execFileSync|spawn|spawnSync)\\s*\\(\\s*(${literal})\\s*,\\s*\\[\\s*(${items})\\s*\\]`, "g"),
  ];
  for (const pattern of arrays) {
    for (const match of code.matchAll(pattern)) {
      const argv = (match[1] + (match[2] ? `,${match[2]}` : "")).match(/"[^"'\\]*"|'[^"'\\]*'/g) || [];
      const command = argv.map(value => `'${value.slice(1, -1)}'`).join(" ");
      if (inspectShell(command)) return true;
    }
  }
  // Direct eval-language file writes to installed protection are also disallowed.
  if (protectedPath.test(code) && /\b(?:write|writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|rm(?:Sync)?|rename(?:Sync)?|truncate(?:Sync)?|chmod(?:Sync)?|remove|open)\s*\(/i.test(code)) return true;
  return false;
}

export default function publicationGuard(pi: ExtensionAPI) {
  pi.on("before_agent_start", event => {
    const prompt = event.systemPrompt;
    if (Array.isArray(prompt)) {
      if (prompt.some(part => part.includes(MARKER))) return;
      return { systemPrompt: [...prompt, POLICY] };
    }
    if (prompt.includes(MARKER)) return;
    return { systemPrompt: `${prompt}\n\n${POLICY}` };
  });

  pi.on("tool_call", event => {
    if (event.toolName === "write" && typeof event.input.path === "string" && protectedPath.test(event.input.path)) {
      return { block: true, reason: REASON };
    }
    if (event.toolName === "edit" || event.toolName === "apply_patch") {
      const input = event.input as Record<string, unknown>;
      if (typeof input.path === "string" && protectedPath.test(input.path)) return { block: true, reason: REASON };
      for (const patch of [input.input, input.patch]) {
        if (typeof patch !== "string") continue;
        // Inspect only file headers and move destinations, not patch body prose.
        const targets = patch.split("\n").flatMap(line => {
          const header = line.match(/^\[([^#\]]+)#[^\]]+\]$/) || line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to|Edit File):\s*(.+)$/) || line.match(/^MV\s+(.+)$/);
          return header ? [header[1].replace(/^["']|["']$/g, "")] : [];
        });
        if (targets.some(path => protectedPath.test(path))) return { block: true, reason: REASON };
      }
    }
    if (event.toolName === "bash" && typeof event.input.command === "string" && inspectShell(event.input.command)) {
      return { block: true, reason: REASON };
    }
    if (event.toolName === "eval" && typeof event.input.code === "string" && inspectEval(event.input.code)) {
      return { block: true, reason: REASON };
    }
  });
}
