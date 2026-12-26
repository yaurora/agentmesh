import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emptyRoutingPolicyStore,
  normalizeRoutingPolicyStore,
  planRoute,
  type HostLoadObservation,
  type PaseoNodeEntry,
  type RoutingPolicyStoreV2,
} from "../src/index.js";

const PROJECT_AM = {
  projectId: "prj_am",
  name: "agentmesh",
  rootPath: "/Users/dev/repos/agentmesh",
  kind: "git" as const,
};

const PROJECT_WIN = {
  projectId: "prj_am_win",
  name: "agentmesh",
  rootPath: "C:\\repo\\agentmesh",
  kind: "git" as const,
};

function makeNode(
  serverId: string,
  name: string,
  overrides: Partial<PaseoNodeEntry> = {},
): PaseoNodeEntry {
  return {
    serverId,
    name,
    status: "online",
    enabled: true,
    linkKind: serverId === "srv_mbp" ? "self" : "daemon-linked",
    ...(serverId === "srv_mbp" ? {} : { routeKind: "relay" as const }),
    capabilities: {
      ...(serverId === "srv_mbp" ? { os: "darwin", arch: "arm64" } : {}),
      providers: [
        { id: "codex", ready: true, models: ["gpt-5", "gpt-5-mini"], modes: ["edit", "review"], defaultModel: "gpt-5" },
      ],
      projectCount: 1,
      projects: [serverId === "srv_win" ? PROJECT_WIN : PROJECT_AM],
      observedAt: 1_700_000_000_000,
    },
    ...overrides,
  };
}

function makeLoad(
  serverId: string,
  activeCount: number,
  extra: Partial<HostLoadObservation> = {},
): HostLoadObservation {
  return {
    serverId,
    activeCount,
    runningCount: activeCount,
    waitingPermissionCount: 0,
    hasMore: false,
    unavailable: false,
    ...extra,
  };
}

function baseFleet() {
  const nodes: PaseoNodeEntry[] = [
    makeNode("srv_mbp", "My MacBook Pro"),
    makeNode("srv_maca", "mac-a"),
    makeNode("srv_win", "X-TOOL-8966"),
    makeNode("srv_nas", "truenas", {
      capabilities: {
        providers: [],
        projectCount: 0,
        projects: [],
        observedAt: 1_700_000_000_000,
      },
    }),
  ];
  const policy: RoutingPolicyStoreV2 = {
    version: 2,
    defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true },
    hostsByServerId: {
      srv_mbp: { role: "coordinator", maxConcurrent: 2, tags: ["laptop"] },
      srv_maca: { role: "worker", os: "darwin", arch: "arm64", maxConcurrent: 3, tags: ["mac", "xcode"] },
      srv_win: { role: "worker", os: "win32", arch: "x64", maxConcurrent: 3, tags: ["windows", "gpu"] },
      srv_nas: { role: "reserved", os: "linux", arch: "x64", maxConcurrent: 0, tags: ["storage"] },
    },
    projectAffinity: {},
  };
  const load = new Map<string, HostLoadObservation>([
    ["srv_mbp", makeLoad("srv_mbp", 0)],
    ["srv_maca", makeLoad("srv_maca", 1)],
    ["srv_win", makeLoad("srv_win", 1)],
    ["srv_nas", makeLoad("srv_nas", 0)],
  ]);
  return { nodes, policy, load };
}

test("AC-1: local-state and session verdicts separate stay_in_session from LOCAL_STATE_CONFLICT", () => {
  const { nodes, policy, load } = baseFleet();

  // AC-1.1: unpushed local state without remote conflict stays in current session
  const stay = planRoute({
    request: { project: "agentmesh", requiresLocalState: true },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
  });
  assert.equal(stay.action, "stay_in_session");
  assert.equal(stay.reasonCode, "LOCAL_STATE_REQUIRED");
  assert.equal(stay.trustBoundary, "coordinator-local-policy");

  // AC-1.2a: unpushed local state + explicit remote target -> blocked conflict
  const conflictTarget = planRoute({
    request: { project: "agentmesh", requiresLocalState: true, targetServerId: "srv_win" },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
  });
  assert.equal(conflictTarget.action, "blocked");
  assert.equal(conflictTarget.reasonCode, "LOCAL_STATE_CONFLICT");

  // AC-1.2b: unpushed local state + remote OS -> blocked conflict
  const conflictOs = planRoute({
    request: { project: "agentmesh", requiresLocalState: true, requiredOs: "win32" },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
  });
  assert.equal(conflictOs.action, "blocked");
  assert.equal(conflictOs.reasonCode, "LOCAL_STATE_CONFLICT");

  // AC-1.3: local execution hint with no remote constraints -> stay_in_session
  const localHint = planRoute({
    request: { project: "agentmesh", executionHint: "local" },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
  });
  assert.equal(localHint.action, "stay_in_session");
  assert.equal(localHint.reasonCode, "LOCAL_EXECUTION_HINT");
});

