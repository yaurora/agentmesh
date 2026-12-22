import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry, serverHost } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

const darkTheme = {
  colors: {
    surface0: "#06090F", surface1: "#0C111B", surface2: "#131B2A", border: "#94A3B824",
    foreground: "#F1F5F9", foregroundMuted: "#7C8DA6", accent: "#22D3EE", accentForeground: "#032029",
    statusSuccess: "#10B981", statusWarning: "#F59E0B", statusDanger: "#FB7185",
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 20 },
};

const lightTheme = {
  colors: {
    surface0: "#F4F6FA", surface1: "#FFFFFF", surface2: "#E8EEF5", border: "#0F172A1A",
    foreground: "#0F172A", foregroundMuted: "#64748B", accent: "#0891B2", accentForeground: "#FFFFFF",
    statusSuccess: "#059669", statusWarning: "#D97706", statusDanger: "#DC2626",
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 20 },
};

const goalId = crypto.randomUUID();
const taskId = crypto.randomUUID();
const escalationId = crypto.randomUUID();
const publicKey = "K".repeat(59);
const baseCommit = "a".repeat(40);
const head = "b".repeat(40);
const digest = "c".repeat(64);
const common = { goalId, repoId: "org/repo", baseCommit, createdAt: 1, updatedAt: 2 };
const goal = { ...common, status: "active", objective: "Ship", acceptanceCriteria: [], guardrails: {} };
const summary = {
  ...common, status: "active", objectivePreview: "Ship", openEscalationCount: 0,
  taskCounts: { pending: 0, leased: 0, verifying: 1, repairing: 0, completed: 0, escalated: 0, failed: 0, canceled: 0 },
};
const task = {
  ...common, taskId, effectClass: "A", dependsOn: [], writeScope: ["src"], requirements: {},
  state: "verifying", currentEpoch: 3, attemptCount: 3, candidateHeadSha: head,
};
const escalation = {
  goalId, taskId, escalationId, status: "open", kind: "business_ambiguity", createdAt: 2,
  summary: "Clarify scope", evidenceRefs: [],
};
const event = {
  streamId: crypto.randomUUID(), revision: 1, anchorStatus: "ready", role: "cockpit",
  goals: [summary], openEscalations: [], activeWorkerAttempts: [], activeVerifications: [], recentFailovers: [],
};
const fleet = {
  workers: [{
    peerId: "builder", publicKey, fresh: true, registeredAt: 1, lastHeartbeatAt: 2,
    manifest: { peerId: "builder", os: "darwin", arch: "arm64", load: { active: 1, max: 3 }, providers: [], updatedAt: 2 },
  }],
  removals: [{ peerId: "retired", by: "operator", removedAt: 3 }],
};

