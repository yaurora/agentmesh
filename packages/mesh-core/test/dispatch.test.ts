import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkTargetRoute,
  computeDispatchDigest,
  mapPaseoAgentCreateOptions,
  matchProjectsByCwd,
  resolveDispatchReceipt,
  resolveTargetProject,
  sanitizeDispatchErrorText,
  validateDispatchIntentConstraints,
  type DispatchIntent,
  type PaseoProjectSummary,
} from "../src/index.js";

const baseIntent = {
  targetServerId: "mac-a",
  project: "agentmesh",
  taskId: "t1",
  attemptId: "a1",
  idempotencyKey: "k1",
  prompt: "Fix test",
} satisfies DispatchIntent;

const sampleProjects: PaseoProjectSummary[] = [
  { projectId: "prj_1", name: "agentmesh", rootPath: "/Users/dev/repos/agentmesh", kind: "git" },
  { projectId: "prj_2", name: "AI_Call", rootPath: "/Users/dev/repos/AI_Call", kind: "git" },
  { projectId: "prj_3", name: "notes", rootPath: "/Users/dev/a/notes", kind: "non_git" },
  { projectId: "prj_4", name: "notes", rootPath: "/Users/dev/b/notes", kind: "non_git" },
];

test("resolveTargetProject resolves unique names, projectIds, and exact paths, and fails closed on missing/ambiguous", () => {
  const byName = resolveTargetProject("AgentMesh", sampleProjects);
  assert.equal(byName.ok, true);
  if (byName.ok) assert.equal(byName.project.rootPath, "/Users/dev/repos/agentmesh");

  const byId = resolveTargetProject("prj_3", sampleProjects);
  assert.equal(byId.ok, true);
  if (byId.ok) assert.equal(byId.project.rootPath, "/Users/dev/a/notes");

  const amb = resolveTargetProject("notes", sampleProjects);
  assert.equal(amb.ok, false);
  if (!amb.ok) assert.equal(amb.errorCode, "PROJECT_AMBIGUOUS");

  const missing = resolveTargetProject("missing-repo", sampleProjects);
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.errorCode, "PROJECT_NOT_FOUND");
    assert.match(missing.reason, /agentmesh/);
  }
});

test("resolveDispatchReceipt handles create, reuse, conflict, and unknown hold", () => {
  const created = resolveDispatchReceipt(baseIntent, undefined);
  assert.equal(created.action, "create");

  const confirmed = {
    targetServerId: baseIntent.targetServerId,
    project: baseIntent.project,
    taskId: baseIntent.taskId,
    attemptId: baseIntent.attemptId,
    idempotencyKey: baseIntent.idempotencyKey,
    normalizedConfigDigest: computeDispatchDigest(baseIntent),
    status: "confirmed" as const,
    workspaceId: "ws_1",
    agentId: "ag_1",
    createdAt: 1,
    updatedAt: 2,
  };
  assert.equal(resolveDispatchReceipt(baseIntent, confirmed).action, "reuse");
  assert.equal(resolveDispatchReceipt({ ...baseIntent, prompt: "Changed" }, confirmed).action, "reject");
  assert.equal(resolveDispatchReceipt(baseIntent, { ...confirmed, status: "unknown" }).action, "hold");
  assert.equal(resolveDispatchReceipt(baseIntent, { ...confirmed, status: "pending" }).action, "hold");
  // Switching a legacy explicit receipt key to "auto" conflicts cleanly.
  assert.equal(resolveDispatchReceipt({ ...baseIntent, targetServerId: "auto" }, confirmed).action, "reject");
});

