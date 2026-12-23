import type {
  PaseoDirectoryLink,
  PaseoDirectoryObservation,
  PaseoEdgeStatus,
  PaseoMeshEdge,
  PaseoMeshTopology,
  PaseoNodeStatus,
} from "./paseo-nodes.js";

const edgeStatusPriority: Record<PaseoNodeStatus, number> = {
  online: 4,
  connecting: 3,
  offline: 2,
  error: 1,
  disabled: 0,
};

function selectWorstLink(links: readonly PaseoDirectoryLink[]): PaseoDirectoryLink {
  const active = links.filter(link => link.errorCode !== "duplicate_host");
  const pool = active.length > 0 ? active : links;
  let chosen = pool[0]!;
  for (let i = 1; i < pool.length; i++) {
    const candidate = pool[i]!;
    const aDisabled = !candidate.enabled;
    const bDisabled = !chosen.enabled;
    if (aDisabled !== bDisabled) {
      if (aDisabled) chosen = candidate;
      continue;
    }
    if (candidate.errorCode === "server_id_mismatch" && chosen.errorCode !== "server_id_mismatch") {
      chosen = candidate;
      continue;
    }
    if (edgeStatusPriority[candidate.status] < edgeStatusPriority[chosen.status]) {
      chosen = candidate;
    }
  }
  return chosen;
}

function linkToEdgeStatus(link: PaseoDirectoryLink): PaseoEdgeStatus {
  if (!link.enabled) return "disabled";
  if (link.errorCode === "server_id_mismatch" || link.errorCode === "authentication_failed") return "error";
  return link.status;
}

function reachablePairs(vertices: readonly string[], adjacency: Map<string, string[]>, excluded?: string): Set<string> {
  const reach = new Set<string>();
  for (const start of vertices) {
    if (start === excluded) continue;
    const visited = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const next of adjacency.get(current) ?? []) {
        if (next === excluded || visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
        reach.add(`${start}\0${next}`);
      }
    }
  }
  return reach;
}

function isStronglyConnected(vertices: readonly string[], adjacency: Map<string, string[]>, excluded?: string): boolean {
  const active = excluded ? vertices.filter(v => v !== excluded) : vertices;
  if (active.length <= 1) return true;
  const reach = reachablePairs(active, adjacency, excluded);
  return reach.size === active.length * (active.length - 1);
}

/**
 * Analyze the directed N x N Paseo Connected Hosts graph without inventing links.
 * Daemon observations always take precedence over App observations for the same source.
 */