async function mount(t, { compact = false, snapshot = {}, state = {}, notification, settings, evidence, goalReady } = {}) {
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const subscriptions = new Map();
  const calls = [], copies = [], errors = [];
  const payload = { ...event, ...snapshot };
  const replies = {
    "goal-state": { goal, tasks: [task], attempts: [], escalations: payload.openEscalations, verdicts: [], ...state },
    "list-workers": fleet,
    "submit-goal": { goalId, taskIds: [taskId], status: "active" },
    "resolve-escalation": { ...payload.openEscalations[0], status: "resolved", resolvedAt: 4 },
    "register-worker": { peerId: "new", registeredAt: 4 },
    "remove-worker": { peerId: "builder", by: "operator", removedAt: 4 },
    "readmit-worker": { peerId: "retired", readmittedAt: 4 },
    "mesh.repair-node": { state: "unavailable" },
    identity: { peerId: "local", publicKey, anchorConfigured: true, anchorPeerId: "anchor", role: "cockpit" },
  };
  let Screen, Settings, notify, tree, route, goalStateSchema;
  let status = "live";
  const noop = () => () => {};
  const api = {
    projects: { list: async () => ({ projects: [] }) },
    providers: { listAvailable: async () => ({ providers: [] }), listModels: async () => ({ models: [] }) },
  };
  const dispose = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", View: "View", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": {
      ...Object.fromEntries(["SettingsCard", "SettingsSection", "SettingsInput", "SettingsSelect",
        "SettingsAction", "SettingsRow", "SettingsSwitch", "ScrollView"].map(name => [name, name])),
      Modal: Object.assign(({ open, children }) => open ? children : null, { Content: "ModalContent" }),
      copyText: async value => copies.push(value),
      useToast: () => ({ show() {}, error: message => errors.push(message) }),
    },
    "@getpaseo/plugin/client": {
      usePaseo: () => api,
      useSettings: () => settings ?? { status: "loading" },
      useSubscription(contract, _, send) {
        subscriptions.set(contract.name, value => send(contract.event.parse(value)));
        return { status: contract.name === "mesh.anchor.events" ? status : "live" };
      },
      useRpc: contract => async input => {
        if (contract.name === "mesh.paseo-nodes") {
          const self = { serverId: "local", name: "Laptop", linkKind: "self", enabled: true, status: "online" };
          return { self, nodes: [self], observedAt: 1 };
        }
        if (contract.name === "mesh.links") return { links: [], projects: [], projectsUnavailable: false, unattended: false };
        if (contract.name === "mesh.peers") return { ready: true, localPeerId: "local", peers: [] };
        const name = contract.name.replace(/^mesh\.anchor\./, "");
        calls.push([name, input]);
        contract.input.parse(input);
        if (name === "goal-state") goalStateSchema = contract.output;
        if (name === "goal-state" && goalReady) await goalReady;
        return contract.output.parse(name === "goal-evidence" ? await evidence(input) : replies[name]);
      },
    },
  })({
    addScreen(item) { Screen = item.Component; return noop(); },
    addSettingsScreen(item) { Settings = item.Component; return noop(); },
    onNotificationOpen(fn) { notify = fn; return noop(); },
    addSidebarHeaderItem: noop, addWorkspacePanel: noop, addComposerItem: noop, addComposerPillItem: noop,
  });
  t.after(async () => {
    await act(async () => tree?.unmount());
    client.clear();
    dispose();
    assert.deepEqual(errors, []);
  });
  if (notification) notify({ event: { data: notification }, openScreen: target => { route = target; } });
  const render = () => act(async () => {
    const view = h(query.QueryClientProvider, { client }, h(settings ? Settings : Screen, {
      host: { id: "local", label: "Laptop" }, params: route?.params ?? {},
      layout: { compact, platform: compact ? "ios" : "web" }, theme: compact ? lightTheme : darkTheme,
    }));
    if (tree) tree.update(view);
    else tree = create(view);
  });
  await render();
  assert.deepEqual(calls, []);
  const send = value => act(async () => subscriptions.get("mesh.anchor.events")(value));

  const all = type => tree.root.findAllByType(type);
  const button = label => all("Pressable").filter(n => n.props.accessibilityLabel === label).at(-1);
  const press = label => act(async () => {
    const node = button(label);
    assert.ok(node && !node.props.disabled, label);
    await node.props.onPress();
  });
  if (!settings && !route) await press("Tasks");
  if (!settings && (!route || route.params?.goalId)) await send(payload);
  const fill = (label, value) => act(async () => {
    const node = all("TextInput").find(n => n.props.accessibilityLabel.startsWith(label));
    assert.ok(node && node.props.editable, label);
    node.props.onChangeText(value);
  });
  return {
    all, button, press, fill, calls, copies, route,
    parseGoalState: state => goalStateSchema.parse(state),
    async close() { await act(async () => tree.unmount()); tree = undefined; client.clear(); },
    text: () => all("Text").map(node => node.children.join("")).join(" "),
    inputs: name => calls.filter(([rpc]) => rpc === name).map(([, input]) => input),
    async lock(reason) {
      if (["error", "closed"].includes(reason)) {
        status = reason;
        await render();
      } else await send({ ...payload, revision: 2, ...(reason === "worker" ? { role: reason } : { anchorStatus: reason }) });
    },
  };
}