test("AC-2: hard filters enforce strict pin, honest remote OS/arch, waiting_permission capacity, hasMore fail-closed, and full diagnostics", () => {
  const { nodes, policy, load } = baseFleet();

  // AC-2.1: explicit pin to draining host blocks strictly without substituting healthy peers
  policy.hostsByServerId.srv_maca = { ...policy.hostsByServerId.srv_maca, drain: true };
  const pinnedDrain = planRoute({
    request: { project: "agentmesh", targetServerId: "srv_maca" },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
  });
  assert.equal(pinnedDrain.action, "blocked");
  assert.equal(pinnedDrain.reasonCode, "EXPLICIT_TARGET_UNAVAILABLE");
  const macaCand = pinnedDrain.candidates.find(c => c.serverId === "srv_maca");
  assert.ok(macaCand?.disqualifications.includes("HOST_DRAINING"));

  // AC-2.2: unconfigured remote OS is NEVER guessed from Windows rootPath C:\repo\agentmesh
  const noOsPolicy: RoutingPolicyStoreV2 = {
    ...policy,
    hostsByServerId: {
      ...policy.hostsByServerId,
      srv_maca: { role: "worker", maxConcurrent: 3 },
      srv_win: { role: "worker", maxConcurrent: 3 },
    },
  };
  const winMissingOs = planRoute({
    request: { project: "agentmesh", requiredOs: "win32" },
    selfServerId: "srv_mbp",
    nodes,
    policy: noOsPolicy,
    loadByServerId: load,
  });
  assert.equal(winMissingOs.action, "blocked");
  assert.equal(winMissingOs.reasonCode, "NO_ELIGIBLE_HOST");
  assert.ok(winMissingOs.candidates.find(c => c.serverId === "srv_win")?.disqualifications.includes("OS_MISMATCH"));

  // Explicit os: "win32" makes X-TOOL-8966 eligible and selected
  const winExplicit = planRoute({
    request: { project: "agentmesh", requiredOs: "win32" },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
  });
  assert.equal(winExplicit.action, "dispatch");
  assert.equal(winExplicit.selectedServerId, "srv_win");

  // AC-2.3 & AC-2.4: waiting_permission counts toward AT_CAPACITY; hasMore triggers LOAD_UNAVAILABLE
  const busyPolicy: RoutingPolicyStoreV2 = {
    ...policy,
    hostsByServerId: {
      ...policy.hostsByServerId,
      srv_maca: { role: "worker", os: "darwin", arch: "arm64", maxConcurrent: 2 },
      srv_win: { role: "worker", os: "win32", arch: "x64", maxConcurrent: 3 },
    },
  };
  const busyLoad = new Map<string, HostLoadObservation>([
    ["srv_mbp", makeLoad("srv_mbp", 0)],
    ["srv_maca", { serverId: "srv_maca", activeCount: 2, runningCount: 1, waitingPermissionCount: 1, hasMore: false, unavailable: false }],
    ["srv_win", { serverId: "srv_win", activeCount: 0, runningCount: 0, waitingPermissionCount: 0, hasMore: true, unavailable: false }],
    ["srv_nas", makeLoad("srv_nas", 0)],
  ]);
  const fallback = planRoute({
    request: { project: "agentmesh" },
    selfServerId: "srv_mbp",
    nodes,
    policy: busyPolicy,
    loadByServerId: busyLoad,
  });
  assert.equal(fallback.action, "dispatch");
  assert.equal(fallback.selectedServerId, "srv_mbp");
  assert.equal(fallback.isSelf, true);
  assert.ok(fallback.candidates.find(c => c.serverId === "srv_maca")?.disqualifications.includes("AT_CAPACITY"));
  assert.ok(fallback.candidates.find(c => c.serverId === "srv_win")?.disqualifications.includes("LOAD_UNAVAILABLE"));

  // AC-2.5 & AC-2.6 & AC-2.7: zero-provider + reserved + multi-failure diagnostics all collected
  const multiFail = planRoute({
    request: { project: "agentmesh", requiredOs: "win32", requiredTags: ["gpu"] },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
    blockedProjects: [{ serverId: "srv_maca", project: "agentmesh" }],
  });
  const nasEval = multiFail.candidates.find(c => c.serverId === "srv_nas");
  assert.ok(nasEval?.disqualifications.includes("HOST_RESERVED"));
  assert.ok(nasEval?.disqualifications.includes("CAPABILITY_UNAVAILABLE"));
  assert.ok(nasEval?.disqualifications.includes("PROJECT_NOT_FOUND"));
  const macaMulti = multiFail.candidates.find(c => c.serverId === "srv_maca");
  assert.deepEqual(
    macaMulti?.disqualifications.filter(c => ["HOST_DRAINING", "PROJECT_BLOCKED", "OS_MISMATCH", "TAG_MISMATCH"].includes(c)).sort(),
    ["HOST_DRAINING", "OS_MISMATCH", "PROJECT_BLOCKED", "TAG_MISMATCH"],
  );
});

