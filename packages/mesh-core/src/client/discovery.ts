import { isIP } from "node:net";
import { TaskAccess } from "./credentials.js";
import { callMcp } from "../mcp/client.js";
import { exchange, type A2ARequest } from "../a2a/client.js";
import { invalidResponse, MeshError } from "./errors.js";
import { connect, request, type MeshConnection } from "./transport.js";

const types = ["mcp", "a2a", "acp", "inference", "egress"] as const;
const refreshIntervalMs = 60_000;
const evidenceBatchSize = 8;
export type ServiceType = typeof types[number];
type Labels = Record<string, string>;

export interface MeshPeer {
  peerId: string;
  labels: Labels;
  services: { type: ServiceType; name: string }[];
}

export interface DiscoveryFilter {
  labels?: Labels;
  type?: ServiceType;
}

export type DiscoverySnapshot =
  | { ready: false; error: MeshError | null; peers: [] }
  | { ready: true; localPeerId: string; peers: MeshPeer[] };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidResponse();
  return value as Record<string, unknown>;
}

function peerId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) invalidResponse();
  return value;
}

// Match the node's ValidateEgressName. A destination is a bare hostname,
// never a URL, an IP address or a wildcard from a policy grant.
function validDestination(name: string) {
  return !isIP(name) && name.split(".").every(label => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label));
}

async function discover(config: MeshConnection, signal: AbortSignal): Promise<DiscoverySnapshot> {
  const options = await connect(config);
  const read = (path: string) => request(options, path, signal);
  await read("/healthz");
  await read("/readyz");

  const localPeerId = peerId(record(await read("/mesh/identity")).peer_id);
  const peers = new Map<string, MeshPeer>();
  const limit = 100;
  for (const type of types) {
    const seen = new Set<string>();
    for (let offset = 0; ; offset += limit) {
      const page = await read(`/mesh/service/discover?type=${type}&limit=${limit}&offset=${offset}`);
      if (!Array.isArray(page) || page.length > limit) invalidResponse();
      const before = seen.size;
      for (const item of page) {
        const row = record(item);
        const id = peerId(row.peer_id);
        if (typeof row.srv_name !== "string" || !row.srv_name.trim()) invalidResponse();
        if (type === "egress" && !validDestination(row.srv_name)) invalidResponse();
        const service = `${id}:${row.srv_name}`;
        if (seen.has(service)) continue;
        seen.add(service);
        const peer: MeshPeer = peers.get(id) ?? { peerId: id, labels: {}, services: [] };
        peer.services.push({ name: row.srv_name, type });
        peers.set(id, peer);
      }
      if (page.length < limit) break;
      if (seen.size === before) invalidResponse();
    }
  }

  async function verifyPeer(peer: MeshPeer) {
    const evidence = record(await read(`/mesh/peer/${peer.peerId}/evidence`));
    if (evidence.peer_id !== peer.peerId) invalidResponse();
    // ProtoJSON omits empty maps. Only retain labels, never credential material.
    const labels = evidence.labels === undefined ? {} : record(evidence.labels);
    if (Object.values(labels).some(value => typeof value !== "string")) invalidResponse();
    peer.labels = labels as Labels;
  }
  const providers = [...peers.values()];
  for (let i = 0; i < providers.length; i += evidenceBatchSize) {
    await Promise.all(providers.slice(i, i + evidenceBatchSize).map(verifyPeer));
  }
  return { ready: true, localPeerId, peers: providers };
}

