import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { z } from "zod";
import {
  analyzeNodeNetwork, nodeMeshInfoSchema, nodeNetworkInfoSchema,
  type Diagnostic, type NodeMeshInfo, type NodeNetworkHealth, type NodeNetworkInfo,
} from "../config/node.js";
import type { CredentialMode } from "./credentials.js";
import { callMcp } from "../mcp/client.js";
import { exchange, type A2ARequest } from "../a2a/client.js";
import { invalidResponse, MeshError } from "./errors.js";
import { connect, request, type MeshConnection } from "./transport.js";

const types = ["mcp", "a2a", "acp", "inference", "egress"] as const;
const discoveryTimeoutMs = 60_000;
const evidenceBatchSize = 8;
export type ServiceType = typeof types[number];
type Labels = Record<string, string>;

export interface DiscoveryClientOptions {
  refreshIntervalMs?: number;
  recoveryBackoffMs?: number[];
  interfacePollIntervalMs?: number;
  interfaceChangeDebounceMs?: number;
  callRecoveryCooldownMs?: number;
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
}

const interval = z.int().positive().max(2_147_483_647);
const delay = z.int().nonnegative().max(2_147_483_647);

function fingerprint(read: typeof networkInterfaces) {
  try {
    const entries: string[] = [];
    for (const [name, interfaces] of Object.entries(read())) {
      for (const { internal, family, address } of interfaces ?? []) {
        if (!internal && (family === "IPv4" || family === "IPv6")) entries.push(JSON.stringify([name, family, address]));
      }
    }
    return createHash("sha256").update(entries.sort().join("\n")).digest("hex");
  } catch {
    // An unavailable interface inventory is not a network change. Keep polling.
    return undefined;
  }
}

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
  readonly #options: Required<DiscoveryClientOptions>;
  #watch: { recover(): void; stop(): void; manualRefresh(ready: boolean): void } | undefined;

  constructor(config: MeshConnection, options: DiscoveryClientOptions = {}) {
    this.#config = { ...config };
    this.#options = {
      refreshIntervalMs: interval.parse(options.refreshIntervalMs ?? 60_000),
      recoveryBackoffMs: z.array(interval).min(1).max(32).parse(options.recoveryBackoffMs ?? [2_000, 5_000, 10_000, 30_000, 60_000]),
      interfacePollIntervalMs: interval.parse(options.interfacePollIntervalMs ?? 5_000),
      interfaceChangeDebounceMs: delay.parse(options.interfaceChangeDebounceMs ?? 500),
      callRecoveryCooldownMs: delay.parse(options.callRecoveryCooldownMs ?? 2_000),
      networkInterfaces: options.networkInterfaces ?? networkInterfaces,
    };
  }

  async #withRecovery<T>(call: () => Promise<T>): Promise<T> {
    const watch = this.#watch;
    try {
      return await call();
    } catch (error) {
      if (watch && watch === this.#watch && error instanceof MeshError &&
          (error.code === "UNREACHABLE" || error.code === "UNREADY" ||
            (error.code === "HTTP_ERROR" && (error.status ?? 0) >= 500))) watch.recover();
      throw error;
    }
  }

  async verifiedRoles(caller: string): Promise<string[]> {
    return this.#withRecovery(async () => {
      const options = await connect(this.#config);
      const signal = AbortSignal.timeout(5000);
      await request(options, "/readyz", signal);
      const id = peerId(caller);
      const evidence = record(await request(options, `/mesh/peer/${id}/evidence`, signal));
      if (evidence.peer_id !== id) invalidResponse();
      if (evidence.roles === undefined) return [];
      if (!Array.isArray(evidence.roles) || !evidence.roles.every(role => typeof role === "string")) invalidResponse();
      return evidence.roles;
    });
  }

  async callMcp(peer: string, service: string, name: string, args: Record<string, unknown>, onDispatch?: () => void,
                credentialMode?: CredentialMode) {
    return this.#withRecovery(async () => {
      const status = this.status();
      if (!status.ready) throw status.error ?? new MeshError("UNREADY", "Wait for mesh discovery.");
      const options = await connect(this.#config);
      await request(options, "/readyz", AbortSignal.timeout(5000));
      if (credentialMode === "stock-v04" && args.senderPeerId !== status.localPeerId) {
        throw new MeshError("FORBIDDEN", "Stock MCP requires a locally signed anchor request.", 403);
      }
      const mode = credentialMode === undefined && "meshTaskId" in args ? "peer-bound-tar" : credentialMode;
      return callMcp(options, peer, service, name, args, mode ? onDispatch : undefined, mode);
    });
  }

  async #inspect<T>(route: string, schema: z.ZodType<T>): Promise<T | null> {
    const signal = AbortSignal.timeout(5_000);
    try {
      const result = schema.safeParse(await request(await connect(this.#config), route, signal));
      if (!result.success) invalidResponse();
      return result.data;
    } catch (error) {
      if (error instanceof MeshError && (error.status === 404 || error.status === 403 || error.status === 501)) return null;
      throw error;
    }
  }

  networkInfo(): Promise<NodeNetworkInfo | null> {
    return this.#inspect("/debug/network-info", nodeNetworkInfoSchema);
  }

  meshInfo(): Promise<NodeMeshInfo | null> {
    return this.#inspect("/debug/mesh-info", nodeMeshInfoSchema);
  }

  async networkHealth(hostInterfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>): Promise<NodeNetworkHealth & { diagnostics: Diagnostic[] }> {
    function optional(error: unknown) {
      if (error instanceof MeshError && error.code === "INVALID_RESPONSE") return null;
      throw error;
    }
    try {
      const [network, mesh] = await Promise.all([this.networkInfo().catch(optional), this.meshInfo().catch(optional)]);
      const { health, diagnostics } = analyzeNodeNetwork(network, mesh, hostInterfaces ?? this.#options.networkInterfaces());
      return { ...health, diagnostics };
    } catch (error) {
      if (!(error instanceof MeshError) || (error.code !== "UNREACHABLE" && error.code !== "UNREADY")) throw error;
      return {
        status: "detached", staleAnnouncedCount: 0, staleDirectoryCount: 0, concreteListenCount: 0,
        attachedRouterCount: 0, hasRelayCircuit: false, summary: "Mesh node unreachable or detached from router.",
        diagnostics: [{ check: "Mesh router attachment", ok: false,
          detail: "Mesh node socket or local API is unreachable; check node daemon and --monitor-interval 15s." }],
      };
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

  refresh(): Promise<void> {
    if (this.#pending) return this.#pending;
    const controller = new AbortController();
    this.#controller = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(discoveryTimeoutMs)]);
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
        if (this.#controller === controller) this.#snapshot = { ready: false, peers: [], error };
        throw error;
      })
      .finally(() => {
        if (this.#controller !== controller) return;
        this.#controller = undefined;
        this.#pending = undefined;
        this.#watch?.manualRefresh(this.#snapshot.ready);
      });
    return this.#pending;
  }

  /** Background failures remain visible on the unready snapshot. */
  start(onRefresh?: () => void): void {
    if (this.#watch) return;
    const { refreshIntervalMs, recoveryBackoffMs, interfacePollIntervalMs, interfaceChangeDebounceMs,
      callRecoveryCooldownMs, networkInterfaces: read } = this.#options;
    let lastFingerprint = fingerprint(read);
    let lastRecovery = -Infinity;
    let failures = 0;
    let running = false;
    let timer: NodeJS.Timeout | undefined;
    let debounce: NodeJS.Timeout | undefined;

    const schedule = (ready: boolean) => {
      clearTimeout(timer);
      if (ready) failures = 0;
      const ms = ready ? refreshIntervalMs : recoveryBackoffMs[Math.min(failures++, recoveryBackoffMs.length - 1)]!;
      timer = setTimeout(poll, ms).unref();
    };
    const poll = async () => {
      if (running || this.#watch !== watch) return;
      running = true;
      clearTimeout(timer);
      let ready = false;
      try { await this.refresh(); ready = true; }
      catch { /* refresh publishes the error in the snapshot. */ }
      running = false;
      if (this.#watch !== watch) return;
      schedule(ready);
      try { await onRefresh?.(); } catch { /* A listener must not stop discovery. */ }
    };
    const interfaces = setInterval(() => {
      const next = fingerprint(read);
      if (!next || this.#watch !== watch) return;
      const changed = lastFingerprint !== undefined && next !== lastFingerprint;
      lastFingerprint = next;
      if (!changed) return;
      clearTimeout(timer);
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        failures = 0;
        void poll();
      }, interfaceChangeDebounceMs).unref();
    }, interfacePollIntervalMs).unref();
    const watch = this.#watch = {
      recover: () => {
        const now = Date.now();
        if (now - lastRecovery < callRecoveryCooldownMs) return;
        lastRecovery = now;
        void poll();
      },
      manualRefresh: (ready: boolean) => { if (!running) schedule(ready); },
      stop: () => {
        clearTimeout(timer);
        clearInterval(interfaces);
        clearTimeout(debounce);
      },
    };
    void poll();
  }

  stop(): void {
    this.#watch?.stop();
    this.#watch = undefined;
    this.#controller?.abort();
    this.#pending = undefined;
  }
}