for (const compact of [false, true]) test("Tasks presents Anchor work without duplicate KPIs · " + (compact ? "mobile light" : "desktop dark"), async t => {
  const ui = await mount(t, { compact });
  assert.equal(ui.button("Tasks").props.accessibilityState.selected, true);
  assert.doesNotMatch(ui.text(), /Anchor Status|Active Goals|Submit Goal/);
  for (const node of ui.all("Text")) {
    assert.ok(node.props.style?.color, node.children.join(""));
    assert.equal(typeof node.props.style.fontSize, "number");
  }
});

test("notification selects the requested goal and highlights its exception", async t => {
  const ui = await mount(t, {
    notification: { goalId, escalationId },
    snapshot: { goals: [{ ...summary, goalId: crypto.randomUUID() }, summary], openEscalations: [escalation] },
  });
  assert.deepEqual(ui.route, { screenId: "mesh", params: { view: "cockpit", goalId, escalationId } });
  assert.equal(ui.button("Select Goal org/repo " + goalId.slice(0, 10)).props.accessibilityState.selected, true);
  assert.match(ui.text(), /Deep-linked/);
  assert.deepEqual(ui.inputs("goal-state"), [{ goalId }]);
});

test("invalid notification IDs fall back to Mesh", async t => {
  const ui = await mount(t, { notification: { goalId: "invalid", escalationId: "bad" } });
  assert.deepEqual(ui.route, { screenId: "mesh" });
  assert.equal(ui.button("Machines").props.accessibilityState.selected, true);
  assert.doesNotMatch(ui.text(), /Deep-linked/);
});

for (const [reason, message] of [
  ["error", /subscription disconnected/i], ["closed", /subscription disconnected/i],
  ["unreachable", /Anchor is unreachable/], ["disabled", /Delivery Anchor is disabled/], ["worker", /Worker Node Mode \(Read-Only\)/],
]) test("Cockpit locks operator actions · " + reason, async t => {
  const ui = await mount(t, { snapshot: { openEscalations: [escalation] } });
  await ui.press("Delivery details");
  await ui.fill("Clarification Note", "approved scope");
  assert.deepEqual(ui.inputs("list-workers"), [{}]);
  const labels = ["Cancel Goal", "Register Worker", "Remove", "Readmit", "Clarify & Resume", "Cancel", "Refresh Workers"];
  for (const label of labels) assert.ok(ui.button(label) && !ui.button(label).props.disabled, label);
  const before = ui.calls.slice();
  await ui.lock(reason);
  assert.match(ui.text(), message);
  assert.match(ui.text(), /Controls locked/);
  for (const label of labels) {
    const node = ui.button(label);
    if (reason === "disabled" || reason === "worker") assert.equal(node, undefined);
    else {
      assert.equal(node.props.disabled, true, label);
      await act(async () => node.props.onPress());
    }
  }
  assert.equal(ui.all("ModalContent").length, 0);
  assert.deepEqual(ui.inputs("list-workers"), [{}]);
  assert.deepEqual(ui.calls, before);
});

test("Tasks never offers a standalone goal composer", async t => {
  const ui = await mount(t, { snapshot: { goals: [] } });
  assert.equal(ui.button("Submit Goal"), undefined);
  assert.deepEqual(ui.inputs("submit-goal"), []);
});

