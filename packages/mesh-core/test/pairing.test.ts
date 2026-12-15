import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { startInspectionBridge, type HostRuntimeAdapter, type PairingPolicy } from "../src/index.js";
import { MemoryHost, startNode } from "./seam.js";

test("pairing grants require explicit peer approval or a verified role for direct links only", async t => {
  const log = t.mock.method(console, "info", () => {});
  const node = await startNode(t, "tcp");
  const { client, dataDir, faults, targets } = node;
  await client.refresh();
  let issued = 0;
  const pairing: PairingPolicy = {
    mode: "off", approvedPeerIds: [], trustedRoles: ["team"], tailscaleUrl: null,
  };
  const host: HostRuntimeAdapter = new MemoryHost();
  const bridge = await startInspectionBridge({ port: 0, client, host, dataDir, allowedProjectIds: [], pairing });
  t.after(() => bridge.close());
  targets.set("/mesh/builder/mcp/memory", { port: bridge.address.port, token: await readFile(join(dataDir, "bridge.token"), "utf8") });
  const request = (args = {}) => client.callMcp("builder", "memory", "mesh_request_host_pairing", args);
  const denied = { status: 403 };
  await assert.rejects(request(), denied);
  pairing.mode = "manual-approval";
  await assert.rejects(request({ peerId: "local" }), denied);
  await assert.rejects(request(), denied);
  pairing.approvedPeerIds = ["local"];
  await assert.rejects(request(), denied); // No host pairing capability.
  host.createNativePairingOffer = async caller => {
    assert.equal(caller.peerId, "local");
    issued++;
    return { transport: "paseo-relay", connection: "https://app.paseo.sh/#offer=test", serverId: "srv" };
  };
  assert.equal((await request()).transport, "paseo-relay");
  pairing.mode = "tailscale-trusted-roles";
  await assert.rejects(request(), denied);
  pairing.tailscaleUrl = "ws://100.80.12.1:6767";
  await assert.rejects(request(), denied);
  faults.set("/mesh/peer/local/evidence", { status: 200, body: { peer_id: "local", roles: ["team"] } });
  host.createNativePairingOffer = async caller => {
    assert.deepEqual(caller, { peerId: "local", roles: ["team"] });
    return { serverId: "srv", transport: "tailscale", connection: pairing.tailscaleUrl! };
  };
  assert.equal((await request()).transport, "tailscale");
  assert.equal(issued, 1);
  assert.equal(log.mock.callCount(), 2);
  for (const { arguments: [entry] } of log.mock.calls) {
    assert.deepEqual(entry, { timestamp: entry.timestamp, callerPeerId: "local", projectId: null,
      meshTaskId: null, outcome: "pairing.granted" });
  }
});
