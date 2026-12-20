import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type CapabilityManifest,
  type TeamMemberRecord,
  type TeamRecord,
  importPaseoAgentTeam,
  loadProjectInstructions,
  mergeProjectInstructions,
  rankMemberPlacement,
  recheckDispatch,
  requiresReReview,
  resolveMemberSettings,
  selectMemoryForSession,
} from "../src/index.js";

const now = Date.now();
const studioManifest: CapabilityManifest = {
  peerId: "studio", os: "darwin", arch: "arm64", hardware: ["M3 Ultra", "xcode"],
  providers: [
    { id: "codex", ready: true, models: ["gpt-5.3-codex"], modes: ["auto-review", "default", "full-access"], defaultModel: "gpt-5.3-codex" },
    { id: "claude", ready: true, models: ["claude-sonnet-4.6"], modes: ["claude-auto", "default"], defaultModel: "claude-sonnet-4.6" },
  ],
  tools: ["git", "xcode", "node"], skills: ["tdd"],
  repositories: ["github.com/acme/checkout-api", "github.com/acme/ios-client"],
  load: { active: 2, max: 6 }, allowClone: true, updatedAt: now,
};

const linuxManifest: CapabilityManifest = {
  peerId: "linux-qa", os: "linux", arch: "x86_64", hardware: ["nvidia-l4"],
  providers: [
    { id: "codex", ready: true, models: ["gpt-5.3-codex"], modes: ["auto-review", "default"], defaultModel: "gpt-5.3-codex" },
  ],
  tools: ["git", "docker", "k6"], skills: ["tdd"],
  repositories: ["github.com/acme/checkout-api"],
  load: { active: 0, max: 6 }, allowClone: true, updatedAt: now,
};

const laptopManifest: CapabilityManifest = {
  peerId: "laptop", os: "darwin", arch: "arm64", hardware: ["M4 Pro"],
  providers: [
    { id: "claude", ready: true, models: ["claude-sonnet-4.6"], modes: ["claude-auto", "default"], defaultModel: "claude-sonnet-4.6" },
  ],
  tools: ["git", "node"], skills: [],
  repositories: [],
  load: { active: 1, max: 4 }, allowClone: false, updatedAt: now,
};

const backendMember: TeamMemberRecord = {
  id: "backend", name: "Backend Engineer", instructions: "Keep checkout idempotent.",
  providerChoices: [{ provider: "codex", model: "gpt-5.3-codex" }],
  launchModePolicy: { allowUnattended: false },
  requiredTools: ["git"], requiredSkills: ["tdd"],
  reportsTo: "lead",
  placement: { kind: "auto" },
  maxConcurrent: 3,
};

const iosMember: TeamMemberRecord = {
  id: "ios", name: "iOS Builder", instructions: "Maintain SwiftUI retry banner.",
  providerChoices: [],
  launchModePolicy: { allowUnattended: false },
  requiredTools: ["xcode"], requiredSkills: [],
  reportsTo: "lead",
  placement: { kind: "pinned", machines: ["studio"] },
  maxConcurrent: 2,
};

test("capability ranking prioritizes existing task session, then existing clone, then lower load, then owner order", () => {
  // Without existing session: linux-qa has lower load (0/6 vs 2/6) and has clone -> ranks #1!
  const first = rankMemberPlacement({
    member: backendMember,
    repositoryId: "github.com/acme/checkout-api",
    taskId: "t1",
    existingSessions: [],
    manifests: [studioManifest, linuxManifest, laptopManifest],
    machineOrder: ["studio", "linux-qa", "laptop"],
  });
  assert.deepEqual(first.eligible.map(e => e.peerId), ["linux-qa", "studio"]);
  assert.ok(first.ineligible.some(i => i.peerId === "laptop"), "laptop lacks codex + repo + tdd skill");

  // With existing session of backend for t1 on studio -> studio wins #1 to continue session!
  const continued = rankMemberPlacement({
    member: backendMember,
    repositoryId: "github.com/acme/checkout-api",
    taskId: "t1",
    existingSessions: [{ sessionId: "sess-42", memberId: "backend", taskId: "t1", peerId: "studio" }],
    manifests: [studioManifest, linuxManifest],
    machineOrder: ["linux-qa", "studio"],
  });
  assert.equal(continued.eligible[0]!.peerId, "studio");
  assert.equal(continued.eligible[0]!.continueSessionId, "sess-42");

  // Pinned member runs ONLY on pinned machines, waiting with reason if unavailable
  const pinnedMissing = rankMemberPlacement({
    member: iosMember,
    repositoryId: "github.com/acme/ios-client",
    taskId: "t2",
    existingSessions: [],
    manifests: [linuxManifest, laptopManifest],
    machineOrder: ["linux-qa", "laptop"],
  });
  assert.equal(pinnedMissing.eligible.length, 0);
  assert.match(pinnedMissing.waitingReason ?? "", /studio/i);
});