test("autonomy timeline, verdict independence and on-demand evidence including server refusals", async t => {
  const recentFailovers = ["lease_expired", "fenced"].map((status, i) => ({
    status, goalId, taskId, attemptId: crypto.randomUUID(), epoch: i + 1, workerPeerId: "worker", lastHeartbeatAt: 5,
  }));
  const attempts = recentFailovers.map(item => ({
    ...item, leaseId: crypto.randomUUID(), leaseExpiresAt: 10, startedAt: 1, milestoneSeq: 1,
  }));
  const binary = "d".repeat(64), unrelated = "e".repeat(64);
  const verdicts = ["different_peer", "same_peer_fresh_worktree"].map((independence, i) => ({
    goalId, taskId, independence, verifierPeerId: i ? "worker" : "reviewer", verdictId: crypto.randomUUID(),
    candidateHeadSha: head, candidateAttemptId: crypto.randomUUID(), verificationAttemptId: crypto.randomUUID(),
    epoch: 3, repairRound: i, passed: !!i, submittedAt: 10 + i, summary: i ? "Fixed" : "Regression",
    evidenceRefs: i ? [binary, unrelated] : [],
    checks: [{ id: "ci", kind: "command", label: "Unit", status: i ? "passed" : "failed", exitCode: i ? 0 : 7,
      summary: "CI result", ...(!i ? { evidenceRef: digest } : {}) }],
  }));
  const ui = await mount(t, {
    snapshot: { recentFailovers }, state: { attempts, verdicts },
    evidence(input) {
      if (input.digest === binary) throw new Error("400 INVALID_RESPONSE binary");
      if (input.digest === unrelated) throw new Error("403 FORBIDDEN unrelated");
      return { ...input, text: "Trace [REDACTED]", bytes: 75000, truncated: true, redacted: true };
    },
  });
  assert.deepEqual(ui.inputs("goal-state"), [{ goalId }]);
  await ui.press("Delivery details");
  for (const part of ["1 lease_expired", "1 fenced", "Auto-failover · Lease expired", "Auto-failover · Fenced",
    "Independent peer", "Same peer · fresh worktree", "Verification Verdicts", "Regression", "Fixed", "exit 7", "exit 0"]) {
    assert.ok(ui.text().includes(part), part);
  }
  assert.deepEqual(ui.inputs("goal-evidence"), []);
  const expected = [];
  for (const [ref, message] of [[digest, "Trace [REDACTED]"], [binary, "400 INVALID_RESPONSE binary"], [unrelated, "403 FORBIDDEN unrelated"]]) {
    await ui.press("Inspect Evidence " + ref.slice(0, 10));
    expected.push({ goalId, digest: ref });
    assert.deepEqual(ui.inputs("goal-evidence"), expected);
    assert.ok(ui.text().includes(message), message);
    if (ref === digest) {
      for (const part of ["75000 bytes", "Truncated", "Redacted"]) assert.ok(ui.text().includes(part), part);
    } else {
      assert.match(ui.text(), /Evidence unavailable/);
      assert.doesNotMatch(ui.text(), /Trace/);
    }
    await ui.press("Close");
  }
});

const repair = {
  repairRound: 2, lastVerificationFailure: { verdictId: crypto.randomUUID(), failedHeadSha: head, repairRound: 2,
    summary: "Unit failed", failedCheckIds: ["ci"], evidenceRefs: [], recordedAt: 3 },
};
const classB = { effectClass: "B", acceptedHeadSha: head };
const note = "Use scoped change";
for (const [kind, action, resolution, patch = {}, budget = {}, field] of [
  ["class_b_approval", "Approve Class B", { decision: "approve", approvedHeadSha: head, actionDigest: digest }, classB],
  ["class_b_approval", "Reject", { decision: "reject" }, classB],
  ["budget_exhausted", "Increase Budget & Retry", { decision: "retry" }, repair, { maxRepairRounds: 5 }],
  ["budget_exhausted", "Increase Budget & Retry", { decision: "retry" }, {}, { maxAttempts: 5 }],
  ["budget_exhausted", "Cancel", { decision: "cancel" }],
  ["business_ambiguity", "Clarify & Resume", { decision: "clarify", note }, {}, {}, "Clarification Note"],
  ["business_ambiguity", "Cancel", { decision: "cancel" }],
  ["policy_conflict", "Override & Retry", { decision: "override_retry", note }, {}, {}, "Override Resolution Note"],
  ["policy_conflict", "Cancel", { decision: "cancel" }],
  ["result_review", "Accept Result", { decision: "accept", approvedHeadSha: head }],
  ["result_review", "Request Changes", { decision: "request_changes", note }, {}, {}, "Review Note"],
]) test(["Inbox", kind, action, ...Object.keys(budget)].join(" · "), async t => {
  const ui = await mount(t, {
    snapshot: { openEscalations: [{ ...escalation, kind }] },
    state: { tasks: [{ ...task, state: "escalated", ...patch }] },
  });
  const locked = () => assert.equal(ui.button(action).props.disabled, true);
  if (field) {
    await ui.fill(field, "   ");
    locked();
    await ui.fill(field, note);
  }
  if (resolution.decision === "approve") {
    locked();
    await ui.fill("Class B Action Digest", digest.slice(1));
    locked();
    await ui.fill("Confirmed Approved", baseCommit);
    await ui.fill("Class B Action Digest", digest);
    locked();
    await ui.fill("Confirmed Approved", head);
  }
  for (const key of Object.keys(budget)) {
    await ui.fill("New " + key, "1");
    locked();
    await ui.fill("New " + key, "5");
  }
  assert.deepEqual(ui.inputs("resolve-escalation"), []);
  await ui.press(action);
  assert.deepEqual(ui.inputs("resolve-escalation"), [{ escalationId, resolution, ...budget }]);
});

