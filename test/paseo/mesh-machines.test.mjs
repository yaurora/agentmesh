import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { entry, serverHost } from "./host.mjs";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

async function hostPair(t) {
  const mk = async (local, remote) => {
    const node = await startNode(t, "tcp", local);
    node.catalog.mcp = [{ peer_id: remote, srv_name: "paseo", labels: { host: remote.toUpperCase() } }];
    const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["repo"] };
    const host = await serverHost(t, node.dataDir, {
      settings,
      paseo: { projects: { async list() { return { projects: [{ projectId: "repo", projectDisplayName: "Repo", projectRootPath: "/tmp/repo" }] }; } } },
    });
    await t.waitFor(async () => assert.ok((await host.rpc("mesh.status")).ready));
    const target = { port: host.bridgePort, token: await readFile(host.tokenFile, "utf8") };
    return { local, remote, node, host, target };
  };
  const a = await mk("alpha", "beta");
  const b = await mk("beta", "alpha");
  a.node.targets.set("/mesh/beta/mcp/paseo", b.target);
  b.node.targets.set("/mesh/alpha/mcp/paseo", a.target);
  return { a, b };
}

test("two hosts introduced via mesh.introduce-machine record each other without exposing credentials and allow removal", async t => {
  const { a, b } = await hostPair(t);

  // Strict schema rejects any credentials / pairing secrets
  await assert.rejects(a.host.rpc("mesh.introduce-machine", {
    local: "alpha", peerId: "beta", serverId: "srv-beta", name: "Beta", service: "paseo",
    method: "registry", password: "secret",
  }));

  const introA = await a.host.rpc("mesh.introduce-machine", {
    local: "alpha", peerId: "beta", serverId: "srv-beta", name: "Beta", service: "paseo", method: "registry",
  });
  assert.equal(introA.peerId, "beta");
  assert.equal(introA.introducedBy, "registry");

  const introB = await b.host.rpc("mesh.introduce-machine", {
    local: "beta", peerId: "alpha", serverId: "srv-alpha", name: "Alpha", service: "paseo", method: "registry",
  });
  assert.equal(introB.peerId, "alpha");

  const listA = await a.host.rpc("mesh.machines", { local: "alpha" });
  assert.equal(listA.machines.length, 1);
  assert.equal(listA.machines[0].peerId, "beta");
  assert.doesNotMatch(JSON.stringify(listA), /password|relayKey|pairingUrl|token/i);

  // Explicit removal removes on both reachable hosts
  await a.host.rpc("mesh.remove-machine", { local: "alpha", peerId: "beta" });
  assert.equal((await a.host.rpc("mesh.machines", { local: "alpha" })).machines.length, 0);
  assert.equal((await b.host.rpc("mesh.machines", { local: "beta" })).machines.length, 0);
});

test("two plugin client installations in one simulated Paseo app auto-introduce their hosts with zero credentials", async t => {
  const { a, b } = await hostPair(t);
  const rpcLogs = [];

  async function mountClient(hostObj, id, label) {
    const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    let Screen;
    const noop = () => () => {};
    const dispose = entry("index.client.tsx", {
      "@tanstack/react-query": query,
      "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
      "@getpaseo/plugin/client/ui": {
        SidebarRow: "SidebarRow", ScrollView: "ScrollView", Icon: "Icon", ProviderIcon: "ProviderIcon",
        SettingsSelect: "SettingsSelect", TextInput: "TextInput",
        Modal: Object.assign(() => null, { Content: "ModalContent" }),
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "@getpaseo/plugin/client": {
        useSubscription: () => ({ status: "live" }),
        useRpc: contract => async input => {
          rpcLogs.push({ host: id, name: contract.name, input });
          return contract.output.parse(await hostObj.rpc(contract.name, input));
        },
        useAgent: () => null,
        useSettings: () => ({ status: "loading" }),
      },
    })({
      addScreen(item) { Screen = item.Component; return noop(); },
      addSidebarHeaderItem: noop, addSettingsScreen: noop, addWorkspacePanel: noop,
      addComposerPillItem: noop, addComposerItem: noop, onNotificationOpen: noop,
    });
    let root;
    t.after(async () => { await act(async () => root?.unmount()); client.clear(); dispose(); });
    await act(async () => {
      root = create(h(query.QueryClientProvider, { client }, h(Screen, {
        host: { id, label }, layout: { platform: "web", compact: false },
        theme: { colors: { surface0: "#000", surface1: "#111", surface2: "#222", border: "#333", foreground: "#fff", foregroundMuted: "#999", accent: "#0ff", accentForeground: "#000", statusSuccess: "#0f0", statusWarning: "#ff0", statusDanger: "#f00" } },
        params: {},
      })));
    });
    return root;
  }

  await mountClient(a.host, "host-alpha", "MacBook Pro");
  await mountClient(b.host, "host-beta", "Mac Studio");

  await t.waitFor(async () => {
    const ma = await a.host.rpc("mesh.machines", { local: "alpha" });
    const mb = await b.host.rpc("mesh.machines", { local: "beta" });
    assert.equal(ma.machines.length, 1);
    assert.equal(mb.machines.length, 1);
    assert.equal(ma.machines[0].peerId, "beta");
    assert.equal(mb.machines[0].peerId, "alpha");
  }, { timeout: 2000 });

  assert.doesNotMatch(JSON.stringify(rpcLogs), /password|relayKey|pairingUrl|bearer|secret/i);
});