test("0.5.1 auto-dispatch constraints, digest stability, reuse, hold, and mode conflict", () => {
  const autoIntent: DispatchIntent = {
    targetServerId: "auto",
    project: "agentmesh",
    taskId: "t-auto",
    attemptId: "a1",
    idempotencyKey: "k-auto",
    prompt: "Run tests",
    routing: { requiredOs: "darwin", executionHint: "offload" },
  };

  // AC-1.1 & AC-1.2: reject invalid combinations
  assert.equal(validateDispatchIntentConstraints(autoIntent).ok, true);
  assert.equal(validateDispatchIntentConstraints({ ...autoIntent, cwd: "/tmp/repo" }).ok, false);
  assert.equal(validateDispatchIntentConstraints({ ...baseIntent, routing: { requiredOs: "darwin" } }).ok, false);

  // Undefined fields inside routing do not perturb digest stability
  assert.equal(
    computeDispatchDigest(autoIntent),
    computeDispatchDigest({ ...autoIntent, routing: { requiredOs: "darwin", executionHint: "offload", requiredArch: undefined } }),
  );

  // Confirmed auto receipt stores concrete winner targetServerId + selectionMode: "auto"
  const confirmedAuto = {
    targetServerId: "srv_maca",
    selectionMode: "auto" as const,
    project: autoIntent.project!,
    taskId: autoIntent.taskId,
    attemptId: autoIntent.attemptId,
    idempotencyKey: autoIntent.idempotencyKey,
    normalizedConfigDigest: computeDispatchDigest(autoIntent),
    status: "confirmed" as const,
    workspaceId: "ws_auto",
    agentId: "ag_auto",
    createdAt: 10,
    updatedAt: 20,
  };

  assert.equal(resolveDispatchReceipt(autoIntent, confirmedAuto).action, "reuse");
  assert.equal(resolveDispatchReceipt(autoIntent, { ...confirmedAuto, status: "unknown" }).action, "hold");
  assert.equal(resolveDispatchReceipt(autoIntent, { ...confirmedAuto, status: "pending" }).action, "hold");
  // Changing routing constraints or switching to explicit targetServerId triggers DISPATCH_CONFLICT
  assert.equal(
    resolveDispatchReceipt({ ...autoIntent, routing: { requiredOs: "win32" } }, confirmedAuto).action,
    "reject",
  );
  assert.equal(
    resolveDispatchReceipt({ ...autoIntent, targetServerId: "srv_maca", routing: undefined }, confirmedAuto).action,
    "reject",
  );
});

test("checkTargetRoute and mapPaseoAgentCreateOptions auto-select ready provider/model and fail closed when absent", () => {
  assert.deepEqual(checkTargetRoute({ selfServerId: "mbp", targetServerId: "mbp" }), { ok: true, isSelf: true });
  assert.equal(
    checkTargetRoute({
      selfServerId: "mbp",
      targetServerId: "win",
      node: { serverId: "win", name: "win", status: "online", enabled: true, linkKind: "app-only" },
    }).ok,
    false,
  );

  // Auto-picks first ready provider + defaultModel when omitted.
  const auto = mapPaseoAgentCreateOptions({
    cwd: "/work/repo",
    intent: baseIntent,
    agentLabel: "worker#AB12",
    capabilities: {
      providers: [
        { id: "offline-one", ready: false, models: [], modes: [] },
        { id: "codex", ready: true, models: ["gpt-6.2-sol"], defaultModel: "gpt-6.2-sol", modes: ["auto-review"] },
      ],
      projectCount: 1,
      observedAt: 1,
    },
  });
  assert.equal(auto.ok, true);
  if (auto.ok) assert.equal(auto.options.config.provider, "codex/gpt-6.2-sol");

  // Explicit unavailable model fails closed.
  const miss = mapPaseoAgentCreateOptions({
    cwd: "/work/repo",
    intent: { ...baseIntent, provider: "codex", model: "missing" },
    agentLabel: "worker#AB12",
    capabilities: {
      providers: [{ id: "codex", ready: true, models: ["gpt-6.2-sol"], modes: ["auto-review"] }],
      projectCount: 1,
      observedAt: 1,
    },
  });
  assert.equal(miss.ok, false);
  if (!miss.ok) assert.equal(miss.errorCode, "CAPABILITY_UNAVAILABLE");

  // Zero ready providers fails closed.
  const none = mapPaseoAgentCreateOptions({
    cwd: "/work/repo",
    intent: baseIntent,
    agentLabel: "worker#AB12",
    capabilities: { providers: [], projectCount: 0, observedAt: 1 },
  });
  assert.equal(none.ok, false);
  if (!none.ok) assert.equal(none.errorCode, "CAPABILITY_UNAVAILABLE");
});

