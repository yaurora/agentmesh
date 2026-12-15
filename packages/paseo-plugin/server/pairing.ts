import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import type { Diagnostic, PairingPolicy } from "@agentmesh/core";
import { offer, pairedRpc, pairRpc, unpairRpc } from "../shared/pairing";
import type { MeshSettings } from "../shared/settings";
import type { registerBridge } from "./bridge";

async function status(values: MeshSettings) {
  const { stdout } = await execCommand(values.paseoPath ?? "paseo", ["daemon", "status", "--json"], { timeout: 5000 });
  return JSON.parse(stdout);
}

export function pairingPolicy(values: MeshSettings): PairingPolicy {
  const { pairing } = values;
  return {
    ...pairing,
    async issue() {
      const { serverId } = await status(values);
      if (pairing.tailscaleUrl) return offer.parse({ serverId, transport: "tailscale", connection: pairing.tailscaleUrl });
      if (!pairing.relay || pairing.mode !== "manual-approval") throw new Error("No authorized transport.");
      const { stdout } = await execCommand(values.paseoPath ?? "paseo", ["daemon", "pair", "--relay", "--json"], { timeout: 10000 });
      const relay = JSON.parse(stdout);
      if (relay.relayEnabled !== true) throw new Error("Relay unavailable.");
      return offer.parse({ serverId, transport: "paseo-relay", connection: relay.url });
    },
  };
}

export async function pairingChecks(values: MeshSettings): Promise<Diagnostic[]> {
  const { pairing } = values;
  if (pairing.mode === "off") return [];
  const checks: Diagnostic[] = [];
  const state = await status(values).catch(() => null);
  if (pairing.tailscaleUrl || pairing.mode === "tailscale-trusted-roles" || !pairing.relay) {
    const ok = Boolean(pairing.tailscaleUrl && state?.tailscale?.ip);
    checks.push({ check: "Tailscale", ok, detail: ok ? "Tailnet address available." : "Check the tailnet address and Paseo listener." });
  }
  if (pairing.relay && pairing.mode === "manual-approval") {
    const ok = state?.relay?.enabled === true;
    checks.push({ check: "Paseo relay", ok, detail: ok ? "Relay enabled." : "Check the Paseo relay settings before pairing." });
  }
  return checks;
}

async function registrations(paseo: PaseoApi) {
  const { hosts } = await paseo.hosts.list();
  return hosts.filter(host => host.metadata["agentmesh.peerId"] &&
    host.source.key === "agentmesh:" + host.metadata["agentmesh.peerId"]);
}

export function registerPairing(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  const pending = new Map<string, string>();
  server.handle(pairedRpc, async (_, { paseo }) => {
    runtime.host.capture(paseo);
    return { peerIds: (await registrations(paseo)).map(row => row.metadata["agentmesh.peerId"]!) };
  });
  server.handle(unpairRpc, async ({ peerId }, { paseo }) => {
    runtime.host.capture(paseo);
    const row = (await registrations(paseo)).find(host => host.source.key === "agentmesh:" + peerId);
    if (row) await paseo.hosts.remove(row.registrationId);
    pending.delete(peerId);
    return { removed: Boolean(row) };
  });
  server.handle(pairRpc, async ({ peerId, service, confirmServerId }, { paseo }) => {
    runtime.host.capture(paseo);
    const { client } = runtime;
    const target = client?.snapshot({ type: "mcp" }).peers.find(peer => peer.peerId === peerId);
    if (!client || !target?.services.some(item => item.name === service)) throw new Error("Check peer discovery.");
    const result = offer.safeParse(await client.callMcp(peerId, service, "mesh_request_host_pairing", {}));
    if (!result.success) throw new Error("Invalid native pairing offer.");
    const { connection, serverId } = result.data;
    const sourceKey = "agentmesh:" + peerId;
    const previous = (await registrations(paseo)).find(host => host.source.key === sourceKey);
    const mismatch = () => {
      pending.set(peerId, serverId);
      return { status: "server_id_mismatch" as const, serverId };
    };
    const confirm = previous && confirmServerId === serverId && pending.get(peerId) === serverId;
    if (previous && !confirm && (previous.error?.code === "server_id_mismatch" ||
        (previous.serverId && previous.serverId !== serverId))) return mismatch();
    pending.delete(peerId);
    try {
      const host = previous
        ? await paseo.hosts.update(previous.registrationId, { connection, ...(confirm ? { replaceIdentity: true } : {}) })
        : await paseo.hosts.add({ connection, label: peerId, metadata: { "agentmesh.peerId": peerId }, sourceKey });
      if (host.error?.code === "server_id_mismatch") return mismatch();
      if (host.error) throw new Error();
      return { status: "paired" as const, serverId };
    } catch (error) {
      if ((error as { code?: string })?.code === "server_id_mismatch") return mismatch();
      throw new Error("Native host registration failed. Check Paseo host access.");
    }
  });
}
