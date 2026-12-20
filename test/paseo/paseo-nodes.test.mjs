import assert from "node:assert/strict";
import { test } from "node:test";
import { clientHost, expectText, press, props, visible } from "./client-host.mjs";
import { serverHost } from "./host.mjs";

function host(serverId, label, status = "online") {
  return { serverId, registrationId: "hst_" + serverId, label, status, enabled: status !== "disabled",
    targetDescription: "ssh://CANARY", error: { message: "CANARY" } };
}

function capabilities(provider, count) {
  return {
    providers: { snapshot: async () => ({ entries: [
      { provider, enabled: true, status: "ready",
        models: [{ id: "fast", isDefault: true }, { id: "full" }, { id: "hidden", isSelectable: false }],
        modes: [{ id: "review" }, { id: "edit" }] },
      { provider: "inactive", enabled: false, status: "ready", models: [], modes: [] },
    ] }) },
    projects: { list: async () => ({ projects: Array.from({ length: count }, () => ({ projectRootPath: "/CANARY" })) }) },
  };
}

test("Paseo nodes isolate routed failures and dispose each opened client without a Mesh hub", async t => {
  const hosts = [
    host("build", "  Builder  "), host("sleep", "https://192.168.1.7/CANARY", "offline"),
    host("disabled", "Bad\nCANARY", "disabled"), host("error", "Failed", "error"),
    host("reject", "Unreachable"), host("throws", "Unavailable"),
  ];
  const routed = [], disposed = [], inspected = [];
  const server = await serverHost(t, undefined, { paseo: {
    ...capabilities("codex", 2),
    hosts: {
      list: async () => ({ self: { serverId: "local", label: "Bad\tCANARY" }, hosts }),
      async client(id) {
        routed.push(id);
        if (id === "reject") throw new Error("ssh://CANARY");
        const remote = capabilities("claude", 3);
        const snapshot = remote.providers.snapshot;
        remote.providers.snapshot = async () => {
          inspected.push(id);
          if (id === "throws") throw new Error("CANARY");
          return snapshot();
        };
        return { ...remote, async dispose() { disposed.push(id); } };
      },
    },
  } });
  await t.waitFor(async () => assert.notEqual((await server.rpc("mesh.status")).error?.code, "STARTING"));
  assert.equal((await server.rpc("mesh.peers")).ready, false);
  const snapshot = await server.rpc("mesh.paseo-nodes", { includeCapabilities: true });
  assert.equal(snapshot.total, 6);
  assert.equal(snapshot.nodes.length, 7);
  assert.deepEqual(snapshot.nodes[0], snapshot.self);
  assert.equal(snapshot.self.name, "This Paseo host");
  const rows = new Map(snapshot.nodes.map(row => [row.serverId, row]));
  assert.equal(rows.get("build").name, "Builder");
  assert.doesNotMatch(JSON.stringify(snapshot), /CANARY|ssh:|https:|192\.168|hidden/);
  for (const [id, provider, count] of [["local", "codex", 2], ["build", "claude", 3]]) {
    const { providers, projectCount } = rows.get(id).capabilities;
    assert.equal(projectCount, count);
    assert.deepEqual(providers.filter(p => p.ready), [
      { id: provider, ready: true, models: ["fast", "full"], defaultModel: "fast", modes: ["review", "edit"] },
    ]);
  }
  for (const id of ["sleep", "disabled", "error"]) {
    assert.equal(rows.get(id).status, id === "sleep" ? "offline" : id);
    assert.equal(rows.get(id).capabilities, undefined);
  }
  for (const id of ["reject", "throws"]) {
    assert.equal(rows.get(id).capabilities.error, "Capabilities unavailable");
    assert.deepEqual(rows.get(id).capabilities.providers, []);
  }
  assert.deepEqual(routed.sort(), ["build", "reject", "throws"]);
  assert.deepEqual(inspected.sort(), ["build", "throws"]);
  assert.deepEqual(disposed.sort(), ["build", "throws"]);
});

for (const compact of [true, false]) {
  test("Machines merges mounted Paseo nodes by server ID without Mesh (" + (compact ? "compact" : "wide") + ")", async t => {
    let failed = false;
    async function mount(id, label, hosts) {
      const server = await serverHost(t, undefined, { paseo: {
        ...capabilities("codex", 2),
        hosts: {
          list: async () => ({ self: { serverId: id, label }, hosts }),
          client: async () => ({ ...capabilities("claude", 3), async dispose() {} }),
        },
      } });
      const client = clientHost(t, (name, input) => {
        if (name === "mesh.peers") return { ready: false, peers: [], error: { code: "UNREADY", message: "No hub" } };
        if (name === "mesh.paseo-nodes" && id === "first" && failed) throw new Error("ssh://CANARY");
        return server.rpc(name, input);
      });
      const view = await client.render(client.screens.get("mesh").Component,
        { ...props(compact), host: { id: "app-" + id, label } });
      await press(view, "Machines");
      await expectText(t, view, /This machine/);
      return { client, view };
    }
    const { view } = await mount("first", "Laptop", [host("third", "Twin")]);
    await expectText(t, view, /Daemon linked.*claude \(2 models\).*3 projects/);
    assert.match(visible(view), /codex \(2 models\).*2 projects/);
    assert.doesNotMatch(visible(view), /inactive|App connected/);
    const second = await mount("second", "Twin", [host("first", "Linked laptop")]);
    await expectText(t, view, /App connected/);
    assert.equal(visible(view).match(/\bTwin\b/g)?.length, 2);
    assert.match(visible(second.view), /Linked laptop.*Daemon linked/);
    assert.doesNotMatch(visible(second.view), /App connected/);
    await second.client.render(() => null, {});
    await expectText(t, view, /2 online/);
    assert.doesNotMatch(visible(view), /App connected/);
    assert.equal(visible(view).match(/\bTwin\b/g)?.length, 1);
    failed = true;
    await press(view, "Refresh hosts");
    await expectText(t, view, /Paseo host status unknown/);
    assert.doesNotMatch(visible(view), /Twin|Laptop|This machine|Daemon linked|App connected|codex|claude|CANARY|ssh:/);
  });
}