test("Worker Fleet shows live load and tombstones and validates worker mutations", async t => {
  const ui = await mount(t);
  assert.deepEqual(ui.inputs("list-workers"), [{}]);
  await ui.press("Delivery details");
  for (const part of ["builder", "Fresh", "Load 1/3", "retired"]) assert.ok(ui.text().includes(part), part);
  await ui.press("Remove");
  assert.deepEqual(ui.inputs("remove-worker"), [{ peerId: "builder" }]);
  for (const [open, submit, rpc, peerId] of [
    ["Register Worker", "Register Worker", "register-worker", "new"],
    ["Readmit", "Readmit Worker", "readmit-worker", "retired"],
  ]) {
    await ui.press(open);
    if (peerId === "new") await ui.fill("Worker Peer ID", peerId);
    await ui.fill("Worker Public Key", publicKey.slice(1));
    await ui.press(submit);
    assert.match(ui.text(), /publicKey:/);
    assert.deepEqual(ui.inputs(rpc), []);
    await ui.fill("Worker Public Key", publicKey);
    await ui.press(submit);
    const inputs = ui.inputs(rpc);
    const updatedAt = inputs[0].manifest.updatedAt;
    assert.ok(Number.isSafeInteger(updatedAt));
    assert.deepEqual(inputs, [{ peerId, publicKey, manifest: {
      peerId, os: "darwin", arch: "arm64", hardware: [], providers: [{ id: "codex", ready: true, models: [], modes: [] }],
      tools: ["git"], skills: [], repositories: [], load: { active: 0, max: 2 }, allowClone: false, updatedAt,
    } }]);
  }
});

