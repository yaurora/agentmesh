import { MeshError } from "@agentmesh/core";
import { randomUUID } from "node:crypto";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import type { Diagnostic } from "@agentmesh/core";
import { offer, pairedRpc, pairRpc, unpairRpc } from "../shared/pairing";
import type { MeshSettings } from "../shared/settings";
import type { registerBridge } from "./bridge";

async function status(values: MeshSettings) {
  const { stdout } = await execCommand(values.paseoPath ?? "paseo", ["daemon", "status", "--json"], { timeout: 5000 });
  return JSON.parse(stdout);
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
  const pending = new Map<string, {
    service: string; registrationId: string; previousId: string | null;
    serverId: string; connection: string; confirmationId: string;
  }>();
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
  server.handle(pairRpc, async ({ peerId, service, confirmServerId, confirmationId }, { paseo }) => {
    runtime.host.capture(paseo);
    const { client } = runtime;
    const target = client?.snapshot({ type: "mcp" }).peers.find(peer => peer.peerId === peerId);
    if (!client || !target?.services.some(item => item.name === service)) return { status: "unavailable" as const, reason: "discovery" as const };
    const sourceKey = "agentmesh:" + peerId;
    const previous = (await registrations(paseo)).find(host => host.source.key === sourceKey);
    const confirm = confirmationId !== undefined || confirmServerId !== undefined;
    let connection: string, serverId: string;
    if (confirm) {
      // Consume exactly the offer the operator reviewed. A second call could rotate the connection.
      const saved = pending.get(peerId);
      if (!saved || !previous || saved.confirmationId !== confirmationId || saved.serverId !== confirmServerId ||
          saved.service !== service || saved.registrationId !== previous.registrationId || saved.previousId !== previous.serverId) {
        throw new Error("Refresh the pairing offer and verify the server identity again.");
      }
      pending.delete(peerId);
      ({ connection, serverId } = saved);
    } else {
      pending.delete(peerId);
      let response;
      try {
        response = await client.callMcp(peerId, service, "mesh_request_host_pairing", {});
      } catch (cause) {
        const denied = cause instanceof MeshError && (cause.status === 403 || cause.status === 401);
        return { status: "unavailable" as const, reason: denied ? "policy" as const : "connection" as const };
      }
      const result = offer.safeParse(response);
      if (!result.success) return { status: "unavailable" as const, reason: "offer" as const };
      ({ connection, serverId } = result.data);
    }
    const mismatch = () => {
      if (!previous || confirm) throw new Error("Native host identity mismatch. Refresh the pairing offer.");
      const id = randomUUID();
      pending.set(peerId, { service, registrationId: previous.registrationId, previousId: previous.serverId,
        serverId, connection, confirmationId: id });
      setTimeout(() => {
        if (pending.get(peerId)?.confirmationId === id) pending.delete(peerId);
      }, 60_000).unref();
      return { status: "server_id_mismatch" as const, serverId, confirmationId: id };
    };
    if (previous && !confirm && (previous.error?.code === "server_id_mismatch" ||
        (previous.serverId && previous.serverId !== serverId))) return mismatch();
    let host;
    try {
      host = previous
        ? await paseo.hosts.update(previous.registrationId, { connection, ...(confirm ? { replaceIdentity: true } : {}) })
        : await paseo.hosts.add({ connection, label: peerId, metadata: { "agentmesh.peerId": peerId }, sourceKey });
    } catch (error) {
      if ((error as { code?: string })?.code === "server_id_mismatch") return mismatch();
      throw new Error("Native host registration failed. Check Paseo host access.");
    }
    if ((confirm || host.serverId !== null) && host.serverId !== serverId) {
      // The SDK accepts a connection but has no expected-server-ID parameter.
      try {
        const disabled = await paseo.hosts.update(host.registrationId, { enabled: false });
        if (disabled.enabled !== false) throw new Error();
      } catch {
        throw new Error("Unexpected native host identity. Disable this registration in Paseo immediately.");
      }
      throw new Error("Unexpected native host identity. Registration disabled.");
    }
    if (host.error?.code === "server_id_mismatch") return mismatch();
    if (host.error) throw new Error("Native host registration failed. Check Paseo host access.");
    return { status: "paired" as const, serverId };
  });
}
