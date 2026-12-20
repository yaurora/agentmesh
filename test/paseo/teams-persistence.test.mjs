import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { entry, serverHost } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

test("server persists teams in TeamStateReplica, imports paseo-agent-team JSON, and publishes normalized capability manifest", async t => {
  const node = await startNode(t, "tcp", "mbp");
  const settings = {
    nodeTransport: "tcp",
    nodePort: node.server.address().port,
    allowCloneMissingRepos: true,
    allowedProjectIds: ["p1"],
  };
  const paseo = {
    projects: {
      async list() {
        return { projects: [{ projectId: "p1", projectDisplayName: "Checkout", projectRootPath: "/Users/me/private/checkout" }] };
      },
    },
    providers: {
      async listAvailable() { return { providers: [{ provider: "codex", available: true }, { provider: "claude", available: true }] }; },
      async listModels(p) { return { models: [{ id: p + "-v1", isDefault: true, isSelectable: true }] }; },
      async listModes() { return { modes: [{ id: "auto-review" }, { id: "default" }] }; },
    },
  };
  const host = await serverHost(t, node.dataDir, {
    settings,
    paseo,
    async execCommand(cmd, args) {
      if (cmd === "git" && args[0] === "config") return { stdout: "git@github.com:Acme/Checkout-API.git\n" };
      return { stdout: "" };
    },
  });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));

  // Manifest exposes normalized repository IDs and NEVER leaks local paths
  const manifest = await host.rpc("mesh.manifest");
  assert.deepEqual(manifest.repositories, ["github.com/acme/checkout-api"]);
  assert.equal(manifest.allowClone, true);
  assert.equal(manifest.providers.length, 2);
  assert.doesNotMatch(JSON.stringify(manifest), /\/Users\/me\/private/);

  // Save a persistent team
  const saved = await host.rpc("mesh.teams.save", {
    slug: "core-eng",
    name: "Core Engineering",
    leadMemberId: "lead",
    repositories: ["github.com/acme/checkout-api"],
    members: [
      { id: "lead", name: "Lead Architect", instructions: "Coordinate.", providerChoices: [{ provider: "claude" }], placement: { kind: "auto" }, maxConcurrent: 2 },
      { id: "be", name: "Nova", role: "Backend Engineer", avatar: "Code", stack: "PostgreSQL", memoryInstructions: "Remember conventions.", instructions: "Ship API.", reportsTo: "lead", providerChoices: [{ provider: "codex" }], placement: { kind: "auto" }, maxConcurrent: 3 },
    ],
  });
  assert.equal(saved.name, "Core Engineering");
  const { revision, ...copy } = saved;
  assert.equal(saved.members[1].stack, "PostgreSQL");
  assert.equal(saved.members[1].memoryInstructions, "Remember conventions.");
  const edited = await host.rpc("mesh.teams.save", { ...copy, expectedRevision: revision,
    members: [copy.members[0], { ...copy.members[1], role: "Reviewer" }] });
  assert.equal(edited.members[1].role, "Reviewer");
  await assert.rejects(host.rpc("mesh.teams.save", { ...copy, expectedRevision: revision }));
  await assert.rejects(host.rpc("mesh.teams.save", { ...copy, members: [copy.members[0], { ...copy.members[1], reportsTo: "be" }] }));

  const competing = await Promise.allSettled(["Left", "Right"].map(name =>
    host.rpc("mesh.teams.save", { ...copy, expectedRevision: edited.revision, name })));
  assert.equal(competing.filter(r => r.status === "fulfilled").length, 1);
  assert.match(competing.find(r => r.status === "rejected").reason.message, /changed/);

  // One-time import from paseo-agent-team JSON
  const imported = await host.rpc("mesh.teams.import", {
    raw: {
      name: "Mobile QA",
      orchestrator: "qa-lead",
      roles: [
        { id: "qa-lead", name: "QA Lead", provider: "claude", instructions: "Verify builds." },
        { id: "ios", name: "iOS Tester", provider: "codex", folders: ["ios/Tests"] },
      ],
    },
  });
  assert.equal(imported.team.leadMemberId, "qa-lead");
  assert.deepEqual(imported.importedFolders["iOS Tester"], ["ios/Tests"]);

  const listed = await host.rpc("mesh.teams.list");
  assert.equal(listed.teams.length, 2);
  assert.deepEqual(listed.teams.map(item => item.slug).sort(), ["core-eng", "mobile-qa"]);
});