test("Ticket 03: matchProjectsByCwd matches exact roots, subdirectories, Windows paths, avoids sibling prefix, and orders deepest first", () => {
  const projects: PaseoProjectSummary[] = [
    { projectId: "prj_outer", name: "repos", rootPath: "/Users/dev/repos", kind: "directory" },
    { projectId: "prj_app", name: "agentmesh", rootPath: "/Users/dev/repos/agentmesh/", kind: "git" },
    { projectId: "prj_win", name: "winapp", rootPath: "C:\\Work\\WinApp", kind: "git" },
  ];
  assert.deepEqual(
    matchProjectsByCwd("/Users/dev/repos/agentmesh", projects).map(p => p.projectId),
    ["prj_app", "prj_outer"],
  );
  assert.deepEqual(
    matchProjectsByCwd("/Users/dev/repos/agentmesh/packages/mesh-core", projects).map(p => p.projectId),
    ["prj_app", "prj_outer"],
  );
  assert.deepEqual(
    matchProjectsByCwd("/Users/dev/repos/agentmesh-2", projects).map(p => p.projectId),
    ["prj_outer"],
  );
  assert.deepEqual(
    matchProjectsByCwd("c:/work/winapp/src", projects).map(p => p.projectId),
    ["prj_win"],
  );
  assert.deepEqual(matchProjectsByCwd("/unrelated/dir", projects), []);
});

test("Ticket 04: sanitizeDispatchErrorText redacts URLs, IPs, tokens, and control characters", () => {
  const fakeKey = ["sk", "canary0123456789"].join("-");
  const raw = `POST https://user:pass@secret.example/v1?token=CANARY1 failed from 10.0.0.5:8080\nAuth: Bearer abc.def.ghi api_key=MYSECRET ${fakeKey}\x07`;
  const cleaned = sanitizeDispatchErrorText(raw, 240);
  assert.ok(cleaned);
  for (const canary of ["secret.example", "CANARY1", "10.0.0.5", "abc.def.ghi", "MYSECRET", fakeKey, "\x07", "\n"]) {
    assert.equal(cleaned.includes(canary), false, `expected ${canary} to be redacted in: ${cleaned}`);
  }
  assert.match(cleaned, /\[url\]/);
  assert.match(cleaned, /\[ip\]/);
  assert.match(cleaned, /\[redacted\]/);
  assert.equal(sanitizeDispatchErrorText("   "), undefined);
  assert.equal(sanitizeDispatchErrorText(undefined), undefined);
});

test("Ticket 05: mapPaseoAgentCreateOptions stamps agentmesh.idempotencyKey label", () => {
  const mapped = mapPaseoAgentCreateOptions({
    cwd: "/work/repo",
    intent: baseIntent,
    agentLabel: "worker#AB12",
    capabilities: {
      providers: [{ id: "codex", ready: true, models: ["gpt-5"], defaultModel: "gpt-5", modes: [] }],
      projectCount: 1,
      observedAt: 1,
    },
  });
  assert.equal(mapped.ok, true);
  if (mapped.ok) {
    assert.deepEqual(mapped.options.labels, {
      "agentmesh.task": "t1",
      "agentmesh.attempt": "a1",
      "agentmesh.idempotencyKey": "k1",
    });
  }
});

test("Ticket 06: mapPaseoAgentCreateOptions picks the first ready provider supporting requested model/mode when provider is omitted", () => {
  const mapped = mapPaseoAgentCreateOptions({
    cwd: "/work/repo",
    intent: { ...baseIntent, model: "claude-opus-4", modeId: "plan" },
    agentLabel: "worker#AB12",
    capabilities: {
      providers: [
        { id: "codex", ready: true, models: ["gpt-5"], defaultModel: "gpt-5", modes: ["edit"] },
        { id: "claude", ready: true, models: ["claude-opus-4"], defaultModel: "claude-opus-4", modes: ["plan", "edit"] },
      ],
      projectCount: 1,
      observedAt: 1,
    },
  });
  assert.equal(mapped.ok, true);
  if (mapped.ok) {
    assert.equal(mapped.options.config.provider, "claude/claude-opus-4");
    assert.equal(mapped.options.config.modeId, "plan");
  }
});

