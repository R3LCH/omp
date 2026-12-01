import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep, join, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";

export interface ScopedExecution {
  command: string;
  cwd: string;
  writable: string[];
  timeoutMs?: number;
}
export interface ExecutionResult { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; isolated: true }

function contained(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// A network namespace alone does not isolate pathname Unix sockets on mounted filesystems.
// Deny socket() and io_uring (which can create sockets) at the kernel boundary.
function socketFilter(): number {
  const arch = process.arch === "x64" ? [0xc000003e, 41] : process.arch === "arm64" ? [0xc00000b7, 198] : undefined;
  if (process.platform !== "linux" || !arch) throw new Error("Scoped execution requires Linux x64 or arm64 seccomp.");
  const instructions = [
    [0x20, 0, 0, 4], [0x15, 1, 0, arch[0]], [0x06, 0, 0, 0x80000000],
    [0x20, 0, 0, 0], [0x45, 2, 0, 0x40000000], [0x15, 1, 0, arch[1]], [0x15, 0, 1, 425],
    [0x06, 0, 0, 0x00050001], [0x06, 0, 0, 0x7fff0000],
  ];
  const bytes = Buffer.alloc(instructions.length * 8);
  for (const [i, [code, yes, no, k]] of instructions.entries()) {
    bytes.writeUInt16LE(code, i * 8); bytes[i * 8 + 2] = yes; bytes[i * 8 + 3] = no;
    bytes.writeUInt32LE(k, i * 8 + 4);
  }
  const dir = mkdtempSync(join(tmpdir(), "omp-seccomp-"));
  const path = join(dir, "filter");
  try {
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    return openSync(path, "r");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
/** Build the OS boundary, not an allowlist of command spelling. Symlinks cannot widen write authority. */
export function sandboxArguments(input: ScopedExecution, allowed: string[], protectedPaths: string[]): string[] {
  if (!input.command.trim() || input.command.length > 64000 || !isAbsolute(input.cwd) || !existsSync(input.cwd)) throw new Error("Execution requires an existing absolute cwd and bounded nonempty command");
  if (!Array.isArray(input.writable) || input.writable.length > 32) throw new Error("Declare at most 32 exact writable paths");
  const grants = allowed.map(p => realpathSync(p));
  const protectedReal = protectedPaths.filter(existsSync).map(p => realpathSync(p));
  let checked = 0;
  function checkWritable(path: string) {
    if (++checked > 100000) throw new Error("Writable directory is too broad; declare narrower paths.");
    const info = lstatSync(path);
    if (info.isDirectory()) {
      for (const entry of readdirSync(path)) checkWritable(join(path, entry));
    } else if (!info.isSymbolicLink() && (!info.isFile() || info.nlink !== 1)) {
      throw new Error(`Writable scope contains a special file or possible out-of-scope hard link: ${path}`);
    }
  }
  const writable = input.writable.map(p => {
    const target = resolve(p);
    if (!isAbsolute(p) || !existsSync(target) || lstatSync(target).isSymbolicLink()) throw new Error("Writable paths must already exist and cannot be symlinks; create new files through scoped write first");
    const physical = realpathSync(target);
    if (!grants.some(root => contained(root, physical))) throw new Error(`Writable path is outside declared task scope: ${p}`);
    if (protectedReal.some(root => contained(root, physical) || contained(physical, root))) throw new Error(`Writable path overlaps harness/protected state: ${p}`);
    checkWritable(physical);
    return physical;
  });
  const args = ["--die-with-parent", "--new-session", "--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts", "--cap-drop", "ALL", "--seccomp", "3", "--tmpfs", "/"];
  for (const path of ["/usr", "/bin", "/lib", "/lib64"]) if (existsSync(path)) args.push("--ro-bind", path, path);
  args.push("--dir", "/etc");
  if (existsSync("/etc/ld.so.cache")) args.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
  const bun = join(homedir(), ".bun/bin/bun");
  if (existsSync(bun)) args.push("--ro-bind", realpathSync(bun), bun);
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run", "--clearenv", "--setenv", "PATH", `${dirname(bun)}:/usr/local/bin:/usr/bin:/bin`, "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp");
  // Only declared task inputs are visible; credentials and host Unix sockets outside scope are absent.
  const cwd = realpathSync(input.cwd);
  if (!grants.some(root => contained(root, cwd) || contained(cwd, root))) throw new Error("Execution cwd must intersect declared task scope");
  for (const path of [...new Set(grants)].sort((a, b) => a.length - b.length)) {
    if (protectedReal.some(root => contained(root, path))) continue;
    args.push("--ro-bind", path, path);
  }
  if (!grants.some(path => contained(path, cwd))) args.push("--dir", cwd);
  for (const path of writable) args.push("--bind", path, path);
  for (const path of protectedReal) {
    if (!grants.some(root => contained(root, path)) && !contained(cwd, path)) continue;
    args.push(lstatSync(path).isDirectory() ? "--tmpfs" : "--ro-bind", ...(lstatSync(path).isDirectory() ? [path] : ["/dev/null", path]));
  }
  args.push("--chdir", cwd, "--", "/bin/bash", "--noprofile", "--norc", "-c", input.command);
  return args;
}

/** Finite OS-isolated execution, with no inherited SSH agents, credentials, network or writable home. */
export async function runScopedExecution(input: ScopedExecution, allowed: string[], protectedPaths: string[], signal?: AbortSignal): Promise<ExecutionResult> {
  const args = sandboxArguments(input, allowed, protectedPaths);
  const timeoutMs = input.timeoutMs ?? 30000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error("Execution timeout must be 1–300000ms");
  if (signal?.aborted) throw new Error("Execution cancelled before start");
  const { promise, resolve: accept, reject } = Promise.withResolvers<ExecutionResult>();
  const filter = socketFilter();
  let child;
  try { child = spawn("/usr/bin/bwrap", args, { stdio: ["ignore", "pipe", "pipe", filter], env: { PATH: "/usr/bin:/bin" }, detached: true }); }
  finally { closeSync(filter); }
  let stdout = "", stderr = "", bytes = 0, timedOut = false;
  const kill = () => { if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ } } };
  const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
  const data = (stream: "stdout" | "stderr", chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) { timedOut = true; kill(); return; }
    if (stream === "stdout") stdout += chunk.toString(); else stderr += chunk.toString();
  };
  child.stdout!.on("data", chunk => data("stdout", chunk)); child.stderr!.on("data", chunk => data("stderr", chunk));
  const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", kill); };
  signal?.addEventListener("abort", kill, { once: true });
  child.on("error", error => { cleanup(); reject(error); });
  child.on("close", exitCode => { cleanup(); accept({ exitCode, stdout, stderr, timedOut, isolated: true }); });
  return promise;
}
