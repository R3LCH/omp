import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { constants, release } from "node:os";
import { dlopen, FFIType, read as ffiRead, type Pointer } from "bun:ffi";
import { setTimeout as delay } from "node:timers/promises";
import type { TestEnvironment, TestEnvironmentCleanup } from "./types.ts";

const LABEL = "omp.harness.test-environment";
const MARKER = "OMP_HARNESS_TEST_ENV";
const PIDFD_SIGNAL_PROCESS_GROUP = 1 << 2; // Linux 6.9+, linux/pidfd.h.
const CONTAINER_ID = /^[a-f0-9]{64}$/;
interface DockerReference { binary: string; fingerprint: string; host: string; daemonId: string }
export interface DockerBackend {
  reference(): Promise<DockerReference>;
  execute(reference: DockerReference, args: string[]): Promise<string>;
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Native Docker returned an invalid object");
  return value as Record<string, unknown>;
}
function fingerprint(binary: string): string {
  const info = statSync(binary);
  if (!info.isFile() || ![0, process.getuid?.()].includes(info.uid) || info.mode & 0o002) throw new Error("Native Docker executable is not trusted");
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
}
function command(argv: string[], env: NodeJS.ProcessEnv, timeoutMs = 15_000): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn(argv[0], argv.slice(1), { env, stdio: ["ignore", "pipe", "pipe"] });
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  let size = 0, failure: Error | undefined;
  const timer = setTimeout(() => { failure = new Error("Native Docker cleanup/discovery timed out"); child.kill("SIGKILL"); }, timeoutMs);
  const collect = (target: Buffer[]) => (bytes: Buffer) => {
    size += bytes.length;
    if (size > 2 * 1024 * 1024) { failure = new Error("Native Docker output exceeded the cleanup bound"); child.kill("SIGKILL"); }
    else target.push(bytes);
  };
  child.stdout.on("data", collect(stdout)); child.stderr.on("data", collect(stderr));
  child.on("error", error => { clearTimeout(timer); reject(error); });
  child.on("close", code => {
    clearTimeout(timer);
    if (failure) reject(failure);
    else if (code !== 0) reject(new Error(`Native Docker command failed (${code}): ${Buffer.concat(stderr).toString("utf8").slice(0, 2048)}`));
    else resolve(Buffer.concat(stdout).toString("utf8").trim());
  });
  return promise;
}
function dockerEnv(host?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.DOCKER_CONTEXT; delete env.DOCKER_TLS_VERIFY; delete env.DOCKER_CERT_PATH;
  if (host) env.DOCKER_HOST = host;
  return env;
}
async function dockerCommand(reference: DockerReference, args: string[]): Promise<string> {
  if (fingerprint(reference.binary) !== reference.fingerprint) throw new Error("Selected native Docker executable changed during cleanup");
  return command([reference.binary, "--host", reference.host, ...args], dockerEnv(reference.host), args[0] === "stop" ? 45_000 : 15_000);
}
async function localDocker(): Promise<DockerReference> {
  const found = Bun.which("docker");
  if (!found) throw new Error("Test Docker environments require the native Docker CLI and the explicitly granted selected local daemon");
  const binary = realpathSync(found), identity = fingerprint(binary);
  const context = process.env.DOCKER_CONTEXT;
  const host = context || !process.env.DOCKER_HOST
    ? await command([binary, "context", "inspect", ...(context ? [context] : []), "--format", "{{.Endpoints.docker.Host}}"], process.env)
    : process.env.DOCKER_HOST;
  if (!host || !/^unix:\/\/\/[^\r\n\0]+$/.test(host)) throw new Error("Owned Docker cleanup supports only the selected local Unix endpoint; no remote or guessed fallback");
  const url = new URL(host);
  if (url.host || url.search || url.hash || !statSync(decodeURIComponent(url.pathname)).isSocket()) throw new Error("Selected Docker Unix endpoint is unavailable");
  const reference = { binary, fingerprint: identity, host, daemonId: "" };
  reference.daemonId = await dockerCommand(reference, ["info", "--format", "{{.ID}}"]);
  if (!/^[a-zA-Z0-9:_-]{3,128}$/.test(reference.daemonId)) throw new Error("Native Docker did not provide a daemon identity");
  return reference;
}

