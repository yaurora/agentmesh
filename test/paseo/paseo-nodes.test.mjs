import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { onlineManager } from "@tanstack/react-query";
import { act, useSyncExternalStore } from "react";
import { mergePaseoNodes } from "@agentmesh/core";
import { mergeClientPaseoNodes } from "../../packages/paseo-plugin/shared/paseo-nodes.ts";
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

// The host picker mounts one selected screen. Its App directory changes independently.
function appDirectory(initial, getPaseoClient = assert.fail) {
  let hosts = initial;
  const listeners = new Set();
  const subscribe = listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return {
    sdk: { useHosts: () => useSyncExternalStore(subscribe, () => hosts), getPaseoClient },
    update: next => act(async () => { hosts = next; listeners.forEach(listener => listener()); }),
  };
}

test("Paseo nodes isolate routed failures and dispose each opened client without a Mesh hub", async t => {
  const hosts = [
    host("build", "  Builder  "), host("sleep", "https://192.168.1.7/CANARY", "offline"),
    host("disabled", "Bad\nCANARY", "disabled"), host("error", "Failed", "error"),
    host("reject", "Unreachable"), host("throws", "Unavailable"),
    { ...host("mismatch", "Changed identity", "online"),
      error: { code: "server_id_mismatch", message: "CANARY https://192.168.1.8" } },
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
  assert.equal(snapshot.total, 7);
  assert.equal(snapshot.nodes.length, 8);
  assert.deepEqual(snapshot.nodes[0], snapshot.self);
  assert.equal(snapshot.self.name, "This Paseo host");
  const rows = new Map(snapshot.nodes.map(row => [row.serverId, row]));
  assert.equal(rows.get("build").name, "Builder");
  assert.equal(rows.get("mismatch").status, "error");
  assert.equal(rows.get("mismatch").capabilities, undefined);
  assert.equal(routed.includes("mismatch"), false);
  assert.doesNotMatch(JSON.stringify(snapshot), /server_id_mismatch/);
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

test("PN-01: select the restrictive daemon route before opening any duplicate clients", async t => {
  const opened = [];
  const hosts = [
    host("blocked", "Desktop"), host("allowed", "Builder"),
    { ...host("blocked", "Retired", "disabled"), registrationId: "hst_retired" },
    { ...host("allowed", "Alias"), registrationId: "hst_alias" },
  ];
  const server = await serverHost(t, undefined, { paseo: { hosts: {
    list: async () => ({ self: { serverId: "local" }, hosts }),
    async client(id) {
      opened.push(id);
      return { ...capabilities("healthy", 2), async dispose() {} };
    },
  } } });
  const { total, nodes } = await server.rpc("mesh.paseo-nodes", { includeCapabilities: true });
  assert.equal(total, 4);
  assert.deepEqual(opened, ["allowed"]);
  assert.equal(nodes.length, 3);
  const blocked = nodes.find(row => row.serverId === "blocked");
  assert.equal(blocked.enabled, false);
  assert.equal(blocked.status, "disabled");
  assert.equal(blocked.capabilities, undefined);
  assert.equal(nodes.find(row => row.serverId === "allowed").capabilities.projectCount, 2);
});

test("PN-01: routing and reads share 5000 ms even when disposal hangs", async t => {
  const late = Promise.withResolvers();
  const slow = Promise.withResolvers();
  const disposed = [], reads = [];
  const ids = ["late", "slow", "fast"];
  const server = await serverHost(t, undefined, { paseo: {
    ...capabilities("local", 1),
    hosts: {
      list: async () => ({ self: { serverId: "local" }, hosts: ids.map(id => host(id, id)) }),
      async client(id) {
        if (id === "late") await late.promise;
        if (id === "slow") await new Promise(resolve => setTimeout(resolve, 4000));
        const remote = capabilities("healthy", 3);
        const snapshot = remote.providers.snapshot;
        remote.providers.snapshot = async () => {
          reads.push(id);
          if (id === "slow") await slow.promise;
          return snapshot();
        };
        return { ...remote, dispose() {
          disposed.push(id);
          return new Promise(() => {});
        } };
      },
    },
  } });
  await t.waitFor(async () => assert.notEqual((await server.rpc("mesh.status")).error?.code, "STARTING"));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  let result;
  const pending = server.rpc("mesh.paseo-nodes").then(value => { result = value; });
  await flush();
  t.mock.timers.tick(4000);
  await flush();
  assert.deepEqual(reads, ["fast", "slow"]);
  assert.deepEqual(disposed, ["fast"]);
  t.mock.timers.tick(999);
  await flush();
  assert.equal(result, undefined);
  t.mock.timers.tick(1);
  await flush();
  assert.ok(result, "response overdue at the shared 5000 ms deadline");
  await pending;
  const rows = new Map(result.nodes.map(row => [row.serverId, row.capabilities]));
  assert.equal(rows.get("fast").providers[0].id, "healthy");
  assert.equal(rows.get("fast").projectCount, 3);
  for (const id of ["late", "slow"]) {
    assert.equal(rows.get(id).error, "Capabilities unavailable");
    assert.deepEqual(rows.get(id).providers, []);
  }
  assert.deepEqual(disposed.sort(), ["fast", "slow"]);
  late.resolve();
  slow.reject(new Error("ssh://CANARY"));
  await flush();
  assert.deepEqual(disposed.sort(), ["fast", "late", "slow"]);
  assert.deepEqual(reads, ["fast", "slow"]);
  assert.doesNotMatch(JSON.stringify(result), /ssh:|CANARY/);
});

test("PN-01: a successful host does not wait for a stuck dispose or the deadline", async t => {
  const dispose = t.mock.fn(() => new Promise(() => {}));
  const server = await serverHost(t, undefined, { paseo: {
    hosts: {
      list: async () => ({ self: { serverId: "local" }, hosts: [host("remote", "Desktop")] }),
      client: async () => ({ ...capabilities("healthy", 4), dispose }),
    },
  } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let result;
  const pending = server.rpc("mesh.paseo-nodes").then(value => { result = value; });
  await flush();
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(result?.nodes[1].capabilities.projectCount, 4);
  await pending;
});

test("PN-01: reversed duplicate ties agree across Core and client without granting App authority", () => {
  const self = { serverId: "local", linkKind: "self", name: "Laptop", status: "online", enabled: true };
  const daemonHosts = ["x", "y"].flatMap(id => [{
    serverId: "remote", registrationId: id, name: "Desk " + id, status: "disabled", enabled: false, linkKind: "daemon-linked",
  }, {
    ...self, serverId: "tie", registrationId: "same", name: "Tie", linkKind: "daemon-linked",
    capabilities: { observedAt: 10, projectCount: 2, providers: [{ id, ready: true, modes: [], models: [] }] },
  }]);
  const appHosts = ["a", "b"].map(id => ({
    ...self, serverId: "remote", hostId: id, name: "App " + id, linkKind: "app-only",
    capabilities: { observedAt: 10, projectCount: 7, providers: [{ id, ready: true, modes: [], models: [] }] },
  }));
  const expected = mergePaseoNodes({ self, daemonHosts, appHosts });
  for (const merge of [mergePaseoNodes, mergeClientPaseoNodes]) {
    for (const daemon of [daemonHosts, [...daemonHosts].reverse()]) {
      for (const app of [appHosts, [...appHosts].reverse()]) {
        assert.deepEqual(merge({ self, daemonHosts: daemon, appHosts: app }), expected);
      }
    }
  }
  assert.equal(expected.length, 3);
  assert.match(expected.find(row => row.serverId === "tie").capabilities.providers[0].id, /^[xy]$/);
  const remote = expected.find(row => row.serverId === "remote");
  assert.match(remote.hostId, /^[ab]$/);
  assert.equal(remote.linkKind, "daemon-linked");
  assert.equal(remote.status, "disabled");
  assert.equal(remote.enabled, false);
  assert.equal(remote.capabilities, undefined);
  assert.match(remote.name, /^Desk /);
});

test("PN-01: App-only probes check identity, isolate errors and reacquire the App API on refresh", async t => {
  let recovered = false;
  const borrowed = [], reads = [];
  const app = appDirectory([
    { serverId: "self", label: "Laptop", status: "online" },
    { serverId: "worker", label: "Worker", status: "online" },
    { serverId: "failure", label: "ssh://CANARY", status: "online" },
    { serverId: "waiting", label: "Starting", status: "connecting" },
    { serverId: "sleep", label: "Idle", status: "idle" },
  ], id => {
    borrowed.push(id);
    if (id === "failure") throw new Error("ssh://CANARY");
    return {
      hosts: { list: async () => ({ self: { serverId: recovered ? id : "another-server" } }) },
      get providers() { reads.push(id); return capabilities("workerProvider", 2).providers; },
      projects: capabilities("workerProvider", 2).projects,
    };
  });
  const server = await serverHost(t, null, { paseo: {
    hosts: { list: async () => ({ self: { serverId: "self", label: "Laptop" }, hosts: [] }) },
  } });
  const ui = clientHost(t, server.rpc, app.sdk);
  const view = await ui.render(ui.screens.get("mesh").Component, props(false));
  await expectText(t, view, /Capabilities unavailable.*Capabilities unavailable/);
  assert.doesNotMatch(visible(view), /CANARY|ssh:|workerProvider/);
  assert.deepEqual(borrowed.splice(0).sort(), ["failure", "worker"]);
  assert.deepEqual(reads, []);
  recovered = true;
  await press(view, "Refresh hosts");
  await expectText(t, view, /Worker.*workerProvider.*2 projects/);
  assert.deepEqual(borrowed.sort(), ["failure", "worker"]);
  assert.deepEqual(reads, ["worker"]);
  assert.match(visible(view), /Paseo host .*Capabilities unavailable/);
  assert.doesNotMatch(visible(view), /CANARY|ssh:/);
});

for (const compact of [true, false]) {
  test("PN-01: one selected screen follows four App hosts and borrows only online App-only clients · " + compact, async t => {
    const appHosts = [
      { serverId: "local", label: "Laptop", status: "online" },
      { serverId: "relay", label: "Studio", status: "online" },
      { serverId: "win", label: "Windows", status: "online" },
      { serverId: "container", label: "Container", status: "online" },
    ];
    const borrowed = [];
    const app = appDirectory(appHosts, id => {
      borrowed.push(id);
      return { ...capabilities(id + "Provider", 7), hosts: { list: async () => ({ self: { serverId: id } }) } };
    });
    const server = await serverHost(t, null, { paseo: {
      ...capabilities("localProvider", 1),
      hosts: {
        list: async () => ({ self: { serverId: "local", label: "Laptop" }, hosts: [host("relay", "mac-a")] }),
        client: async () => ({ ...capabilities("relayProvider", 6), async dispose() {} }),
      },
    } });
    const ui = clientHost(t, server.rpc, app.sdk);
    const view = await ui.render(ui.screens.get("mesh").Component, props(compact));
    for (const tab of ["Overview", "Machines"]) {
      if (tab === "Machines") await press(view, tab);
      await expectText(t, view, /4 online/);
      await expectText(t, view, /Container.*containerProvider \(2 models\).*7 projects/);
      await expectText(t, view, /Windows.*winProvider \(2 models\).*7 projects/);
      assert.match(visible(view), /mac-a/);
      assert.match(visible(view), /Studio/);
      assert.equal(visible(view).match(/Daemon linked/g)?.length, 1);
      assert.equal(visible(view).match(/App connected/g)?.length, 2);
      assert.doesNotMatch(visible(view), /CANARY|hidden|inactive/);
      assert.deepEqual(borrowed.splice(0).sort(), ["container", "win"]);
    }
    await app.update([...appHosts.slice(0, 2), { ...appHosts[2], status: "offline" }]);
    await expectText(t, view, /2 online/);
    assert.match(visible(view), /Windows.*Unreachable/);
    assert.doesNotMatch(visible(view), /Container|App connected|winProvider|7 projects/);
    assert.deepEqual(borrowed, []);
    await app.update(appHosts.slice(0, 3));
    await expectText(t, view, /3 online.*Windows.*winProvider/);
    assert.deepEqual(borrowed, ["win"]);
    assert.deepEqual((await server.rpc("mesh.peers")).nodes.map(n => n.serverId), ["local", "relay"]);
  });

  for (const status of ["offline", "disabled"]) {
    test("PN-01: App presence preserves " + status + " daemon route (" + (compact ? "compact" : "wide") + ")", async t => {
      const borrowed = [];
      const directory = appDirectory([], id => { borrowed.push(id); throw new Error("Unexpected App probe"); });
      async function mount(id, name, remote = []) {
        const self = { serverId: id, name, status: "online", enabled: true, linkKind: "self" };
        if (id === "remote") self.capabilities = {
          observedAt: Date.now(), projectCount: 17, providers: [{ id: "appProvider", ready: true, models: [], modes: [] }],
        };
        const client = clientHost(t, async rpc => {
          if (rpc === "mesh.peers") return { ready: false, peers: [] };
          assert.equal(rpc, "mesh.paseo-nodes");
          return { observedAt: Date.now(), self, nodes: [self, ...remote], total: remote.length };
        }, directory.sdk);
        const view = await client.render(client.screens.get("mesh").Component,
          { ...props(compact), host: { id: "app-" + id, label: name } });
        await press(view, "Machines");
        await expectText(t, view, /This machine/);
        return { view, client };
      }
      const { view } = await mount("local", "Laptop", [{
        serverId: "remote", registrationId: "saved", name: "Saved desktop",
        enabled: status !== "disabled", status, linkKind: "daemon-linked",
      }]);
      const route = status === "disabled" ? /Saved desktop.*Disabled/ : /Saved desktop.*Unreachable/;
      await expectText(t, view, route);
      const app = await mount("remote", "App desktop");
      await expectText(t, app.view, /appProvider.*17 projects/);
      await directory.update([{ serverId: "remote", label: "App desktop", status: "online" }]);
      await expectText(t, view, /App connected · Background route unavailable/);
      assert.match(visible(view), route);
      assert.match(visible(view), /1 online/);
      assert.doesNotMatch(visible(view), /App desktop|appProvider|17 projects/);
      await app.client.render(() => null, {});
      assert.match(visible(view), /App connected · Background route unavailable/);
      assert.deepEqual(borrowed, []);
      await directory.update([]);
      assert.match(visible(view), route);
      assert.doesNotMatch(visible(view), /App connected|Background route unavailable/);
    });
  }

  test("Machines follows the App directory across views by server ID without Mesh (" + (compact ? "compact" : "wide") + ")", async t => {
    let failed = false;
    const laptop = { serverId: "first", label: "Laptop", status: "online" };
    const directory = appDirectory([laptop], id => ({
      ...capabilities("otherCodex", 4), hosts: { list: async () => ({ self: { serverId: id } }) },
    }));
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
      }, directory.sdk);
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
    await directory.update([laptop, { serverId: "second", label: "Twin", status: "online" }]);
    const second = await mount("second", "Twin", [host("first", "Linked laptop")]);
    await expectText(t, view, /App connected/);
    assert.equal(visible(view).match(/\bTwin\b/g)?.length, 2);
    assert.match(visible(second.view), /Linked laptop.*Daemon linked/);
    assert.doesNotMatch(visible(second.view), /App connected/);
    await second.client.render(() => null, {});
    assert.match(visible(view), /App connected.*otherCodex/);
    await directory.update([laptop]);
    await expectText(t, view, /2 online/);
    assert.doesNotMatch(visible(view), /App connected/);
    assert.equal(visible(view).match(/\bTwin\b/g)?.length, 1);
    const online = onlineManager.isOnline();
    try {
      await act(async () => onlineManager.setOnline(false));
      await press(view, "Refresh hosts");
      await expectText(t, view, /Paseo host status unknown/);
      assert.doesNotMatch(visible(view), /Twin|Laptop|This machine|Daemon linked|codex|claude/);
    } finally {
      await act(async () => onlineManager.setOnline(online));
    }
    await expectText(t, view, /Twin.*Daemon linked.*claude/);
    failed = true;
    await press(view, "Refresh hosts");
    await expectText(t, view, /Paseo host status unknown/);
    assert.doesNotMatch(visible(view), /Twin|Laptop|This machine|Daemon linked|App connected|codex|claude|CANARY|ssh:/);
  });
}