test("Delivery Anchor settings copy only public identity, block shells and persist repository edits", async t => {
  const host = await serverHost(t);
  const values = host.definition.schema.parse({
    anchor: { enabled: true, peerId: "anchor", publicKey: "P".repeat(59), repoMap: { obsolete: "old" } },
  });
  const saves = [];
  const ui = await mount(t, { settings: {
    status: "ready", revision: "v3", values,
    save: async (next, revision) => { saves.push([next, revision]); return true; },
  } });
  const find = (type, label) => ui.all(type).find(n => n.props.label === label || n.props.actionLabel === label);
  const action = label => find("SettingsAction", label).props;
  const click = label => act(async () => {
    assert.ok(!action(label).disabled, label);
    await action(label).onPress();
  });
  const edit = (label, value) => act(async () => find("SettingsInput", label).props.onChangeText(value));
  assert.equal(action("Advanced").disabled, undefined);
  await click("Advanced");
  assert.deepEqual(ui.inputs("mesh.repair-node"), [{ action: "status" }]);
  assert.ok(ui.all("SettingsSection").some(n => n.props.title === "Delivery Anchor"));
  for (const [label, value] of [["Copy Peer ID", "local"], ["Copy Public Key", publicKey]]) {
    assert.equal(action(label).hint, value);
    assert.equal(find("SettingsInput", action(label).label), undefined);
    await click(label);
  }
  assert.deepEqual(ui.copies, ["local", publicKey]);
  const fields = ["SettingsAction", "SettingsRow", "SettingsInput"].flatMap(type =>
    ui.all(type).map(n => [n.props.label, n.props.hint, n.props.initialValue]));
  assert.doesNotMatch(JSON.stringify(fields), /private[ _-]?key|token|BEGIN .*KEY/i);
  await click("Allowed verification binaries");
  for (const binary of ["sh", "cmd.cmd"]) {
    await edit("Search allowed verification binaries", binary);
    assert.equal(action(binary).disabled, true);
    assert.match(action(binary).error, /blocked/);
    assert.equal(action(binary).actionLabel, "Add");
    await act(async () => action(binary).onPress());
    assert.equal(find("SettingsSwitch", binary), undefined);
    assert.equal(action(binary).disabled, true);
  }
  await click("Done");
  await click("Remove mapping");
  assert.equal(find("SettingsInput", "Anchor repository ID"), undefined);
  await click("Add mapping");
  assert.equal(action("Save").disabled, true);
  await edit("Mapped local project ID", "project-1");
  for (const key of ["__proto__", "constructor"]) {
    await edit("Anchor repository ID", key);
    assert.match(find("SettingsInput", "Anchor repository ID").props.error, /Reserved key/);
    assert.equal(action("Save").disabled, true);
    await act(async () => action("Save").onPress());
    assert.deepEqual(saves, []);
  }
  await edit("Anchor repository ID", "org/repo");
  await click("Save");
  assert.deepEqual(saves, [[{ ...values, anchor: { ...values.anchor, repoMap: { "org/repo": "project-1" } } }, "v3"]]);
});

for (const [kind, action, field, error] of [
  ["class_b_approval", "Approve Class B", null, /Load goal task context and enter matching acceptedHeadSha/],
  ["policy_conflict", "Override & Retry", "Override Resolution Note", /Load Class A task context/],
  ["result_review", "Accept Result", null, /Load task context with a candidateHeadSha/],
  ["result_review", "Request Changes", "Review Note", /Load task context .*enter review notes/],
]) test("Inbox blocks direct callback while goal-state is pending · " + action, async t => {
  const ready = Promise.withResolvers();
  const ui = await mount(t, {
    goalReady: ready.promise,
    snapshot: { openEscalations: [{ ...escalation, kind }] },
    state: { tasks: [{ ...task, state: "escalated", ...(kind === "class_b_approval" ? classB : {}) }] },
  });
  assert.deepEqual(ui.inputs("goal-state"), [{ goalId }]);
  if (field) await ui.fill(field, note);
  if (kind === "class_b_approval") {
    await ui.fill("Confirmed Approved", head);
    await ui.fill("Class B Action Digest", digest);
  }
  assert.match(ui.text(), /Waiting for Goal task context/);
  assert.equal(ui.button(action).props.disabled, true);
  await act(async () => ui.button(action).props.onPress());
  assert.match(ui.text(), error);
  assert.deepEqual(ui.inputs("resolve-escalation"), []);
  await act(async () => ready.resolve());
  assert.ok(!ui.button(action).props.disabled);
  assert.deepEqual(ui.inputs("resolve-escalation"), []);
});

test("Class B requires an accepted head even with valid operator inputs", async t => {
  const ui = await mount(t, {
    snapshot: { openEscalations: [{ ...escalation, kind: "class_b_approval" }] },
    state: { tasks: [{ ...task, state: "escalated", effectClass: "B" }] },
  });
  await ui.fill("Confirmed Approved", head);
  await ui.fill("Class B Action Digest", digest);
  assert.match(ui.text(), /Task acceptedHeadSha is missing/);
  assert.match(ui.text(), /independently verify that this SHA-256 action digest and approved head SHA match the exact external side effect/);
  assert.equal(ui.button("Approve Class B").props.disabled, true);
  await act(async () => ui.button("Approve Class B").props.onPress());
  assert.match(ui.text(), /Load goal task context and enter matching acceptedHeadSha/);
  assert.deepEqual(ui.inputs("resolve-escalation"), []);
});