interface ProcessInfo { pid: number; group: number; session: number; startTime: string; state: string; uid: number }
function processInfo(pid: number): ProcessInfo | undefined {
  try {
    const info = statSync(`/proc/${pid}`);
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/);
    if (!/^\d+$/.test(fields[19] ?? "")) throw new Error("Unrecognized native process identity");
    return { pid, group: Number(fields[2]), session: Number(fields[3]), startTime: fields[19], state: fields[0], uid: info.uid };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
}
function processIds(): number[] {
  const ids = readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number);
  if (ids.length > 16_384) throw new Error("Process ownership scan exceeds its bound; no guessed process kill");
  return ids;
}
function marked(pid: number, marker: Buffer): boolean {
  try {
    const data = readFileSync(`/proc/${pid}/environ`);
    let index = data.indexOf(marker);
    while (index !== -1) {
      const end = index + marker.length;
      if ((index === 0 || data[index - 1] === 0) && (end === data.length || data[end] === 0)) return true;
      index = data.indexOf(marker, index + 1);
    }
  } catch (error) {
    if (!["ENOENT", "ESRCH", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  return false;
}
interface LinuxSignals {
  symbols: {
    pidfd_open(pid: number, flags: number): number;
    pidfd_send_signal(fd: number, signal: number, info: null, flags: number): number;
    __errno_location(): Pointer | bigint | null;
  };
  close(): void;
}

function linuxSignals(): LinuxSignals {
  if (process.platform !== "linux") throw new Error("Owned process groups require Linux pidfd process-group signaling");
  const [major, minor] = release().split(".").map(Number);
  if (major < 6 || major === 6 && minor < 9) throw new Error("Owned process groups require Linux 6.9+; unsafe PID-number signaling is not a fallback");
  return dlopen("libc.so.6", {
    pidfd_open: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 },
    pidfd_send_signal: { args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  } as const);
}
interface GroupHandle { pid: number; startTime: string; fd: number }

/** Adapter-owned leases only. This controller never adopts an arbitrary caller-supplied resource name. */
export class TestEnvironments {
  #signals?: LinuxSignals;
  #groups = new Map<string, Map<number, GroupHandle>>();
  constructor(private docker: DockerBackend = { reference: localDocker, execute: dockerCommand }) {}

  async begin(kind: TestEnvironment["kind"], ownerSessionId: string): Promise<TestEnvironment> {
    const lease: TestEnvironment = { id: randomUUID(), kind, ownerSessionId, createdAt: new Date().toISOString(), state: "active", attempts: [] };
    if (kind === "process") { this.#signals ??= linuxSignals(); lease.processGroups = []; }
    else lease.docker = { daemonId: (await this.docker.reference()).daemonId };
    return lease;
  }

  startup(lease: TestEnvironment): Record<string, unknown> {
    if (lease.kind === "process") return { environment: { [MARKER]: lease.id }, isolation: "Start a new session/process group, then environment track with its actual leader PID before verification" };
    if (lease.kind === "compose") return { composeProject: `omp-test-${lease.id.replaceAll("-", "")}` };
    return { dockerLabel: `${LABEL}=${lease.id}` };
  }

  #send(handle: GroupHandle, signal: number): boolean {
    this.#signals ??= linuxSignals();
    const api = this.#signals.symbols;
    if (api.pidfd_send_signal(handle.fd, signal, null, PIDFD_SIGNAL_PROCESS_GROUP) === 0) return true;
    const pointer = api.__errno_location();
    if (!pointer || typeof pointer === "bigint") throw new Error("Native pidfd signaling did not provide an addressable errno pointer");
    const error = ffiRead.i32(pointer);
    if (error === constants.errno.ESRCH) return false;
    throw new Error(`Owned process-group signaling failed (errno ${error}); no PID-number fallback`);
  }

  #open(id: string, pid: number, startTime: string): GroupHandle {
    const handles = this.#groups.get(id) ?? new Map<number, GroupHandle>();
    const existing = handles.get(pid);
    if (existing) {
      if (existing.startTime !== startTime) throw new Error("Recorded process identity changed; refusing adoption");
      return existing;
    }
    const before = processInfo(pid), own = processInfo(process.pid);
    if (!before || before.startTime !== startTime || before.group !== pid || before.uid !== process.getuid?.() || before.session === own?.session || pid <= 1) throw new Error("Cannot prove a live owned process-group leader; no guessed process kill");
    this.#signals ??= linuxSignals();
    const fd = this.#signals.symbols.pidfd_open(pid, 0);
    if (fd < 0) throw new Error("Cannot open the owned process-group leader pidfd");
    const handle = { pid, startTime, fd };
    try {
      const after = processInfo(pid);
      if (!after || after.startTime !== startTime || after.group !== pid || after.session !== before.session) throw new Error("Process identity changed while opening pidfd");
      this.#send(handle, 0); // Prove the actual kernel supports process-group flags.
      handles.set(pid, handle); this.#groups.set(id, handles);
      return handle;
    } catch (error) { closeSync(fd); throw error; }
  }

  track(lease: TestEnvironment, pid: number): { pid: number; startTime: string } {
    if (lease.kind !== "process" || lease.state !== "active") throw new Error("Only an active process lease can register its leader");
    const info = processInfo(pid);
    if (!info || info.pid !== info.group || info.pid !== info.session || !marked(pid, Buffer.from(`${MARKER}=${lease.id}`))) throw new Error("Process registration requires the fresh ownership marker and a new session/group leader");
    this.#open(lease.id, pid, info.startTime);
    return { pid, startTime: info.startTime };
  }

  async #dockerCleanup(lease: TestEnvironment, stopped: string[], errors: string[]): Promise<void> {
    const reference = await this.docker.reference();
    if (!lease.docker || reference.daemonId !== lease.docker.daemonId) throw new Error("Selected Docker daemon changed; refusing cleanup of another daemon");
    const [key, value] = lease.kind === "compose"
      ? ["com.docker.compose.project", `omp-test-${lease.id.replaceAll("-", "")}`] : [LABEL, lease.id];
    const select = ["--quiet", "--no-trunc", "--filter", `label=${key}=${value}`];
    const raw = await this.docker.execute(reference, ["ps", "--all", ...select]);
    const ids = raw ? raw.split(/\s+/) : [];
    if (ids.length > 64 || ids.some(id => !CONTAINER_ID.test(id))) throw new Error("Owned Docker selection is invalid or exceeds its bound");
    const owned: string[] = [];
    for (const id of ids) {
      const labels: unknown = JSON.parse(await this.docker.execute(reference, ["inspect", "--format", "{{json .Config.Labels}}", id]));
      if (object(labels)[key] !== value) errors.push(`Container ${id} did not retain the issued ownership label; not stopped`);
      else owned.push(id);
    }
    if (owned.length) {
      try { await this.docker.execute(reference, ["stop", "--time", "1", ...owned]); }
      catch (error) { errors.push(message(error)); }
    }
    const running = new Set((await this.docker.execute(reference, ["ps", ...select])).split(/\s+/).filter(Boolean));
    for (const id of owned) {
      if (running.has(id)) errors.push(`Owned container ${id} is still running`);
      else stopped.push(id);
    }
    for (const id of running) if (!owned.includes(id)) errors.push(`An additional owned container is still running: ${id}`);
    // Deliberately no rm, down, prune, network deletion, volume or image operation.
  }

  async #processCleanup(lease: TestEnvironment, stopped: string[], errors: string[]): Promise<void> {
    const observed = processIds().map(processInfo).filter((info): info is ProcessInfo => !!info);
    const byPid = new Map(observed.map(info => [info.pid, info]));
    const marker = Buffer.from(`${MARKER}=${lease.id}`);
    const known = new Map((lease.processGroups ?? []).map(group => [group.pid, group]));
    for (const info of observed) {
      if (info.uid !== process.getuid?.() || !marked(info.pid, marker)) continue;
      if (known.has(info.group) || this.#groups.get(lease.id)?.has(info.group)) continue;
      const leader = byPid.get(info.group);
      if (leader && marked(leader.pid, marker) && leader.group === leader.pid) known.set(leader.pid, { pid: leader.pid, startTime: leader.startTime });
      else if (!known.has(info.group) && !this.#groups.get(lease.id)?.has(info.group)) errors.push(`Tagged process ${info.pid} lost its unregistered group leader; ownership recovery is incomplete`);
    }
    for (const handle of this.#groups.get(lease.id)?.values() ?? []) known.set(handle.pid, handle);
    const handles: GroupHandle[] = [];
    for (const group of known.values()) {
      try {
        if (!this.#groups.get(lease.id)?.has(group.pid) && !processInfo(group.pid)) {
          if (observed.some(info => info.group === group.pid && !["Z", "X"].includes(info.state))) throw new Error("Group leader exited before its pidfd could be recovered; refusing a numeric group kill");
          continue;
        }
        handles.push(this.#open(lease.id, group.pid, group.startTime));
      } catch (error) { errors.push(`Process group ${group.pid}: ${message(error)}`); }
    }
    const live = (handle: GroupHandle) => this.#send(handle, 0);
    for (const handle of handles) this.#send(handle, constants.signals.SIGTERM);
    const wait = async (ms: number) => {
      const end = Date.now() + ms;
      while (handles.some(live) && Date.now() < end) await delay(25);
    };
    await wait(1000);
    for (const handle of handles) if (live(handle)) this.#send(handle, constants.signals.SIGKILL);
    await wait(1000);
    const remaining = processIds().map(processInfo).filter((info): info is ProcessInfo => !!info && !["Z", "X"].includes(info.state));
    for (const handle of handles) {
      if (live(handle) && remaining.some(info => info.group === handle.pid)) errors.push(`Owned process group ${handle.pid} is still running`);
      else {
        stopped.push(`process-group:${handle.pid}`);
        this.#groups.get(lease.id)?.delete(handle.pid); closeSync(handle.fd);
      }
    }
    if (!this.#groups.get(lease.id)?.size) this.#groups.delete(lease.id);
  }

  async cleanup(lease: TestEnvironment): Promise<TestEnvironmentCleanup> {
    const stopped: string[] = [], errors: string[] = [];
    try {
      if (lease.kind === "process") await this.#processCleanup(lease, stopped, errors);
      else await this.#dockerCleanup(lease, stopped, errors);
    } catch (error) { errors.push(message(error)); }
    return { at: new Date().toISOString(), stopped, errors };
  }

  close(): void {
    for (const handles of this.#groups.values()) for (const handle of handles.values()) closeSync(handle.fd);
    this.#groups.clear(); this.#signals?.close(); this.#signals = undefined;
  }
}
