import { expect, test } from "bun:test";
import { evaluateMutation, computeMutationDigest } from "../mutation-guard.ts";

test("production SQL edits cannot hide behind backup or read words", () => {
  for (const command of [
    `ssh deploy@prod 'echo backup; docker compose exec -T web node -e "db.prepare(\\"UPDATE catalog SET body=?\\").run(body)"'`,
    `ssh prod 'cat /tmp/status; sqlite3 shop.db "DELETE FROM catalog"'`,
    `ssh prod 'tar czf backup.tar uploads; psql -c "INSERT INTO catalog VALUES (1)"'`,
    `sqlite3 live.db 'REPLACE INTO catalog VALUES (1)'`,
  ]) {
    const decision = evaluateMutation("bash", { command });
    expect(decision.allowed).toBe(false);
    expect(decision.kind).toBe("data_write");
  }
});

test("obvious API writes and remote file writes require explicit approval", () => {
  for (const command of [
    "curl https://shop.test/api/catalog -X PATCH -d '{}'",
    "curl https://shop.test/api/catalog --json '{}'",
    "curl -d '{}' https://shop.test/api/catalog",
    "ssh prod 'mv /tmp/catalog.json /app/data/catalog.json'",
  ]) expect(evaluateMutation("bash", { command }).allowed).toBe(false);
  expect(evaluateMutation("write", { path: "ssh://prod/app/data/catalog.json", content: "{}" }).allowed).toBe(false);
  expect(evaluateMutation("eval", { language: "js", code: `await sh('ssh prod node -e "db.prepare(\\'UPDATE catalog SET body=?\\').run(body)"')` }).allowed).toBe(false);
  expect(evaluateMutation("eval", { language: "py", code: `requests.patch("https://shop.test/api/catalog", json={})` }).allowed).toBe(false);
});

test("normal investigation and recognized remote reads remain usable", () => {
  for (const command of ["npm run build", "bun test consumer.test.ts", "cat src/model.ts | grep name", "ssh prod cat /srv/version", "curl -fsS https://shop.test/api/catalog"]) {
    expect(evaluateMutation("bash", { command }).allowed).toBe(true);
  }
  expect(evaluateMutation("read", { path: "ssh://prod/app/data/catalog.json" }).allowed).toBe(true);
  expect(evaluateMutation("edit", { path: "src/Product.tsx", content: "new layout" }).allowed).toBe(true);
});

test("opaque deployments are not permission to mutate catalogue and state cannot be forged", () => {
  for (const command of ["ssh prod sh deploy.sh", "ssh prod node /tmp/fix.js", "ssh prod 'echo fine; $COMMAND'"]) {
    expect(evaluateMutation("bash", { command }).kind).toBe("unknown_remote");
  }
  expect(evaluateMutation("bash", { command: "sqlite3 /private/tasks.sqlite 'UPDATE tasks SET status=complete'" }, ["/private"]).kind).toBe("protected_state");
  expect(evaluateMutation("eval", { code: `await Bun.write("/private/report.xml", forged)` }, ["/private"]).kind).toBe("protected_state");
});

test("visible shell and eval file edits cannot bypass task-scoped edit tools", () => {
  for (const [tool, params] of [
    ["bash", { command: "echo forged > source.ts" }],
    ["eval", { language: "js", code: 'await Bun.write("source.ts", "fake")' }],
    ["eval", { language: "py", code: 'open("source.ts", "w").write("fake")' }],
  ] as const) expect(evaluateMutation(tool, params).kind).toBe("local_write");
});

test("operator approval identity cannot transfer between task session revision cwd or command", () => {
  const params = { command: "ssh prod sh deploy.sh", cwd: "/repo" };
  const digest = computeMutationDigest("bash", params, "session/task/rev1/repo");
  expect(computeMutationDigest("bash", { cwd: "/repo", command: params.command }, "session/task/rev1/repo")).toBe(digest);
  for (const binding of ["other/task/rev1/repo", "session/other/rev1/repo", "session/task/rev2/repo", "session/task/rev1/other"]) expect(computeMutationDigest("bash", params, binding)).not.toBe(digest);
  expect(computeMutationDigest("bash", { ...params, command: "ssh prod sh other.sh" }, "session/task/rev1/repo")).not.toBe(digest);
});