test("AC-3: deterministic ranking respects order invariance, offload bias, self fallback, exact ratios, affinity, tags, routeKind, and serverId", () => {
  const { nodes, policy, load } = baseFleet();

  // AC-3.1: shuffling input node order produces identical result
  const forward = planRoute({
    request: { project: "agentmesh" },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
  });
  const reversed = planRoute({
    request: { project: "agentmesh" },
    selfServerId: "srv_mbp",
    nodes: [...nodes].reverse(),
    policy,
    loadByServerId: load,
  });
  assert.deepEqual(forward, reversed);

  // AC-3.2: offload bias picks remote worker (1/3) over idle coordinator self (0/2)
  assert.equal(forward.action, "dispatch");
  assert.equal(forward.selectedServerId, "srv_maca"); // tie-break with srv_win (both 1/3 relay): srv_maca < srv_win
  assert.equal(forward.isSelf, false);

  // AC-3.3: allowSelfDispatch: false blocks when only self would be eligible
  const onlySelfBlocked = planRoute({
    request: { project: "agentmesh", allowSelfDispatch: false },
    selfServerId: "srv_mbp",
    nodes: [nodes[0]!],
    policy,
    loadByServerId: load,
  });
  assert.equal(onlySelfBlocked.action, "blocked");
  assert.ok(onlySelfBlocked.candidates[0]?.disqualifications.includes("SELF_DISPATCH_DISABLED"));

  // AC-3.4a: lower utilization ratio wins (1/4 < 1/2)
  const ratioPolicy: RoutingPolicyStoreV2 = {
    ...policy,
    hostsByServerId: {
      ...policy.hostsByServerId,
      srv_maca: { role: "worker", maxConcurrent: 2 },
      srv_win: { role: "worker", maxConcurrent: 4 },
    },
  };
  const ratioWin = planRoute({
    request: { project: "agentmesh" },
    selfServerId: "srv_mbp",
    nodes,
    policy: ratioPolicy,
    loadByServerId: new Map([
      ["srv_mbp", makeLoad("srv_mbp", 0)],
      ["srv_maca", makeLoad("srv_maca", 1)], // 1/2 = 0.50
      ["srv_win", makeLoad("srv_win", 1)],   // 1/4 = 0.25
    ]),
  });
  assert.equal(ratioWin.action, "dispatch");
  assert.equal(ratioWin.selectedServerId, "srv_win");

  // AC-3.4b: equal ratio (1/2 == 2/4) prefers fewer absolute active agents (1 < 2)
  const absWin = planRoute({
    request: { project: "agentmesh" },
    selfServerId: "srv_mbp",
    nodes,
    policy: ratioPolicy,
    loadByServerId: new Map([
      ["srv_mbp", makeLoad("srv_mbp", 0)],
      ["srv_maca", makeLoad("srv_maca", 1)], // 1/2
      ["srv_win", makeLoad("srv_win", 2)],   // 2/4
    ]),
  });
  assert.equal(absWin.action, "dispatch");
  assert.equal(absWin.selectedServerId, "srv_maca");

  // AC-3.5a: projectAffinity outranks offload bias and load
  const affPolicy: RoutingPolicyStoreV2 = {
    ...policy,
    projectAffinity: { agentmesh: ["srv_win", "srv_maca"] },
  };
  const affResult = planRoute({
    request: { project: "agentmesh" },
    selfServerId: "srv_mbp",
    nodes,
    policy: affPolicy,
    loadByServerId: new Map([
      ["srv_mbp", makeLoad("srv_mbp", 0)],
      ["srv_maca", makeLoad("srv_maca", 0)],
      ["srv_win", makeLoad("srv_win", 2)],
    ]),
  });
  assert.equal(affResult.action, "dispatch");
  assert.equal(affResult.selectedServerId, "srv_win");

  // AC-3.5b: preferredTags wins ahead of load; routeKind (tailscale > relay) breaks equal load
  const prefTagResult = planRoute({
    request: { project: "agentmesh", preferredTags: ["gpu"] },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: new Map([
      ["srv_mbp", makeLoad("srv_mbp", 0)],
      ["srv_maca", makeLoad("srv_maca", 0)],
      ["srv_win", makeLoad("srv_win", 2)],
    ]),
  });
  assert.equal(prefTagResult.action, "dispatch");
  assert.equal(prefTagResult.selectedServerId, "srv_win");

  const routeNodes = nodes.map(n => n.serverId === "srv_win" ? { ...n, routeKind: "tailscale" as const } : n);
  const routeResult = planRoute({
    request: { project: "agentmesh" },
    selfServerId: "srv_mbp",
    nodes: routeNodes,
    policy,
    loadByServerId: load,
  });
  assert.equal(routeResult.action, "dispatch");
  assert.equal(routeResult.selectedServerId, "srv_win");
});