test("EP-2/EP-5: ephemeral workspaceMode validates mutual exclusion, computes distinct digests, and maps options without cwd", () => {
  // Reject project, cwd, or missing project in project mode
  const badWithProject = validateDispatchIntentConstraints({
    targetServerId: "auto",
    workspaceMode: "ephemeral",
    project: "agentmesh",
    taskId: "t-eph",
    attemptId: "a1",
    idempotencyKey: "k-eph",
    prompt: "Check host uptime",
  });
  assert.equal(badWithProject.ok, false);
  if (!badWithProject.ok) assert.equal(badWithProject.errorCode, "DISPATCH_CONFIG_INVALID");

  const badWithCwd = validateDispatchIntentConstraints({
    targetServerId: "mac-a",
    workspaceMode: "ephemeral",
    cwd: "/tmp",
    taskId: "t-eph",
    attemptId: "a1",
    idempotencyKey: "k-eph",
    prompt: "Check host uptime",
  });
  assert.equal(badWithCwd.ok, false);
  if (!badWithCwd.ok) assert.equal(badWithCwd.errorCode, "DISPATCH_CONFIG_INVALID");

  const missingProjectInProjectMode = validateDispatchIntentConstraints({
    targetServerId: "auto",
    taskId: "t-proj",
    attemptId: "a1",
    idempotencyKey: "k-proj",
    prompt: "Run tests",
  });
  assert.equal(missingProjectInProjectMode.ok, false);

  const ephIntent = {
    targetServerId: "auto" as const,
    workspaceMode: "ephemeral" as const,
    taskId: "t-eph",
    attemptId: "a1",
    idempotencyKey: "k-eph",
    prompt: "Check host uptime",
  };
  assert.equal(validateDispatchIntentConstraints(ephIntent).ok, true);

  // Backward compatibility: project-mode digest matches when workspaceMode is omitted vs "project"
  assert.equal(
    computeDispatchDigest(baseIntent),
    computeDispatchDigest({ ...baseIntent, workspaceMode: "project" }),
  );

  // Flipping workspaceMode on the same idempotencyKey rejects with DISPATCH_CONFLICT
  const ephDigest = computeDispatchDigest(ephIntent);
  const storedEph = {
    targetServerId: "mac-a",
    selectionMode: "auto" as const,
    workspaceMode: "ephemeral" as const,
    project: "__ephemeral__",
    taskId: "t-eph",
    attemptId: "a1",
    idempotencyKey: "k-eph",
    normalizedConfigDigest: ephDigest,
    status: "confirmed" as const,
    workspaceId: "wks_eph1",
    agentId: "ag_eph1",
    createdAt: 1,
    updatedAt: 2,
  };
  assert.equal(resolveDispatchReceipt(ephIntent, storedEph).action, "reuse");
  assert.equal(
    resolveDispatchReceipt({ ...ephIntent, workspaceMode: "project", project: "__ephemeral__" }, storedEph).action,
    "reject",
  );

  // mapPaseoAgentCreateOptions permits omitted cwd in ephemeral mode
  const mapped = mapPaseoAgentCreateOptions({
    intent: ephIntent,
    agentLabel: "worker#AA11",
    capabilities: {
      providers: [{ id: "codex", ready: true, models: ["gpt-5"], defaultModel: "gpt-5", modes: [] }],
      projectCount: 0,
      observedAt: 1,
    },
  });
  assert.equal(mapped.ok, true);
  if (mapped.ok) {
    assert.equal(mapped.options.cwd, undefined);
    assert.equal(mapped.options.config.provider, "codex/gpt-5");
  }
});

test("RP-1 core: provisionRepo digest preserves backward compatibility for never/omitted and validates mutual exclusion", () => {
  const base = {
    targetServerId: "auto" as const,
    project: "agentmesh",
    prompt: "Run tests",
    taskId: "t-rp",
    attemptId: "a1",
    idempotencyKey: "k-rp",
  };
  assert.equal(
    computeDispatchDigest(base),
    computeDispatchDigest({ ...base, provisionRepo: "never" }),
  );
  assert.notEqual(
    computeDispatchDigest(base),
    computeDispatchDigest({ ...base, provisionRepo: "bundle" }),
  );
  assert.equal(
    validateDispatchIntentConstraints({ ...base, provisionRepo: "never", provisionOptions: { registerAsProject: true } }).ok,
    false,
  );
  assert.equal(
    validateDispatchIntentConstraints({ ...base, workspaceMode: "ephemeral", project: undefined, provisionRepo: "bundle" }).ok,
    false,
  );
  assert.equal(
    validateDispatchIntentConstraints({ ...base, targetServerId: "srv_win", cwd: "/repo", provisionRepo: "bundle" }).ok,
    false,
  );
  assert.equal(
    validateDispatchIntentConstraints({ ...base, provisionRepo: "bundle", provisionOptions: { ref: "main", registerAsProject: false } }).ok,
    true,
  );
});
