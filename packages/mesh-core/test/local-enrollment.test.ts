import assert from "node:assert/strict";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { MeshError, repairLocalEnrollment } from "../src/index.js";
import { enrolledNode } from "./enrolled-node.js";

const binaries = process.env.AGENTMESH_STOCK_BIN_DIR;
test("stock local TLS re-enrollment keeps the peer after offline rotation and an address change", {
  skip: !binaries || process.platform === "win32", timeout: 60_000,
}, async t => {
  const { root, nodePath, dataDir, hubDir, ca, call, token, admin, hub, start, initial, state } = await enrolledNode(t, true);
  await state("export", "old");
  const prior = join(root, "old", "credential.json");
  const credential = JSON.parse(await readFile(prior, "utf8"));
  const oldKey = Buffer.from(credential.trusted_keys[0].public_key, "base64");
  credential.control_plane_url = "https://192.168.12.34:" + hub.value;
  await writeFile(prior, JSON.stringify(credential));
  await state("import", "old");
  const input = { nodePath, dataDir, hubDir, controlPlaneUrl: "https://LocalHost:" + hub.value, signal: t.signal };
  const db = join(dataDir, "agent.db");
  const before = await readFile(db);
  const rejected = (error: unknown) => error instanceof MeshError && !error.message.includes(root) &&
    !error.message.includes(token) && !error.message.includes("127.0.0.1");
  await assert.rejects(repairLocalEnrollment({ ...input, signal: AbortSignal.abort() }), rejected);
  await assert.rejects(repairLocalEnrollment({ ...input, controlPlaneUrl: "http://127.0.0.1:" + hub.value }), rejected);
  await writeFile(join(dataDir, "hub.crt"), ca + ca);
  await assert.rejects(repairLocalEnrollment(input), rejected);
  await writeFile(join(dataDir, "hub.crt"), ca);
  // Simulate replacement during a staged export. The verified snapshot must be invalidated.
  const swapped = join(root, "swapped");
  await writeFile(swapped, before, { mode: 0o600 });
  const shim = join(root, "replace-during-export");
  await writeFile(shim, '#!/bin/sh\n/bin/mv "' + swapped + '" "' + db + '" || exit 1\nexec "' + nodePath + '" "$@"\n', { mode: 0o700 });
  await assert.rejects(repairLocalEnrollment({ ...input, nodePath: shim }), rejected);
  assert.ok(before.equals(await readFile(db)));
  assert.equal(JSON.parse((await call("/admin/bootstrap-tokens")).toString()).tokens
    .filter((row: { role: string }) => row.role === "mesh:role:node").length, 1);
  await chmod(db, 0o644);
  await assert.rejects(repairLocalEnrollment(input), MeshError);
  await chmod(db, 0o600);
  assert.ok(before.equals(await readFile(db)));
  for (let i = 0; i < 70 && (await call("/keys")).includes(oldKey); i++) await sleep(200);
  assert.ok(!(await call("/keys")).includes(oldKey));
  await hub.stop();
  await start(hub.value);
  const { DatabaseSync } = await import("node:sqlite");
  function grants() {
    const db = new DatabaseSync(join(hubDir, "agentmesh.db"), { readOnly: true });
    try {
      return JSON.stringify({
        nodes: db.prepare(`SELECT peer_id, role, enrollment_type, owner_id, labels_json, banned, autonomous_recovery,
          ephemeral FROM nodes ORDER BY peer_id`).all(),

      });
    } finally { db.close(); }
  }
  const originalGrants = grants();
  const originalPolicy = await call("/admin/policy");
  const result = await repairLocalEnrollment(input);
  assert.ok(originalGrants === grants(), "membership and privileges must be unchanged");
  assert.ok(originalPolicy.equals(await call("/admin/policy")), "policy must be unchanged");
  assert.ok((await readFile(join(hubDir, "admin-token"), "utf8")).trim() === admin);
  assert.equal(result.peerId, initial.value);
  await state("export", "current");
  assert.ok((await readFile(join(root, "old", "identity.key"))).equals(await readFile(join(root, "current", "identity.key"))));
  const next = JSON.parse(await readFile(join(root, "current", "credential.json"), "utf8"));
  assert.equal(next.control_plane_url, input.controlPlaneUrl);
  assert.ok(next.trusted_keys.some((row: { public_key: string }) => !Buffer.from(row.public_key, "base64").equals(oldKey)));
  const tokens = JSON.parse((await call("/admin/bootstrap-tokens")).toString()).tokens;
  assert.ok(tokens.some((row: { role: string; revoke_time: string }) => row.role === "mesh:role:node" && row.revoke_time));
});