test("AC-4.1: normalizeRoutingPolicyStore upgrades v1 tagsByServerId to v2 losslessly", () => {
  const lifted = normalizeRoutingPolicyStore({
    version: 1,
    tagsByServerId: {
      srv_maca: ["mac", "xcode", "mac"],
      srv_win: ["windows"],
    },
  });
  assert.equal(lifted.version, 2);
  assert.deepEqual(lifted.defaults, emptyRoutingPolicyStore().defaults);
  assert.deepEqual(lifted.hostsByServerId.srv_maca?.tags, ["mac", "xcode"]);
  assert.deepEqual(lifted.hostsByServerId.srv_win?.tags, ["windows"]);
  assert.deepEqual(lifted.projectAffinity, {});
});

test("Ticket 06: executionHint local with explicit targetServerId evaluates Stage 1 eligibility instead of stay_in_session", () => {
  const { nodes, policy, load } = baseFleet();
  const pinnedSelf = planRoute({
    request: { project: "agentmesh", executionHint: "local", targetServerId: "srv_mbp" },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
  });
  assert.equal(pinnedSelf.action, "dispatch");
  if (pinnedSelf.action === "dispatch") {
    assert.equal(pinnedSelf.selectedServerId, "srv_mbp");
  }

  policy.hostsByServerId.srv_mbp = { ...policy.hostsByServerId.srv_mbp, drain: true };
  const pinnedSelfDrain = planRoute({
    request: { project: "agentmesh", executionHint: "local", targetServerId: "srv_mbp" },
    selfServerId: "srv_mbp",
    nodes,
    policy,
    loadByServerId: load,
  });
  assert.equal(pinnedSelfDrain.action, "blocked");
  if (pinnedSelfDrain.action === "blocked") {
    assert.equal(pinnedSelfDrain.reasonCode, "EXPLICIT_TARGET_UNAVAILABLE");
  }
});

test("EP-2: workspaceMode ephemeral plans without project, skips project blocklist, and enforces host capacity/drain/OS constraints", () => {
  const { nodes, policy, load } = baseFleet();
  // Remove all projects from srv_win so it would normally fail PROJECT_NOT_FOUND
  const projectlessNodes = nodes.map(n =>
    n.serverId === "srv_win"
      ? { ...n, capabilities: { ...n.capabilities!, projectCount: 0, projects: [] } }
      : n,
  );
  const res = planRoute({
    request: { workspaceMode: "ephemeral", requiredOs: "win32" },
    selfServerId: "srv_mbp",
    nodes: projectlessNodes,
    policy,
    loadByServerId: load,
    blockedProjects: [{ serverId: "srv_win", project: "agentmesh" }],
  });
  assert.equal(res.action, "dispatch");
  if (res.action === "dispatch") {
    assert.equal(res.selectedServerId, "srv_win");
    assert.equal(res.resolvedProject, undefined);
    assert.ok(res.matchedRules.some(r => /ephemeral/i.test(r)));
  }

  // Reject combining workspaceMode: "ephemeral" with a project reference
  assert.throws(() =>
    planRoute({
      request: { workspaceMode: "ephemeral", project: "agentmesh" },
      selfServerId: "srv_mbp",
      nodes: projectlessNodes,
      policy,
      loadByServerId: load,
    }),
  );
});