test("Pulse Mesh client renders persistent teams, ADR-0007 conflict resolution, 4-tab Inspector, and machine inspector", async t => {
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const resolved = [], saves = [];
  let revision = "rev-1";
  const library = { status: "ready", revision: 1, values: { profiles: [] },
    async save(values) { this.values = values; this.revision++; return true; } };
  let Screen, push;
  const noop = () => () => {};
  const dispose = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": {
      SidebarRow: "SidebarRow", ScrollView: "ScrollView", Icon: "Icon", ProviderIcon: "ProviderIcon",
      SettingsSelect: "SettingsSelect", TextInput: "TextInput",
      Modal: Object.assign(({ open, children }) => (open ? children : null), { Content: "ModalContent" }),
      useToast: () => ({ show: () => {}, error: () => {} }),
    },
    "@getpaseo/plugin/client": {
      useSubscription(contract, _, onEvent) {
        push = payload => onEvent(contract.event.parse(payload));
        return { status: "live" };
      },
      useRpc: contract => async input => {
        if (contract.name === "mesh.peers") {
          return {
            ready: true, localPeerId: "mbp",
            peers: [{ peerId: "studio", labels: { host: "Mac Studio", os: "darwin", arch: "arm64" }, services: [{ type: "mcp", name: "paseo" }] }],
          };
        }
        if (contract.name === "mesh.status") return { ready: true, localPeerId: "mbp" };
        if (contract.name === "mesh.links") return { links: [], members: [{ peerId: "studio", name: "Mac Studio", service: "paseo" }], projects: [], projectsUnavailable: false, unattended: false };
        if (contract.name === "mesh.teams.save") { saves.push(contract.input.parse(input)); return {}; }
        if (contract.name === "mesh.teams.list") {
          return {
            teams: [{
              id: "t1", slug: "core-eng", name: "Core Engineering", leadMemberId: "lead",
              process: ["plan", "build", "verify"], defaultTools: ["git"], defaultSkills: [],
              repositories: ["github.com/acme/checkout-api"],
              members: [{ id: "be", name: "Nova", role: "Backend Engineer", reportsTo: "lead", instructions: "", providerChoices: [], launchModePolicy: {}, requiredTools: [], requiredSkills: [], placement: {kind: "auto"}, maxConcurrent: 2 }, { id: "lead", name: "Lead Architect", instructions: "", providerChoices: [], launchModePolicy: {}, requiredTools: [], requiredSkills: [], placement: { kind: "auto" }, maxConcurrent: 2 }],
              revision,
            }],
            conflicts: resolved.length ? [] : [{
              entityId: "team:core:be",
              field: "effort",
              competing: [
                { changeId: "c1", authorPeerId: "mbp", value: "high" },
                { changeId: "c2", authorPeerId: "studio", value: "medium" },
              ],
            }],
            memoryCount: 14,
          };
        }
        if (contract.name === "mesh.teams.resolve-conflict") {
          resolved.push(input);
          return { ok: true };
        }
        if (contract.name === "mesh.task-action") {
          assert.ok(["activity", "exchanges"].includes(input.action));
          return { entries: [], conversation: { worker: "nova", lead: "lead", peerId: "studio",
            meshTaskId: "m1", revision: 1, serverId: "paseo-studio",
            exchanges: [{ direction: "to-worker", at: new Date().toISOString() }],
            relay: { peerId: "test", role: "Sage", phase: "Testing", exchanges: [{ direction: "to-worker", at: new Date().toISOString() }] },
            messages: input.action === "exchanges" ? [] : [{ at: new Date().toISOString(), text: "Checking retry limits" }] } };
        }
        if (contract.name === "mesh.paired") return { peerIds: [] };
        if (contract.name === "mesh.introduce-machine") return { local: "mbp", peerId: "studio", name: "Mac Studio", service: "paseo", introducedAt: 1, introducedBy: "registry" };
        return contract.output.parse({});
      },
      useAgent: () => null,
      useSettings: setting => setting.id === "member-library" ? library : { status: "loading" },
    },
  })({
    addScreen(item) { Screen = item.Component; return noop(); },
    addSidebarHeaderItem: noop, addSettingsScreen: noop, addWorkspacePanel: noop,
    addComposerPillItem: noop, addComposerItem: noop, onNotificationOpen: noop,
  });

  const opened = [];
  let root;
  t.after(async () => { await act(async () => root?.unmount()); client.clear(); dispose(); });
  const theme = {
    colors: {
      surface0: "#06090F", surface1: "#0C111B", surface2: "#131B2A", border: "#334155",
      foreground: "#F1F5F9", foregroundMuted: "#7C8DA6", accent: "#22D3EE", accentForeground: "#032029",
      statusSuccess: "#10B981", statusWarning: "#F59E0B", statusDanger: "#FB7185",
    },
    fontSize: { sm: 12, base: 14, lg: 16, xl: 20 },
  };
  const renderScreen = compact => h(query.QueryClientProvider, { client }, h(Screen, {
      host: { id: "mbp", label: "MacBook Pro" }, navigation: { openAgent: ref => opened.push(ref) }, layout: { platform: "web", compact }, theme, params: {},
    }));
  await act(async () => { root = create(renderScreen(false)); });

  const text = () => root.root.findAllByType("Text").map(n => n.children.join("")).join(" ");
  const press = async label => {
    await act(async () => {
      const btn = root.root.findAllByType("Pressable").find(b =>
        b.props.accessibilityLabel === label || b.findAllByType("Text").some(x => x.children.join("") === label));
      assert.ok(btn, `Expected button: ${label}`);
      await btn.props.onPress();
    });
  };

  // Inspect hardware from the selected machine
  await press("Machines");
  await press("Inspect machine · Mac Studio");
  assert.match(text(), /Mac Studio/);
  assert.match(text(), /darwin · arm64/);

  // Switch to Teams -> Persistent Teams bar + ADR-0007 conflict resolution + 4-tab Inspector
  await press("Teams");
  const snapshot = {
    tasks: [],
    runs: [{
      id: "r1", owner: "mbp", lead: "lead", workspaceId: "ws", title: "Checkout", revision: 1, total: 1, completed: 0,
      team: { id: "t1", name: "Core Engineering" },
      schedule: { source: "Core Engineering", digest: "b".repeat(64), maxParallel: 1, requirements: [] },
      members: [{ id: "be", rosterId: "be", role: "Backend Engineer", peerId: "studio", provider: "codex" }],
      tasks: [{
        id: "t1", memberId: "be", title: "Guard retries", projectId: "checkout", state: "working",
        requires: [], waiting: [], attempts: [], confirmedProvider: "codex", protocol: "mcp", meshTaskId: "m1", agentId: "nova", assignmentRevision: 1,
        relayed: { role: "QA", peerId: "worker", phase: "Test results", state: "working", asOf: new Date().toISOString() },
      }],
    }],
  };
  snapshot.runs.push({ ...snapshot.runs[0], id: "other", title: "Unassigned job", schedule: undefined });
  await act(async () => push(snapshot));

  await t.waitFor(async () => {
    await act(async () => { await new Promise(r => setImmediate(r)); });
    assert.match(text(), /Core Engineering/);
    assert.match(text(), /Team-state edit conflict/);
  });

  assert.doesNotMatch(text(), /Guard retries|Create team run|Import .agents/);
  await press("Live");
  assert.match(text(), /Last 15 minutes/);
  assert.match(text(), /Guard retries/);
  assert.doesNotMatch(text(), /Unassigned job/);
  assert.equal(root.root.findAllByProps({ accessibilityLabel: "Live member · Nova" }).length, 1);
  assert.doesNotMatch(text(), /Backend Engineer → Lead Architect/);
  await t.waitFor(async () => {
    await act(async () => { await new Promise(r => setImmediate(r)); });
    assert.ok(root.root.findAllByProps({ accessibilityLabel: "lead → Nova" }).length);
  });
  assert.equal(root.root.findAllByProps({ accessibilityLabel: "QA → Backend Engineer · Test results" }).length, 0);
  assert.doesNotMatch(text(), /Checking retry limits/);
  await press("Inspect session · Guard retries");
  await t.waitFor(async () => {
    await act(async () => { await new Promise(r => setImmediate(r)); });
    assert.match(text(), /Checking retry limits/);
  });
  assert.match(text(), /Nova → Sage/);
  await press("Open worker chat");
  assert.deepEqual(opened, [{ agentId: "nova", serverId: "paseo-studio" }]);
  await press("Inspect assignment");
  assert.doesNotMatch(text(), /Member library|New profile/);
  await press("Overview");
  await press("Teams");
  await press("Back to team");
  assert.match(text(), /Last 15 minutes/);
  assert.match(text(), /Current task/);
  await press("Member library");
  assert.match(text(), /New profile/);
  const type = (label, value) => act(async () => root.root.findByProps({ accessibilityLabel: label }).props.onChangeText(value));
  await press("New profile");
  await type("Name", "Nova");
  await type("Role", "Backend");
  await act(async () => root.root.findByProps({ label: "Preferred executor" }).props.onValueChange("pi"));
  await press("Save profile");
  assert.deepEqual(JSON.parse(JSON.stringify(library.values.profiles)), [{ id: library.values.profiles[0].id, name: "Nova", role: "Backend",
    avatar: "User", providerChoices: [{ provider: "pi" }], requiredSkills: [], requiredTools: [], instructions: "" }]);
  await press("Edit profile · Nova");
  await act(async () => root.root.findByProps({ label: "Preferred executor" }).props.onValueChange("claude"));
  await press("Save profile");
  assert.deepEqual(library.values.profiles[0].providerChoices.map(p => p.provider), ["claude", "pi"]);
  await press("Edit profile · Nova");
  await type("Name", "Old name");
  await press("Member library");
  assert.equal(root.root.findByProps({ accessibilityLabel: "Name" }).props.value, "Old name");
  assert.ok(root.root.findByProps({ accessibilityLabel: "Add to Core Engineering" }).props.disabled);
  library.revision++;
  await press("Save profile");
  assert.equal(library.values.profiles[0].name, "Nova");
  assert.match(text(), /library changed/i);
  await press("Org chart");
  assert.match(text(), /Lead Architect/);
  await press("Edit team member");
  await type("Role", "Product lead");
  revision = "rev-2";
  await act(async () => { await client.invalidateQueries({queryKey:["agentmesh","mbp","mesh.teams.list"]}); });
  await press("Save member");
  assert.equal(saves.length, 0);
  assert.match(text(), /changed/i);
  await press("Cancel");
  await act(async () => root.update(renderScreen(true)));
  await press("Inspect member · Nova");
  assert.match(text(), /Lead Architect/);
  assert.match(text(), /Guard retries/);
  await press("Edit team member");
  await press("Mac Studio");
  await press("Save member");
  assert.deepEqual(saves.pop().members.find(m => m.id === "be").placement, { kind: "pinned", machines: ["studio"] });
  await act(async () => root.update(renderScreen(false)));
  await press("Switch team");
  await press("New team");
  await type("Persistent team name", "Payments");
  await type("Repository ID", "github.com/acme/payments");
  await press("Review Squad · Implementer + Independent Auditor");
  assert.equal(saves.length, 0);
  await press("Choose members");
  await press("Nova");
  await press("Create team");
  assert.equal(saves[0].name, "Payments");
  assert.deepEqual(saves[0].repositories, ["github.com/acme/payments"]);
  assert.deepEqual(saves[0].members.map(m => m.name), ["Lead Auditor","Implementer","Nova"]);
  await press("Switch team");
  await press("New team");
  await press("Library members only");
  await type("Persistent team name", "Library team");
  await press("Nova");
  await press("Create team");
  assert.equal(saves[1].members.length, 1);
  assert.equal(saves[1].leadMemberId, library.values.profiles[0].id);
  assert.equal(saves[1].members[0].reportsTo, undefined);
  await press("Keep high (mbp)");
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].value, "high");
  assert.deepEqual(resolved[0].parents, ["c1", "c2"]);

  // Open task inspector and switch across Pulse Mesh 4-tab focus bar
  await press("Live");
  await press("Inspect session · Guard retries");
  await press("Inspect assignment");

  assert.match(text(), /Provider & Execution/);
  await press("Inspector · Recovery");
  assert.match(text(), /No verified checkpoint/);
  await press("Inspector · All");
  assert.match(text(), /Confirmed · codex/);
  const replacement = structuredClone(snapshot);
  replacement.runs[0].tasks[0].meshTaskId = "m2";
  await act(async () => push(replacement));
  assert.match(text(), /This attempt is no longer current/);
});