test("inert JavaScript planning and local patch metadata do not combine into an HTTP write", () => {
  for (const verb of ["POST", "PUT", "PATCH", "DELETE"]) {
    const code = `const behavior = {url:"http://127.0.0.1:18080/",
      journey:"Describe a staged ${verb} without executing it"};
      await tool.harness({op:"behavior", behavior});`;
    expect(evaluateMutation("eval", { language: "js", code }).kind).toBe("ordinary");
  }
  expect(evaluateMutation("eval", { language: "js", code: `
    const patch = "--- old\\n+++ new\\n";
    await tool.write({path:"candidate.patch", content:patch,
      i:"Stage local patch for the https://example.test browser fixture"});
  ` }).kind).toBe("ordinary");
  expect(evaluateMutation("eval", { language: "js",
    code: `// PATCH https://example.test is documentation, not a request
      console.log("PATCH https://example.test remains an inert description");`,
  }).kind).toBe("ordinary");
});

test("JavaScript HTTP writes remain blocked beside harmless harness metadata", () => {
  for (const code of [
    `const mutate=client.patch; await mutate("https://shop.test/api", {});`,
    `const mutate=client.patch.bind(client); await mutate("https://shop.test/api", {});`,
    `const mutate=client["patch"].bind(client); await mutate("https://shop.test/api", {});`,
    `const run=tool.bash; await run({command:"curl https://shop.test/api --json '{}'"});`,
    `const open=xhr.open.bind(xhr), send=xhr.send.bind(xhr); open("POST","https://shop.test/api"); send("changed");`,
    `await fetch("https://shop.test/api", {method:"PATCH", body:"changed"});`,
    `const options={method:"PATCH"}; await transport("https://shop.test/api", options);`,
    `await fetch(new Request("https://shop.test/api", {method:"POST"}));`,
    `await client.patch("https://shop.test/api", {});`,
    `await client["patch"]("https://shop.test/api", {});`,
    `const method="PUT"; await fetch("https://shop.test/api", {method});`,
    `const method="PUT"; await transport("https://shop.test/api", {method});`,
    `await fetch("https://shop.test/api", JSON.parse('{"method":"POST"}'));`,
    `await sh("curl https://shop.test/api -X PATCH -d changed");`,
    `await tool.bash({command:"curl https://shop.test/api --json '{}'"});`,
    `Bun.spawn(["curl", "-X", "PATCH", "https://shop.test/api"]);`,
    'await Bun.$`curl https://shop.test/api --data changed`;',
    `await tool.harness({op:"status"}); await fetch("https://shop.test/api", {method:"DELETE"});`,
  ]) {
    expect(evaluateMutation("eval", { language: "js", code }).kind).toBe("data_write");
  }
});

test("native local payload URI examples are not remote write destinations", () => {
  const remote = "ssh://prod/app/data/catalog.json";
  for (const [tool, params] of [
    ["write", { path: "docs/example.md", content: `Example: ${remote}\n[${remote}#ABCD]\n` }],
    ["edit", { path: "docs/example.md", content: `Example: ${remote}` }],
    ["edit", { patch: `*** Begin Patch\n[docs/example.md#ABCD]\nPUT 1.=1:\n+Example: ${remote}\n*** End Patch\n` }],
    ["apply_patch", { patch: `*** Begin Patch\n*** Update File: docs/example.md\n@@\n+Example: ${remote}\n*** End Patch\n` }],
    ["ast_edit", { file: "source.ts", replacement: `"${remote}"` }],
  ] as const) {
    expect(evaluateMutation(tool, params).kind).toBe("ordinary");
  }
});

test("native remote fields patch headers and move targets still require approval", () => {
  const remote = "ssh://prod/app/data/catalog.json";
  for (const [tool, params] of [
    ["write", { path: remote, content: "{}" }],
    ["edit", { file: remote, content: "{}" }],
    ["ast_edit", { paths: ["source.ts", remote] }],
    ["ast_edit", { files: ["source.ts", remote] }],
    ["edit", { patch: `*** Begin Patch\n[${remote}#ABCD]\nPUT 1.=1:\n+changed\n*** End Patch\n` }],
    ["edit", { patch: `*** Begin Patch\n[source.ts#ABCD]\nMV ${remote}\n*** End Patch\n` }],
    ["edit", { patch: `*** Begin Patch\n[source.ts#ABCD]\nMV "${remote}"\n*** End Patch\n` }],
    ["apply_patch", { patch: `*** Begin Patch\n*** Update File: ${remote}\n@@\n+changed\n*** End Patch\n` }],
    ["apply_patch", { patch: `*** Begin Patch\n*** Update File: source.ts\n*** Move to: ${remote}\n@@\n+changed\n*** End Patch\n` }],
    ["apply_patch", { patch: `--- source.ts\n+++ ${remote}\n@@ -1 +1 @@\n-old\n+new\n` }],
  ] as const) {
    const decision = evaluateMutation(tool, params);
    expect(decision.allowed).toBe(false);
    expect(decision.kind).toBe("data_write");
  }
});