test("RP-1/RP-2: provisionRepo never keeps PROJECT_NOT_FOUND; bundle keeps missing-project hosts eligible but strictly prefers existing project hosts", () => {
  const { nodes, policy, load } = baseFleet();
  // Remove agentmesh from srv_win only; srv_maca and srv_mbp still have it.
  const winMissing = nodes.map(n =>
    n.serverId === "srv_win"
      ? { ...n, capabilities: { ...n.capabilities!, projectCount: 0, projects: [] } }
      : n,
  );

  // RP-1: default ("never") disqualifies srv_win with PROJECT_NOT_FOUND.
  const neverWin = planRoute({
    request: { project: "agentmesh", requiredOs: "win32" },
    selfServerId: "srv_mbp",
    nodes: winMissing,
    policy,
    loadByServerId: load,
  });
  assert.equal(neverWin.action, "blocked");
  const winCandNever = neverWin.candidates.find(c => c.serverId === "srv_win");
  assert.ok(winCandNever?.disqualifications.includes("PROJECT_NOT_FOUND"));

  // RP-2a: provisionRepo: "bundle" with requiredOs: "win32" selects srv_win with requiresRepoProvision: true.
  const bundleWin = planRoute({
    request: { project: "agentmesh", requiredOs: "win32", provisionRepo: "bundle" },
    selfServerId: "srv_mbp",
    nodes: winMissing,
    policy,
    loadByServerId: load,
  });
  assert.equal(bundleWin.action, "dispatch");
  if (bundleWin.action === "dispatch") {
    assert.equal(bundleWin.selectedServerId, "srv_win");
    assert.equal(bundleWin.resolvedProject, undefined);
    assert.ok(bundleWin.matchedRules.some(r => /Provision repo \(bundle\)/i.test(r)));
    const winCand = bundleWin.candidates.find(c => c.serverId === "srv_win");
    assert.equal(winCand?.requiresRepoProvision, true);
  }

  // RP-2b: Even if srv_win has higher project affinity or lower load, a host that ALREADY has the project ranks strictly ahead.
  const policyWithAff = {
    ...policy,
    projectAffinity: { agentmesh: ["srv_win", "srv_maca"] },
    hostsByServerId: {
      ...policy.hostsByServerId,
      srv_win: { ...policy.hostsByServerId.srv_win, reposRoot: "C:\\repo", registerProvisionedRepos: true },
    },
  };
  const preferExisting = planRoute({
    request: { project: "agentmesh", provisionRepo: "bundle" },
    selfServerId: "srv_mbp",
    nodes: winMissing,
    policy: policyWithAff,
    loadByServerId: new Map([...load.entries(), ["srv_maca", { serverId: "srv_maca", activeCount: 2, runningCount: 2, waitingPermissionCount: 0, hasMore: false, unavailable: false }]]),
  });
  assert.equal(preferExisting.action, "dispatch");
  if (preferExisting.action === "dispatch") {
    assert.equal(preferExisting.selectedServerId, "srv_maca");
    const winCand = preferExisting.candidates.find(c => c.serverId === "srv_win");
    assert.equal(winCand?.eligible, true);
    assert.equal(winCand?.requiresRepoProvision, true);
  }

  // RP-7: blocks.json (matched via project or sourceProjectRefs) blocks provisioning on target host.
  const blockedWin = planRoute({
    request: { project: "prj_am", requiredOs: "win32", provisionRepo: "bundle" },
    selfServerId: "srv_mbp",
    nodes: winMissing,
    policy,
    loadByServerId: load,
    blockedProjects: [{ serverId: "srv_win", project: "agentmesh" }],
    sourceProjectRefs: ["prj_am", "agentmesh"],
  });
  assert.equal(blockedWin.action, "blocked");
  assert.ok(blockedWin.candidates.find(c => c.serverId === "srv_win")?.disqualifications.includes("PROJECT_BLOCKED"));

  // Reject invalid combinations.
  assert.throws(() =>
    planRoute({
      request: { workspaceMode: "ephemeral", provisionRepo: "bundle" },
      selfServerId: "srv_mbp",
      nodes: winMissing,
      policy,
      loadByServerId: load,
    }),
  );
  assert.throws(() =>
    planRoute({
      request: { project: "agentmesh", provisionRepo: "never", provisionOptions: { registerAsProject: true } },
      selfServerId: "srv_mbp",
      nodes: winMissing,
      policy,
      loadByServerId: load,
    }),
  );

  // Host policy round-trips reposRoot and registerProvisionedRepos.
  const normalized = normalizeRoutingPolicyStore(policyWithAff);
  assert.equal(normalized.hostsByServerId.srv_win?.reposRoot, "C:\\repo");
  assert.equal(normalized.hostsByServerId.srv_win?.registerProvisionedRepos, true);
});