export class AgentMeshClient {
  readonly #config: MeshConnection;
  #snapshot: DiscoverySnapshot = { ready: false, peers: [], error: null };
  #pending: Promise<void> | undefined;
  #controller: AbortController | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(config: MeshConnection) {
    this.#config = { ...config };
  }

  async verifiedRoles(caller: string): Promise<string[]> {
    const options = await connect(this.#config);
    const signal = AbortSignal.timeout(5000);
    await request(options, "/readyz", signal);
    const id = peerId(caller);
    const evidence = record(await request(options, `/mesh/peer/${id}/evidence`, signal));
    if (evidence.peer_id !== id) invalidResponse();
    if (evidence.roles === undefined) return [];
    if (!Array.isArray(evidence.roles) || !evidence.roles.every(role => typeof role === "string")) invalidResponse();
    return evidence.roles;
  }

  async callMcp(peer: string, service: string, name: string, args: Record<string, unknown>, onDispatch?: () => void) {
    const status = this.status();
    if (!status.ready) throw status.error ?? new MeshError("UNREADY", "Wait for mesh discovery.");
    const options = await connect(this.#config);
    await request(options, "/readyz", AbortSignal.timeout(5000));
    if (!("meshTaskId" in args)) return callMcp(options, peer, service, name, args);
    const access = new TaskAccess(peer, "mcp", service, name);
    try {
      const scoped = await access.authorize(options, `/mesh/${peer}/mcp/${service}`);
      return await callMcp(scoped, peer, service, name, args, onDispatch);
    } finally {
      await access.revoke();
    }
  }

  /** Launch hooks only need readiness and identity, regardless of catalog size. */
  status() {
    const current = this.#snapshot;
    return current.ready
      ? { ready: true as const, localPeerId: current.localPeerId }
      : { ready: false as const, error: current.error };
  }

  /** Synchronous, network-free read. Only a complete refresh can publish peers. */
  snapshot(filter: DiscoveryFilter = {}): DiscoverySnapshot {
    const current = this.#snapshot;
    if (!current.ready) return { ...current, peers: [] };
    const labels = Object.entries(filter.labels ?? {});
    const peers = current.peers.flatMap(peer => {
      if (!labels.every(([key, value]) => peer.labels[key] === value)) return [];
      const services = peer.services.filter(service => !filter.type || service.type === filter.type);
      return services.length ? [{ ...peer, services }] : [];
    });
    return { ...current, peers: structuredClone(peers) };
  }

  delegateA2A(args: A2ARequest, signal: AbortSignal) {
    return exchange(this.#config, args, signal, () => this.#snapshot.ready);
  }

  async gatewayZone() {
    return (await this.gatewayStatus()).zone;
  }

  async gatewayStatus() {
    const response = record(await request(await connect(this.#config), "/gateway/session-status", AbortSignal.timeout(3000)));
    if (typeof response.mode !== "string") invalidResponse();
    const zone = response.mode.replace(/^GATEWAY_MODE_/, "").toLowerCase();
    if (zone !== "public" && zone !== "mesh" && zone !== "both" && zone !== "offline") invalidResponse();
    const { org_locked, providers, mesh_model_count } = response;
    if (org_locked !== undefined && typeof org_locked !== "boolean") invalidResponse();
    if (providers !== undefined) {
      if (!Array.isArray(providers)) invalidResponse();
      for (const provider of providers) record(provider);
    }
    if (mesh_model_count !== undefined && (typeof mesh_model_count !== "number" ||
        !Number.isInteger(mesh_model_count) || mesh_model_count < 0 || mesh_model_count > 2_147_483_647)) invalidResponse();

    // Allowlist host-level diagnostics. Never forward session, policy or routing data.
    return {
      zone,
      ...(org_locked !== undefined && { orgLocked: org_locked }),
      ...(providers !== undefined && { providerCount: providers.length }),
      ...((zone === "mesh" || zone === "both") && mesh_model_count !== undefined && { meshModelCount: mesh_model_count }),
    } as const;
  }

  refresh(): Promise<void> {
    if (this.#pending) return this.#pending;
    const controller = new AbortController();
    this.#controller = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(refreshIntervalMs)]);
    this.#pending = discover(this.#config, signal)
      .then(snapshot => {
        signal.throwIfAborted();
        this.#snapshot = snapshot;
      })
      .catch(cause => {
        const error = signal.aborted
          ? new MeshError("UNREACHABLE", "Discovery stopped or exceeded its refresh interval. Check node connectivity.")
          : cause instanceof MeshError ? cause : new MeshError("INVALID_RESPONSE", "Check the node configuration.");
        controller.abort(); // Cancel sibling evidence reads while preserving the first error.
        this.#snapshot = { ready: false, peers: [], error };
        throw error;
      })
      .finally(() => {
        this.#controller = undefined;
        this.#pending = undefined;
      });
    return this.#pending;
  }

  /** Background failures remain visible on the unready snapshot. */
  start(onRefresh?: () => void): void {
    if (this.#timer) return;
    const poll = () => { void this.refresh().catch(() => {}).then(() => onRefresh?.()); };
    this.#timer = setInterval(poll, refreshIntervalMs).unref();
    poll();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#controller?.abort();
  }
}
