import { test } from "bun:test";
import assert from "node:assert/strict";
import { release } from "node:os";
import { TestEnvironments, type DockerBackend } from "../test-environments";
import { service } from "./test-environment-fixtures";

class DockerFixture implements DockerBackend {
  daemonId = "fixture-daemon";
  failStop = false;
  extraSelection?: string;
  readonly containers = new Map<string, { labels: Record<string, string>; running: boolean }>();
  readonly volumes = new Map([["pre-existing-data", "preserved contents"]]);
  readonly images = new Set(["pre-existing-image"]);
  async reference() { return { binary: "/fixture/docker", fingerprint: "fixture", host: "unix:///fixture.sock", daemonId: this.daemonId }; }
  async execute(_reference: unknown, args: string[]): Promise<string> {
    if (args[0] === "ps") {
      const filter = args[args.indexOf("--filter") + 1];
      assert.ok(filter.startsWith("label="));
      const separator = filter.indexOf("=", 6), key = filter.slice(6, separator), value = filter.slice(separator + 1);
      const ids = [...this.containers].filter(([, container]) => container.labels[key] === value && (args.includes("--all") || container.running)).map(([id]) => id);
      if (this.extraSelection && args.includes("--all")) ids.push(this.extraSelection);
      return ids.join("\n");
    }
    if (args[0] === "inspect") {
      const container = this.containers.get(args.at(-1)!); assert.ok(container);
      return JSON.stringify(container.labels);
    }
    if (args[0] === "stop") {
      if (this.failStop) throw new Error("Selected daemon refused stop");
      for (const id of args.slice(3)) { const container = this.containers.get(id); assert.ok(container); container.running = false; }
      return args.slice(3).join("\n");
    }
    throw new Error(`Unexpected/destructive daemon operation: ${args[0]}`);
  }
}

test("Owned Docker and Compose cleanup preserves foreign resources and all data", async () => {
  const docker = new DockerFixture(), resources = new TestEnvironments(docker);
  const owned = await resources.begin("docker", "owner"), compose = await resources.begin("compose", "owner");
  const label = String(resources.startup(owned).dockerLabel), separator = label.indexOf("=");
  const project = String(resources.startup(compose).composeProject);
  const ownId = "a".repeat(64), composeId = "b".repeat(64), foreignId = "c".repeat(64);
  docker.containers.set(ownId, { labels: { [label.slice(0, separator)]: label.slice(separator + 1) }, running: true });
  docker.containers.set(composeId, { labels: { "com.docker.compose.project": project }, running: true });
  docker.containers.set(foreignId, { labels: { "com.docker.compose.project": "omp-test-pre-existing" }, running: true });
  try {
    assert.deepEqual((await resources.cleanup(owned)).errors, []);
    assert.deepEqual((await resources.cleanup(compose)).errors, []);
    assert.equal(docker.containers.get(ownId)!.running, false);
    assert.equal(docker.containers.get(composeId)!.running, false);
    assert.equal(docker.containers.get(foreignId)!.running, true);
    assert.equal(docker.containers.size, 3, "Stopping must not delete even owned containers/data");
    assert.deepEqual([...docker.volumes], [["pre-existing-data", "preserved contents"]]);
    assert.deepEqual([...docker.images], ["pre-existing-image"]);

    const mismatch = await resources.begin("docker", "owner");
    docker.extraSelection = foreignId;
    const refused = await resources.cleanup(mismatch);
    assert.ok(refused.errors.some(error => error.includes("ownership label")));
    assert.equal(docker.containers.get(foreignId)!.running, true);
    docker.extraSelection = undefined;
    docker.daemonId = "different-daemon";
    assert.ok((await resources.cleanup(owned)).errors.some(error => error.includes("daemon changed")));
    assert.equal(docker.containers.get(foreignId)!.running, true);
  } finally { resources.close(); }
});

const [major, minor] = release().split(".").map(Number);
const processGroupsSupported = process.platform === "linux" && (major > 6 || major === 6 && minor >= 9);

test.skipIf(!processGroupsSupported)("Owned process cleanup preserves unrelated groups and process identity", async () => {
  const resources = new TestEnvironments(), recovered = new TestEnvironments();
  const owned = await resources.begin("process", "owner"), foreign = await resources.begin("process", "another-owner");
  const ownService = await service(resources.startup(owned), true);
  let foreignService;
  try {
    foreignService = await service(resources.startup(foreign));
    assert.ok(ownService.child.pid && foreignService.child.pid);
    owned.processGroups!.push(resources.track(owned, ownService.child.pid));
    foreign.processGroups!.push(resources.track(foreign, foreignService.child.pid));
    assert.equal(await (await fetch(ownService.url)).text(), "owned test service");
    const stale = structuredClone(owned);
    stale.processGroups![0].startTime = String(BigInt(stale.processGroups![0].startTime) + 1n);
    assert.ok((await recovered.cleanup(stale)).errors.some(error => error.includes("leader")));
    assert.equal(await (await fetch(ownService.url)).text(), "owned test service", "Stale identity must not stop another process");
    assert.deepEqual((await resources.cleanup(owned)).errors, []);
    await assert.rejects(fetch(ownService.url));
    assert.equal(await (await fetch(foreignService.url)).text(), "owned test service");
  } finally {
    try { await ownService.stop(); await foreignService?.stop(); }
    finally { resources.close(); recovered.close(); }
  }
}, 15_000);