export function analyzeMeshTopology(input: {
  selfServerId: string | null;
  observations: readonly PaseoDirectoryObservation[];
  knownNodes?: readonly string[];
  appOnlyNodes?: readonly string[];
}): { edges: PaseoMeshEdge[]; topology: PaseoMeshTopology } {
  const bySource = new Map<string, PaseoDirectoryObservation>();
  for (const obs of input.observations) {
    const prior = bySource.get(obs.sourceServerId);
    if (!prior || (prior.observedVia === "app" && obs.observedVia === "daemon")) {
      bySource.set(obs.sourceServerId, obs);
    }
  }

  const vertexSet = new Set<string>();
  if (input.selfServerId) vertexSet.add(input.selfServerId);
  for (const id of input.knownNodes ?? []) if (id) vertexSet.add(id);
  for (const id of input.appOnlyNodes ?? []) if (id) vertexSet.add(id);
  for (const obs of bySource.values()) {
    vertexSet.add(obs.sourceServerId);
    for (const link of obs.links) {
      if (link.targetServerId) vertexSet.add(link.targetServerId);
    }
  }

  const vertices = [...vertexSet].sort();
  const appOnlySet = new Set((input.appOnlyNodes ?? []).filter(id => id && id !== input.selfServerId));
  const appOnlyNodes = [...appOnlySet].sort();
  const unverifiedSources = vertices.filter(id => !bySource.has(id));

  const edges: PaseoMeshEdge[] = [];
  const edgeMap = new Map<string, PaseoMeshEdge>();
  const adjacency = new Map<string, string[]>();
  const missingLinks: Array<{ from: string; to: string }> = [];
  const inactiveLinks: Array<{ from: string; to: string; status: PaseoNodeStatus }> = [];
  let relayEdgeCount = 0;

  for (const from of vertices) {
    const obs = bySource.get(from);
    const out: string[] = [];
    adjacency.set(from, out);

    const grouped = new Map<string, PaseoDirectoryLink[]>();
    if (obs) {
      for (const link of obs.links) {
        if (!link.targetServerId || link.targetServerId === from) continue;
        const list = grouped.get(link.targetServerId);
        if (list) list.push(link);
        else grouped.set(link.targetServerId, [link]);
      }
    }

    for (const to of vertices) {
      if (from === to) continue;
      let edge: PaseoMeshEdge;
      if (!obs) {
        edge = { from, to, status: "unknown", routeKind: "unknown" };
      } else {
        const matches = grouped.get(to);
        if (!matches || matches.length === 0) {
          edge = { from, to, status: "missing", routeKind: "unknown", observedVia: obs.observedVia };
          missingLinks.push({ from, to });
        } else {
          const chosen = selectWorstLink(matches);
          const status = linkToEdgeStatus(chosen);
          edge = { from, to, status, routeKind: chosen.routeKind, observedVia: obs.observedVia };
          if (status === "online") {
            out.push(to);
            if (chosen.routeKind === "relay") relayEdgeCount++;
          } else if (status !== "missing" && status !== "unknown") {
            inactiveLinks.push({ from, to, status });
          }
        }
      }
      if (edges.length < 2048) edges.push(edge);
      edgeMap.set(`${from}\0${to}`, edge);
    }
  }

  const asymmetricLinks: Array<{ from: string; to: string }> = [];
  for (const edge of edges) {
    if (edge.status !== "online") continue;
    const reverse = edgeMap.get(`${edge.to}\0${edge.from}`);
    if (!reverse || reverse.status !== "online") {
      asymmetricLinks.push({ from: edge.from, to: edge.to });
    }
  }

  // Cut vertices: removing x breaks an existing online directed path between two other nodes.
  const singlePointsOfFailure: string[] = [];
  if (vertices.length >= 3) {
    const baseline = reachablePairs(vertices, adjacency);
    for (const candidate of vertices) {
      const remaining = reachablePairs(vertices, adjacency, candidate);
      let breaksPath = false;
      for (const pair of baseline) {
        const sep = pair.indexOf("\0");
        const a = pair.slice(0, sep);
        const b = pair.slice(sep + 1);
        if (a === candidate || b === candidate) continue;
        if (!remaining.has(pair)) {
          breaksPath = true;
          break;
        }
      }
      if (breaksPath) singlePointsOfFailure.push(candidate);
    }
  }

  const noUnverified = unverifiedSources.length === 0 && appOnlyNodes.length === 0;
  const fullMesh = vertices.length >= 2 && noUnverified && missingLinks.length === 0 && inactiveLinks.length === 0;
  const survivesAnySingleLoss =
    vertices.length >= 3 &&
    noUnverified &&
    vertices.every(candidate => isStronglyConnected(vertices, adjacency, candidate));
  const hasAnyOnline = [...adjacency.values()].some(list => list.length > 0);

  let verdict: PaseoMeshTopology["verdict"];
  if (fullMesh && vertices.length >= 3) verdict = "full-mesh";
  else if (fullMesh && vertices.length === 2) verdict = "two-node-link";
  else if (survivesAnySingleLoss) verdict = "redundant";
  else if (singlePointsOfFailure.length > 0) verdict = "partial-spof";
  else if (vertices.length <= 1 && appOnlyNodes.length === 0) verdict = "single-node";
  else if (vertices.length >= 2 && !hasAnyOnline && unverifiedSources.length < vertices.length) verdict = "disconnected";
  else verdict = "incomplete";

  return {
    edges,
    topology: {
      verdict,
      vertices: vertices.slice(0, 256),
      fullMesh,
      survivesAnySingleLoss,
      singlePointsOfFailure: singlePointsOfFailure.slice(0, 256),
      missingLinks: missingLinks.slice(0, 2048),
      asymmetricLinks: asymmetricLinks.slice(0, 2048),
      inactiveLinks: inactiveLinks.slice(0, 2048),
      unverifiedSources: unverifiedSources.slice(0, 256),
      appOnlyNodes: appOnlyNodes.slice(0, 256),
      relayEdgeCount,
    },
  };
}