test("unset member settings resolve from executing machine with recorded sources; dispatch refuses signed-out provider", () => {
  const resolved = resolveMemberSettings(iosMember, studioManifest, {
    defaultProvider: "claude", defaultModel: "claude-sonnet-4.6", defaultEffort: "medium",
  });
  assert.equal(resolved.provider, "claude");
  assert.equal(resolved.providerSource, "machine");
  assert.equal(resolved.launchMode, "claude-auto");
  assert.equal(resolved.launchModeSource, "reviewed-auto");

  // Signed-out provider at dispatch time fails closed with no substitution or fallback
  const signedOut: CapabilityManifest = {
    ...studioManifest,
    providers: studioManifest.providers.map(p => p.id === "codex" ? { ...p, ready: false } : p),
  };
  assert.throws(
    () => recheckDispatch(backendMember, { provider: "codex", model: "gpt-5.3-codex", repositoryId: "github.com/acme/checkout-api" }, signedOut),
    /signed out|unavailable|not ready/i,
  );
});

test("project instructions narrow-only merge, unknown member diagnostics, memory scoping, revision pin, and paseo-agent-team import", async t => {
  const repoDir = await mkdtemp(join(tmpdir(), "mesh-proj-"));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await mkdir(join(repoDir, ".agentmesh", "teams"), { recursive: true });
  await writeFile(join(repoDir, ".agentmesh", "teams", "core-eng.json"), JSON.stringify({
    members: {
      "Backend Engineer": {
        ownedFolders: ["src/checkout", "test/checkout"],
        instructions: "Run k6 idempotency test.",
        checks: ["npm run test:checkout"],
        allowedProviders: ["codex", "evil-unapproved-provider"],
        allowedTools: ["git", "rm-rf-everything"],
      },
      "Ghost Role": { ownedFolders: ["docs"] },
    },
  }));

  const team: TeamRecord = {
    id: "team-1", slug: "core-eng", name: "Core Engineering", leadMemberId: "lead",
    process: ["plan", "build", "verify"], defaultTools: ["git"], defaultSkills: ["tdd"],
    repositories: ["github.com/acme/checkout-api"],
    members: [backendMember, iosMember],
    revision: "rev-7",
  };

  const loaded = await loadProjectInstructions(repoDir, "core-eng");
  assert.ok(loaded);
  const merged = mergeProjectInstructions(team, loaded!);
  assert.deepEqual(merged.unknownMembers, ["Ghost Role"]);
  const be = merged.members.get("backend")!;
  assert.deepEqual(be.writeScope, ["src/checkout", "test/checkout"]);
  assert.match(be.instructions, /Run k6 idempotency test/);
  // Narrow-only: evil-unapproved-provider and rm-rf-everything cannot widen team member policy!
  assert.deepEqual(be.allowedProviders, ["codex"]);
  assert.ok(!be.allowedTools.includes("rm-rf-everything"));
  assert.ok(merged.warnings.length >= 1);

  // Project-tagged memory only flows to matching repository sessions
  const mem = selectMemoryForSession([
    { id: "m1", teamId: "team-1", text: "Always write TDD tests", authorPeerId: "studio" },
    { id: "m2", teamId: "team-1", repositoryId: "github.com/acme/checkout-api", text: "Orders table uses idempotency_key", authorPeerId: "studio" },
    { id: "m3", teamId: "team-1", repositoryId: "github.com/acme/ios-client", text: "Use Xcode 17", authorPeerId: "studio" },
  ], "team-1", "backend", "github.com/acme/checkout-api");
  assert.deepEqual(mem.map(m => m.id), ["m1", "m2"]);

  // Mid-run team edit pins approved revision until re-reviewed
  assert.equal(requiresReReview("rev-7", "rev-7"), false);
  assert.equal(requiresReReview("rev-7", "rev-8"), true);

  // One-time import from paseo-agent-team JSON
  const imported = importPaseoAgentTeam({
    name: "Checkout Squad",
    orchestrator: "architect",
    roles: [
      { id: "architect", name: "Architect", provider: "claude", model: "claude-sonnet-4.6", effort: "high", instructions: "Lead the team." },
      { id: "dev", name: "Implementer", provider: "codex", model: "gpt-5.3-codex", instructions: "Ship fixes.", folders: ["src/api"] },
    ],
  });
  assert.equal(imported.team.leadMemberId, "architect");
  assert.equal(imported.team.members.length, 2);
  assert.deepEqual(imported.projectInstructions.members["Implementer"]?.ownedFolders, ["src/api"]);
});

test("an interactive-only executor cannot be placed, resolved or resumed", () => {
  const manifest = { ...studioManifest, providers: studioManifest.providers.map(p => ({ ...p, modes: ["default"] })) };
  const repositoryId = "github.com/acme/checkout-api";
  const plan = rankMemberPlacement({ member: backendMember, repositoryId, taskId: "t1", existingSessions: [],
    machineOrder: ["studio"], manifests: [manifest] });
  assert.equal(plan.eligible.length, 0);
  assert.throws(() => resolveMemberSettings(backendMember, manifest, { defaultProvider: "codex" }), /unattended/);
  assert.throws(() => recheckDispatch(backendMember, { provider: "codex", model: "gpt-5.3-codex", repositoryId }, manifest), /unattended/);
});
