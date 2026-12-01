import { test } from "bun:test";
import { readlinkSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const pythonCases = [
  ["drift", "IP drift aborts live binary traffic and denies new CONNECT without auto-rearm"],
  ["loss", "Lost egress aborts both TCP ends and never falls back"],
  ["cancellation", "Client cancellation closes its upstream without disabling other requests"],
  ["persistence", "Failed state persistence cannot leave an armed proxy"],
  ["stale-dns", "A completed stale DNS lookup cannot forward after trip"],
  ["slow-probe", "Slow successful witnesses are not mistaken for process suspend"],
  ["destinations", "Private metadata IPv6 and non-HTTPS destinations cannot escape"],
  ["profiles", "Direct alternate chained and insecure profiles are refused"],
  ["installer", "Isolated install refuses foreign files and uninstall preserves native auth"],
  ["admission", "Missing root enforcement denies launch before touching the general upstream"],
  ["root-policy-paths", "Root policy refuses a real user-writable portable browser installation"],
  ["uds-identity", "Unix gateway identity is verified before CONNECT and correct-owner binary traffic works"],
  ["selected-export", "Happ selected export removes direct routes and refuses ambiguous encrypted alternatives"],
  ["real-sandbox", "Actual launcher isolates IPv4 IPv6 DNS sysfs and DBus with system resolver symlinks"],
  ["approved-set", "Approved IPv4 set retains known exits but unknown or empty observations abort real streams"],
  ["country-review", "Explicit colleague exits require exact per-address country review without owner-country assumptions"],
  ["browser-scope", "Browser listener refuses arbitrary private and insecure destinations while preserving protected binary traffic"],
] as const;

async function execute(command: string[], isolated = false): Promise<void> {
  const env: Record<string, string | undefined> = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
  delete env.OMP_PRIVACY_HOST_NETNS;
  if (isolated) {
    env.OMP_PRIVACY_TEST_HOST_NETNS = readlinkSync("/proc/self/ns/net");
    env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "/tmp/bun-transpiler";
  }
  const child = Bun.spawn(command, { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const [status, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  // The child contains behavioral assertions against real sockets/files. The
  // native reporter owns test results; no scenario emits synthetic JUnit/JSON.
  if (status !== 0) throw new Error(`Scenario exited ${status}\n${stdout}\n${stderr}`);
  if (stdout.trim()) console.log(stdout.trim());
}

for (const [scenario, name] of pythonCases) {
  test(name, () => execute(["python3", "tests/scenarios.py", scenario]), 15_000);
}

test("Outside native fetch and preconnect are denied while unrelated requests retain their body", () => execute([
  "bwrap", "--unshare-user", "--unshare-net", "--ro-bind", "/", "/", "--tmpfs", "/sys",
  "--tmpfs", "/tmp", "--tmpfs", "/run", "--proc", "/proc", "--dev", "/dev",
  process.execPath, resolve(root, "tests/extension-case.ts"),
], true), 15_000);

for (const [scenario, uid, name] of [
  ["global", "0", "Persistent kernel output deny emits no IPv4 or IPv6 provider TCP packet"],
  ["worker", "0", "Dedicated gateway UID can reach only its pinned peer, not a direct provider"],
  ["network-event", "0", "A real namespace address event trips active traffic even with the same observed exit"],
] as const) {
  test(name, () => execute(scenario === "worker" ? [
    "unshare", "--map-user=1", "--map-group=1", "--keep-caps", "--net",
    "python3", "tests/kernel_scenarios.py", scenario,
  ] : [
    "bwrap", "--unshare-user", "--unshare-net", "--uid", uid, "--gid", uid,
    "--cap-add", "CAP_NET_ADMIN", "--cap-add", "CAP_NET_RAW", "--ro-bind", "/", "/",
    "--tmpfs", "/sys", "--tmpfs", "/tmp", "--tmpfs", "/run", "--proc", "/proc", "--dev", "/dev",
    "python3", "tests/kernel_scenarios.py", scenario,
  ], true), 15_000);
}

for (const browser of ["firefox", "zen", "chrome"] as const) {
  test(`Managed ${browser} routes Claude through the armed gateway without direct fallback`,
    () => execute(["python3", "-B", "tests/browser_scenarios.py", browser]), 65_000);
}

test("Portable-browser uninstall preserves edited policies and recovers a partial owned inode", () => execute([
  "bwrap", "--unshare-user", "--unshare-net", "--unshare-pid", "--uid", String(process.getuid!()), "--gid", String(process.getgid!()),
  "--ro-bind", "/", "/", "--tmpfs", "/sys", "--tmpfs", "/tmp", "--tmpfs", "/run",
  "--proc", "/proc", "--dev", "/dev", "python3", "-B", "tests/owned_scenarios.py", "browser",
], true), 15_000);

test("Privileged partial-install recovery removes only owned files and its real kernel table", () => execute([
  "bwrap", "--unshare-user", "--unshare-net", "--unshare-pid", "--uid", "0", "--gid", "0",
  "--cap-add", "CAP_NET_ADMIN", "--cap-add", "CAP_SYS_ADMIN",
  "--tmpfs", "/", "--ro-bind", "/usr", "/usr",
  "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64", "--ro-bind", "/etc", "/etc",
  "--ro-bind", root, "/work", "--chdir", "/work", "--dir", "/run", "--dir", "/tmp",
  "--dir", "/sys", "--proc", "/proc", "--dev", "/dev",
  "/usr/bin/python3", "-B", "tests/owned_scenarios.py", "root",
], true), 15_000);

test("Owned browser and root upgrade preserves deny and foreign policy settings", async () => {
  await execute(["python3", "-B", "tests/upgrade_scenarios.py"]);
  await execute([
    "bwrap", "--unshare-user", "--unshare-net", "--unshare-pid", "--uid", "0", "--gid", "0",
    "--cap-add", "CAP_NET_ADMIN", "--cap-add", "CAP_SYS_ADMIN",
    "--tmpfs", "/", "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64", "--ro-bind", "/etc", "/etc",
    "--ro-bind", root, "/work", "--chdir", "/work", "--dir", "/run", "--dir", "/tmp",
    "--dir", "/sys", "--proc", "/proc", "--dev", "/dev",
    "/usr/bin/python3", "-B", "tests/owned_scenarios.py", "root",
  ], true);
}, 20_000);

test("Ordinary entry install restores the native symlink and refuses foreign changes", () => execute([
  "python3", "-B", "tests/default_scenarios.py", "installer",
]), 15_000);

test("Default view hides host network state and preserves explicit project files in real child processes", () => execute([
  "python3", "-B", "tests/default_scenarios.py", "view",
]), 20_000);

test("Session control broker rejects child arming and one-use registration replay", () => execute([
  "python3", "-B", "tests/control_scenarios.py",
]), 25_000);
