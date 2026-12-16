import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bindRepositories, capabilityManifestSchema, manifestAgeMs,
  normalizeRepositoryId, selectLaunchMode,
} from "../src/index.js";

test("normalizeRepositoryId normalizes SSH/HTTPS remotes, distinguishes forks, and rejects non-remotes", () => {
  assert.equal(normalizeRepositoryId("git@github.com:Acme/Checkout-API.git"), "github.com/acme/checkout-api");
  assert.equal(normalizeRepositoryId("https://user:secret@GitHub.com/acme/checkout-api/"), "github.com/acme/checkout-api");
  assert.equal(normalizeRepositoryId("git+ssh://git@github.com/acme/checkout-api.git"), "github.com/acme/checkout-api");
  // Forks are distinct repositories
  assert.notEqual(
    normalizeRepositoryId("git@github.com:acme/checkout-api.git"),
    normalizeRepositoryId("git@github.com:forker/checkout-api.git"),
  );
  // Missing / local file remotes are rejected
  assert.equal(normalizeRepositoryId(""), undefined);
  assert.equal(normalizeRepositoryId("file:///Users/me/repo"), undefined);
  assert.equal(normalizeRepositoryId("/Users/me/repo"), undefined);
});

test("bindRepositories auto-binds unique match, flags ambiguous clones, and marks missing clones with auto-clone eligibility", () => {
  const local = [
    { projectId: "p1", name: "Checkout", remoteUrl: "git@github.com:Acme/Checkout.git" },
    { projectId: "p2", name: "iOS A", remoteUrl: "https://github.com/acme/ios.git" },
    { projectId: "p3", name: "iOS B", remoteUrl: "git@github.com:acme/ios.git" },
    { projectId: "p4", name: "NoGit" },
  ];
  const bound = bindRepositories(
    ["github.com/acme/checkout", "github.com/acme/ios", "github.com/acme/missing"],
    local,
    { allowClone: true },
  );
  assert.deepEqual(bound.get("github.com/acme/checkout"), { status: "bound", projectId: "p1", candidates: ["p1"] });
  assert.deepEqual(bound.get("github.com/acme/ios"), { status: "ambiguous", candidates: ["p2", "p3"] });
  assert.deepEqual(bound.get("github.com/acme/missing"), { status: "missing", clonable: true, candidates: [] });

  // Owner disambiguates multiple clones explicitly
  const resolved = bindRepositories(["github.com/acme/ios"], local, {
    allowClone: false,
    explicitBindings: { "github.com/acme/ios": "p3" },
  });
  assert.deepEqual(resolved.get("github.com/acme/ios"), { status: "bound", projectId: "p3", candidates: ["p2", "p3"] });

  const noClone = bindRepositories(["github.com/acme/missing"], local, { allowClone: false });
  assert.deepEqual(noClone.get("github.com/acme/missing"), { status: "missing", clonable: false, candidates: [] });
});

test("selectLaunchMode prioritizes reviewed automatic modes and blocks unattended full-access unless explicitly allowed", () => {
  assert.deepEqual(
    selectLaunchMode({ allowUnattended: false }, ["default", "auto-review", "full-access"]),
    { modeId: "auto-review", source: "reviewed-auto" },
  );
  assert.deepEqual(
    selectLaunchMode({ allowUnattended: false }, ["default", "claude-auto", "full-access"]),
    { modeId: "claude-auto", source: "reviewed-auto" },
  );
  assert.deepEqual(
    selectLaunchMode({ allowUnattended: false }, ["default", "full-access"]),
    { modeId: "default", source: "provider-default" },
  );
  // Requesting full-access without allowUnattended is rejected
  assert.throws(
    () => selectLaunchMode({ modeId: "full-access", allowUnattended: false }, ["default", "full-access"]),
    /unattended|explicitly/i,
  );
  // Allowed when explicitly opted in by member
  assert.deepEqual(
    selectLaunchMode({ modeId: "full-access", allowUnattended: true }, ["default", "full-access"]),
    { modeId: "full-access", source: "member" },
  );
});

test("capabilityManifestSchema enforces strict fields, forbids local paths, and computes staleness age", () => {
  const now = Date.now();
  const manifest = capabilityManifestSchema.parse({
    peerId: "studio",
    os: "darwin",
    arch: "arm64",
    hardware: ["M3 Ultra", "192GB"],
    providers: [{ id: "codex", ready: true, models: ["gpt-5.3-codex"], modes: ["auto-review", "default"], defaultModel: "gpt-5.3-codex" }],
    tools: ["git", "xcode", "docker"],
    skills: ["tdd"],
    repositories: ["github.com/acme/checkout-api"],
    load: { active: 2, max: 6 },
    allowClone: true,
    updatedAt: now - 45_000,
  });
  assert.equal(manifest.peerId, "studio");
  assert.equal(manifestAgeMs(manifest, now), 45_000);

  // Rejects unknown secret/path keys and local filesystem paths in repositories
  assert.equal(capabilityManifestSchema.safeParse({ ...manifest, localPath: "/Users/me" }).success, false);
  assert.equal(capabilityManifestSchema.safeParse({ ...manifest, repositories: ["/Users/me/repo"] }).success, false);
});
