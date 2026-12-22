import assert from "node:assert/strict";
import { act } from "react";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serverHost } from "./host.mjs";
import { clientHost, expectText, press, props, visible } from "./client-host.mjs";

const self = { serverId: "srv_laptop", label: "Laptop" };
const hosts = [{ serverId: "srv_build", label: "Builder", registrationId: "saved", enabled: true, status: "online" }];
const paseo = {
  hosts: { list: async () => ({ self, hosts }), client: async () => ({ ...capabilities("build"), dispose() {} }) },
  ...capabilities("laptop"),
};

function capabilities(name) {
  return {
    projects: { list: async () => ({ projects: [] }) },
    providers: { snapshot: async () => ({ entries: [{
      provider: "codex", enabled: true, status: "ready", modes: [{ id: "review" }],
      models: [{ id: name + "-model", isDefault: true }, { id: "private", isSelectable: false }],
    }] }) },
  };
}

test("Paseo Native neither registers team endpoints nor reads or changes historical team data", async t => {
  const home = await mkdtemp(join(tmpdir(), "mesh-only-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, "plugins", "agentmesh");
  await mkdir(dir, { recursive: true });
  const original = join(dir, "team-state.json");
  await writeFile(original, "unrelated historical state");
  const host = await serverHost(t, null, { home, paseo });
  assert.equal((await host.rpc("mesh.status")).runtime, "paseo");
  for (const method of ["mesh.teams.list", "mesh.teams.save", "mesh.teams.import", "mesh.teams.resolve-conflict", "mesh.propose-run"]) {
    assert.equal(host.hasRpc(method), false, method);
  }
  assert.deepEqual((await host.open()).tools.map(t => t.name), ["mesh_discover_peers"]);
  await assert.rejects(host.rpc("mesh.create-run", {
    title: "Review", lead: "local-agent", assignments: [{
      title: "Review", role: "Reviewer", peerId: "builder", service: "paseo", projectId: "repo", requires: [],
    }],
  }), /Task execution is unavailable/);
  await host.dispose();
  assert.equal(await readFile(original, "utf8"), "unrelated historical state");
  await assert.rejects(access(join(dir, "team-state-key.json")), { code: "ENOENT" });
  await assert.rejects(access(host.tokenFile), { code: "ENOENT" });
});

for (const compact of [false, true]) test("Native Mesh landing page, map, identity and provider details · " + (compact ? "compact" : "wide"), async t => {
  const server = await serverHost(t, null, { paseo });
  const app = [self, ...hosts, { serverId: "srv.qa", label: "QA" }, { serverId: "srv_studio", label: "Studio" }];
  const calls = [], probes = [];
  const ui = clientHost(t, (name, input) => {
    calls.push(name);
    return server.rpc(name, input);
  }, {
    useHosts: () => app.map(h => ({ ...h, status: "online" })),
    getPaseoClient: serverId => {
      probes.push(serverId);
      return { hosts: { list: async () => ({ self: { serverId } }) }, ...capabilities(serverId) };
    },
  });
  const view = await ui.render(ui.screens.get("mesh").Component, props(compact));
  await expectText(t, view, /4 online.*QA.*codex/);
  const tabs = () => view.root.findAllByType("Pressable").filter(p => p.props.accessibilityRole === "tab").map(p => p.props.accessibilityLabel);
  assert.deepEqual(tabs(), ["Machines", "Settings"]);
  assert.doesNotMatch(visible(view), /Overview|Teams|Create team|Member library|Add project|Reconnecting|private/);
  assert.equal(view.root.findAllByType("Pressable").find(p => p.props.accessibilityRole === "tab" &&
    p.props.accessibilityState.selected).props.accessibilityLabel, "Machines");
  await press(view, "Inspect machine · QA");
  await expectText(t, view, /Via app.*srv.qa/);
  await press(view, "Inspect provider · codex");
  assert.match(visible(view), /Default · srv.qa-model.*Modes · review/);
  assert.doesNotMatch(visible(view), /private|laptop-model|build-model/);
  await press(view, "Rename machine");
  await act(async () => view.root.findByType("TextInput").props.onChangeText("QA Laptop"));
  await press(view, "Save name");
  await expectText(t, view, /QA Laptop.*Reported name · QA · srv.qa/);
  await press(view, "Zoom in");
  await press(view, "Inspect machine · Builder");
  await press(view, "Inspect provider · codex");
  assert.match(visible(view), /srv_build.*Default · build-model/);
  assert.doesNotMatch(visible(view), /srv.qa-model/);
  await press(view, "Inspect this machine");
  await expectText(t, view, /srv_laptop/);
  await press(view, "Inspect machine · QA Laptop");
  await expectText(t, view, /QA Laptop/);
  assert.deepEqual([...new Set(probes)].sort(), ["srv.qa", "srv_studio"]);
  assert.deepEqual([...new Set(calls)].sort(), ["mesh.paseo-nodes", "mesh.peers"]);
});
