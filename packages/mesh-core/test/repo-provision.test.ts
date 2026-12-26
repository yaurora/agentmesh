import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_MAX_BUNDLE_BYTES,
  computeRepoKey,
  repoProvisionModeSchema,
  repoProvisionOptionsSchema,
  sanitizeGitRemoteUrl,
  sanitizeRepoFolderName,
  validateReposRoot,
} from "../src/index.js";

test("RP-1/RP-7 core: sanitizeGitRemoteUrl strips credentials, rejects unsafe schemes/injection, and computes stable identity", () => {
  const httpsWithCreds = sanitizeGitRemoteUrl("https://alice:ghp_secretToken99@github.com/Acme/AgentMesh.git?ref=main#frag");
  assert.equal(httpsWithCreds.ok, true);
  if (httpsWithCreds.ok) {
    assert.equal(httpsWithCreds.url, "https://github.com/Acme/AgentMesh.git");
    assert.equal(httpsWithCreds.canonicalIdentity, "github.com/Acme/AgentMesh");
    assert.equal(httpsWithCreds.url.includes("alice"), false);
    assert.equal(httpsWithCreds.url.includes("secretToken"), false);
  }

  const scp = sanitizeGitRemoteUrl("git@github.com:Acme/AgentMesh.git");
  assert.equal(scp.ok, true);
  if (scp.ok) {
    assert.equal(scp.url, "git@github.com:Acme/AgentMesh.git");
    assert.equal(scp.canonicalIdentity, "github.com/Acme/AgentMesh");
  }

  const sshUrl = sanitizeGitRemoteUrl("ssh://git:pw123@gitlab.example.com:2222/team/app.git");
  assert.equal(sshUrl.ok, true);
  if (sshUrl.ok) {
    assert.equal(sshUrl.url, "ssh://git@gitlab.example.com:2222/team/app.git");
    assert.equal(sshUrl.url.includes("pw123"), false);
  }

  // Unsafe schemes and option injection are rejected.
  assert.equal(sanitizeGitRemoteUrl("ext::sh -c touch").ok, false);
  assert.equal(sanitizeGitRemoteUrl("-u./evil").ok, false);
  assert.equal(sanitizeGitRemoteUrl("file:///tmp/repo").ok, false);
  assert.equal(sanitizeGitRemoteUrl("file:///tmp/repo", { allowFile: true }).ok, true);
  assert.equal(sanitizeGitRemoteUrl("https://github.com/a/b\n").ok, false);
  assert.equal(sanitizeGitRemoteUrl("git:pass@github.com:a/b.git").ok, false);
});

test("RP-1 core: computeRepoKey, sanitizeRepoFolderName, validateReposRoot, and option schemas", () => {
  assert.equal(DEFAULT_MAX_BUNDLE_BYTES, 209_715_200);
  assert.equal(repoProvisionModeSchema.parse("bundle"), "bundle");
  assert.throws(() => repoProvisionOptionsSchema.parse({ ref: "--upload-pack=evil" }));
  assert.throws(() => repoProvisionOptionsSchema.parse({ ref: "main..HEAD" }));
  assert.throws(() => repoProvisionOptionsSchema.parse({ maxBundleBytes: 100 }));
  assert.equal(repoProvisionOptionsSchema.parse({ ref: "feat/0.7.0", registerAsProject: true }).registerAsProject, true);

  const k1 = computeRepoKey("Agent Mesh!", "github.com/Acme/AgentMesh");
  const k2 = computeRepoKey("Agent Mesh!", "GITHUB.COM/acme/agentmesh");
  assert.equal(k1, k2);
  assert.match(k1, /^agent-mesh-[a-f0-9]{12}$/);

  assert.equal(sanitizeRepoFolderName("agentmesh"), "agentmesh");
  assert.equal(sanitizeRepoFolderName("../evil/repo"), "repo");
  assert.equal(sanitizeRepoFolderName(".."), "repo");

  assert.equal(validateReposRoot("~/repos").ok, true);
  assert.equal(validateReposRoot("C:\\repo").ok, true);
  assert.equal(validateReposRoot("/Users/dev/../etc").ok, false);
  assert.equal(validateReposRoot("-bad").ok, false);
  assert.equal(validateReposRoot(`bad${String.fromCharCode(7)}path`).ok, false);
  assert.equal(validateReposRoot("   ").ok, false);
});