const secondDigest = "d".repeat(64);
const evidenceSnapshot = { openEscalations: [{ ...escalation, evidenceRefs: [digest, secondDigest] }] };
const preview = { goalId, bytes: 3, truncated: false, redacted: true };

test("EvidenceSheet keeps the latest selection when the first request finishes last", async t => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const ui = await mount(t, {
    snapshot: evidenceSnapshot,
    evidence: input => input.digest === digest ? first.promise : second.promise,
  });
  for (const ref of [digest, secondDigest]) await ui.press("Inspect Evidence " + ref.slice(0, 10));
  assert.deepEqual(ui.inputs("goal-evidence"), [{ goalId, digest }, { goalId, digest: secondDigest }]);
  await act(async () => second.resolve({ ...preview, digest: secondDigest, text: "NEW" }));
  const checkSelection = () => {
    const sheet = ui.all("ModalContent")[0].findAllByType("Text").map(n => n.children.join("")).join(" ");
    assert.ok(sheet.includes("Digest: " + secondDigest));
    assert.match(sheet, /NEW/);
    assert.doesNotMatch(sheet, /OLD|mismatch/);
    assert.ok(!sheet.includes(digest));
  };
  checkSelection();
  await act(async () => first.resolve({ ...preview, digest, text: "OLD" }));
  checkSelection();
});

for (const mismatch of [{ goalId: crypto.randomUUID() }, { digest: secondDigest }]) {
  test("EvidenceSheet rejects mismatched " + Object.keys(mismatch)[0], async t => {
    const ui = await mount(t, {
      snapshot: evidenceSnapshot,
      evidence: () => ({ ...preview, digest, ...mismatch, text: "WRONG CONTENT" }),
    });
    await ui.press("Inspect Evidence " + digest.slice(0, 10));
    assert.match(ui.text(), /Evidence payload mismatch/);
    assert.doesNotMatch(ui.text(), /WRONG CONTENT/);
  });
}

for (const compact of [false, true]) {
  const theme = compact ? "mobile light" : "desktop dark";
  for (const status of ["degraded", "detached", "healthy", "unsupported", undefined]) {
    test("Cockpit network diagnostics · " + theme + " · " + status, async t => {
      const warning = status === "degraded" || status === "detached";
      const routers = status === "detached" || status === "unsupported" ? 0 : 2;
      const nodeNetwork = {
        status, concreteListenCount: warning ? 3 : 0, staleAnnouncedCount: warning ? 4 : 0,
        staleDirectoryCount: warning ? 1 : 0, attachedRouterCount: routers,
        hasRelayCircuit: true, summary: "Network health fixture summary",
      };
      const ui = await mount(t, { compact, snapshot: status ? { nodeNetwork } : {} });
      assert.equal(ui.button("Tasks").props.accessibilityState.selected, true);
      for (const node of ui.all("Text")) {
        assert.ok(node.props.style?.color, node.children.join(""));
        assert.equal(typeof node.props.style.fontSize, "number");
      }
      if (!warning) {
        assert.doesNotMatch(ui.text(), /Network Drift|Router Detached|Network health fixture summary|Concrete listeners/);
        assert.equal(ui.button("Open Diagnostics"), undefined);
        return;
      }
      const detached = status === "detached";
      assert.match(ui.text(), detached ? /Router Detached/ : /Network Drift/);
      assert.doesNotMatch(ui.text(), detached ? /Network Drift/ : /Router Detached/);
      for (const label of [nodeNetwork.summary, "Concrete listeners 3", "Stale announced 4",
        "Stale directory 1", "Routers " + routers, "Relay active"]) assert.ok(ui.text().includes(label), label);
      await ui.press("Open Diagnostics");
      assert.equal(ui.button("Settings").props.accessibilityState.selected, true);
      assert.equal(ui.button("Open Diagnostics"), undefined);
    });
  }
}