test("Ticket 04 (M2): planRoute verifies a matching git source project exists before advertising requiresRepoProvision", () => {
  const { nodes, policy, load } = baseFleet();
  const nonGitNotes = {
    projectId: "prj_notes",
    name: "notes",
    rootPath: "/Users/dev/notes",
    kind: "non_git" as const,
  };
  const winMissingAll = nodes.map(n => {
    if (n.serverId === "srv_win") {
      return { ...n, capabilities: { ...n.capabilities!, projectCount: 0, projects: [] } };
    }
    if (n.serverId === "srv_mbp") {
      return { ...n, capabilities: { ...n.capabilities!, projectCount: 2, projects: [PROJECT_AM, nonGitNotes] } };
    }
    return n;
  });

  // 1. non_git source on coordinator must NOT qualify srv_win for repo provisioning.
  const nonGitPlan = planRoute({
    request: { project: "notes", requiredOs: "win32", provisionRepo: "bundle" },
    selfServerId: "srv_mbp",
    nodes: winMissingAll,
    policy,
    loadByServerId: load,
  });
  assert.equal(nonGitPlan.action, "blocked");
  if (nonGitPlan.action === "blocked") {
    assert.match(nonGitPlan.reason, /non-git/i);
  }
  const winNonGit = nonGitPlan.candidates.find(c => c.serverId === "srv_win");
  assert.equal(winNonGit?.requiresRepoProvision, undefined);
  assert.ok(winNonGit?.disqualifications.includes("PROJECT_NOT_FOUND"));

  // 2. Nonexistent source project on coordinator must NOT qualify srv_win for repo provisioning.
  const missingSrcPlan = planRoute({
    request: { project: "does-not-exist", requiredOs: "win32", provisionRepo: "bundle" },
    selfServerId: "srv_mbp",
    nodes: winMissingAll,
    policy,
    loadByServerId: load,
  });
  assert.equal(missingSrcPlan.action, "blocked");
  assert.equal(missingSrcPlan.candidates.find(c => c.serverId === "srv_win")?.requiresRepoProvision, undefined);

  // 3. Explicit remote sourceServerId that is offline blocks provisioning; online remote git source succeeds.
  const offlineMaca = winMissingAll.map(n => (n.serverId === "srv_maca" ? { ...n, status: "offline" as const } : n));
  const offlineSrcPlan = planRoute({
    request: { project: "agentmesh", requiredOs: "win32", provisionRepo: "bundle", provisionOptions: { sourceServerId: "srv_maca" } },
    selfServerId: "srv_mbp",
    nodes: offlineMaca,
    policy,
    loadByServerId: load,
  });
  assert.equal(offlineSrcPlan.action, "blocked");

  const validRemoteSrcPlan = planRoute({
    request: { project: "agentmesh", requiredOs: "win32", provisionRepo: "bundle", provisionOptions: { sourceServerId: "srv_maca" } },
    selfServerId: "srv_mbp",
    nodes: winMissingAll,
    policy,
    loadByServerId: load,
  });
  assert.equal(validRemoteSrcPlan.action, "dispatch");
  if (validRemoteSrcPlan.action === "dispatch") {
    assert.equal(validRemoteSrcPlan.selectedServerId, "srv_win");
    assert.equal(validRemoteSrcPlan.candidates.find(c => c.serverId === "srv_win")?.requiresRepoProvision, true);
  }
});