test("MS10-04/06: reopened Cockpit reads the same checkpoint and inbox without claiming takeover", async t => {
  const milestone = { attemptId: crypto.randomUUID(), epoch: 3, seq: 4, headSha: head,
    baseSha: baseCommit, bundleDigest: digest, ref: "refs/agentmesh/attempts/g/t/a", pushedAt: 5 };
  const projection = { snapshot: { openEscalations: [escalation] }, state: { tasks: [{ ...task, latestMilestone: milestone }] } };
  for (const compact of [false, true]) {
    const ui = await mount(t, { ...projection, compact });
    await ui.press("Delivery details");
    assert.match(ui.text(), /Milestone #4/);
    assert.match(ui.text(), /Clarify scope/);
    assert.match(ui.text(), /Whole-host takeover blocked/);
    assert.match(ui.text(), /Independent restore unconfirmed/);
    assert.doesNotMatch(ui.text(), /Verified independently|Ready for takeover/);
    await ui.close();
  }
});

for (const compact of [false, true]) {
  const layout = compact ? "compact iOS" : "wide desktop";
  test("MS10: goal-state rejects recovery evidence for another task before rendering · " + layout, async t => {
    const ui = await mount(t, { compact });
    await ui.press("Delivery details");
    const state = { goal, tasks: [task], attempts: [], escalations: [], verdicts: [] };
    const recovery = { taskId, authority: "raft-2-of-3", checkpoint: "recoverable" };
    assert.deepEqual(ui.parseGoalState({ ...state, recovery }).recovery, recovery);
    assert.throws(() => ui.parseGoalState({ ...state, recovery: { ...recovery, taskId: crypto.randomUUID() } }),
      /Recovery status must match a Class A task in this goal/);
  });

  for (const checkpoint of ["recoverable", "unconfirmed", "absent"]) {
    test("MS10: task-bound Raft recovery evidence · " + checkpoint + " · " + layout, async t => {
      const latestMilestone = { attemptId: crypto.randomUUID(), epoch: 3, seq: 4, headSha: head,
        baseSha: baseCommit, bundleDigest: digest, ref: "refs/agentmesh/attempts/g/t/a", pushedAt: 5 };
      const recovery = {
        taskId,
        authority: "raft-2-of-3",
        checkpoint: checkpoint === "unconfirmed" ? "unconfirmed" : "recoverable",
      };
      const ui = await mount(t, { compact, state: {
        tasks: [{ ...task, latestMilestone }],
        ...(checkpoint === "absent" ? {} : { recovery }),
      } });
      await ui.press("Delivery details");
      const noReadiness = /Ready for takeover|takeover ready|ready to take over|verified independently/i;
      assert.match(ui.text(), /Milestone #4/);
      assert.doesNotMatch(ui.text(), noReadiness);
      if (checkpoint === "absent") {
        assert.match(ui.text(), /No movable authority confirmed/);
        assert.doesNotMatch(ui.text(), /Raft majority confirmed/);
      } else {
        assert.match(ui.text(), /Raft majority confirmed/);
        assert.doesNotMatch(ui.text(), /No movable authority confirmed/);
      }
      if (checkpoint !== "recoverable") {
        assert.match(ui.text(), /Independent restore unconfirmed/);
        assert.doesNotMatch(ui.text(), /Independent restore confirmed/);
        return;
      }
      assert.match(ui.text(), /Independent restore confirmed/);
      assert.doesNotMatch(ui.text(), /Independent restore unconfirmed/);
      await ui.lock("closed");
      assert.match(ui.text(), /Anchor snapshot[^·]*·[^·]*· Last confirmed/i);
      assert.match(ui.text(), /Last confirmed snapshot only · Reconnect to reverify recovery authority and checkpoint/);
      assert.doesNotMatch(ui.text(), /Raft majority confirmed|Independent restore confirmed/i);
      assert.doesNotMatch(ui.text(), noReadiness);
    });
  }
}
