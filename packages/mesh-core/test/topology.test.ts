import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeMeshTopology, classifyRouteKind, mergePaseoNodes } from "../src/index.js";
import type { PaseoDirectoryLink, PaseoDirectoryObservation, PaseoNodeEntry } from "../src/index.js";

function link(
  targetServerId: string,
  status: PaseoDirectoryLink["status"] = "online",
  routeKind: PaseoDirectoryLink["routeKind"] = "tailscale",
  enabled = true,
  errorCode?: "server_id_mismatch",
): PaseoDirectoryLink {
  return {
    targetServerId,
    label: targetServerId,
    status,
    enabled,
    routeKind,
    ...(errorCode ? { errorCode } : {}),
  };
}

function obs(
  sourceServerId: string,
  links: PaseoDirectoryLink[],
  observedVia: PaseoDirectoryObservation["observedVia"] = "daemon",
): PaseoDirectoryObservation {
  return { sourceServerId, observedVia, links };
}

test("classifyRouteKind never leaks addresses and separates relay, tailscale, and direct", () => {
  assert.equal(classifyRouteKind("relay://relay.paseo.sh:443/srv_secret"), "relay");
  assert.equal(classifyRouteKind("wss://relay.paseo.sh:443/path"), "relay");
  assert.equal(classifyRouteKind("ws://100.92.3.90:6767"), "tailscale");
  assert.equal(classifyRouteKind("100.65.160.59:6767"), "tailscale");
  assert.equal(classifyRouteKind("wss://box.tailnet.ts.net:6767"), "tailscale");
  assert.equal(classifyRouteKind("ws://100.63.1.1:6767"), "direct");
  assert.equal(classifyRouteKind("ws://192.168.1.5:6767"), "direct");
  assert.equal(classifyRouteKind("ssh://user@build.local"), "direct");
  assert.equal(classifyRouteKind("/tmp/paseo.sock"), "direct");
  assert.equal(classifyRouteKind(""), "unknown");
  assert.equal(classifyRouteKind(null), "unknown");
});

test("single node and two-node links are reported honestly without false full-mesh claims", () => {
  const single = analyzeMeshTopology({ selfServerId: "mbp", observations: [obs("mbp", [])] });
  assert.equal(single.topology.verdict, "single-node");
  assert.equal(single.topology.fullMesh, false);
  assert.equal(single.topology.survivesAnySingleLoss, false);

  const pair = analyzeMeshTopology({
    selfServerId: "mbp",
    observations: [obs("mbp", [link("mac-a", "online", "relay")]), obs("mac-a", [link("mbp", "online", "relay")])],
  });
  assert.equal(pair.topology.verdict, "two-node-link");
  assert.equal(pair.topology.fullMesh, true);
  assert.equal(pair.topology.survivesAnySingleLoss, false);
  assert.equal(pair.topology.relayEdgeCount, 2);
  assert.deepEqual(pair.topology.singlePointsOfFailure, []);
});

test("star topology centered on MacBook flags MacBook as a single point of failure", () => {
  const result = analyzeMeshTopology({
    selfServerId: "mbp",
    observations: [
      obs("mbp", [link("mac-a"), link("linux"), link("win")]),
      obs("mac-a", [link("mbp")]),
      obs("linux", [link("mbp")]),
      obs("win", [link("mbp")]),
    ],
  });
  assert.equal(result.topology.verdict, "partial-spof");
  assert.equal(result.topology.fullMesh, false);
  assert.equal(result.topology.survivesAnySingleLoss, false);
  assert.deepEqual(result.topology.singlePointsOfFailure, ["mbp"]);
  assert.equal(result.topology.missingLinks.length, 6);
});

test("full 4-node mesh survives any single loss with zero missing links or SPOFs", () => {
  const ids = ["mbp", "mac-a", "linux", "win"];
  const result = analyzeMeshTopology({
    selfServerId: "mbp",
    observations: ids.map(id => obs(id, ids.filter(other => other !== id).map(other => link(other)))),
  });
  assert.equal(result.topology.verdict, "full-mesh");
  assert.equal(result.topology.fullMesh, true);
  assert.equal(result.topology.survivesAnySingleLoss, true);
  assert.deepEqual(result.topology.singlePointsOfFailure, []);
  assert.deepEqual(result.topology.missingLinks, []);
  assert.deepEqual(result.topology.asymmetricLinks, []);
  assert.equal(result.edges.length, 12);
});

test("4-node ring is redundant without claiming full mesh", () => {
  const result = analyzeMeshTopology({
    selfServerId: "a",
    observations: [
      obs("a", [link("b"), link("d")]),
      obs("b", [link("a"), link("c")]),
      obs("c", [link("b"), link("d")]),
      obs("d", [link("c"), link("a")]),
    ],
  });
  assert.equal(result.topology.verdict, "redundant");
  assert.equal(result.topology.fullMesh, false);
  assert.equal(result.topology.survivesAnySingleLoss, true);
  assert.deepEqual(result.topology.singlePointsOfFailure, []);
  assert.equal(result.topology.missingLinks.length, 4);
});

test("unverified peers, app-only hosts, and asymmetric links fail closed", () => {
  const result = analyzeMeshTopology({
    selfServerId: "mbp",
    observations: [obs("mbp", [link("mac-a", "online", "relay")])],
    appOnlyNodes: ["win", "linux"],
  });
  assert.equal(result.topology.verdict, "incomplete");
  assert.equal(result.topology.fullMesh, false);
  assert.deepEqual(result.topology.unverifiedSources, ["linux", "mac-a", "win"]);
  assert.deepEqual(result.topology.appOnlyNodes, ["linux", "win"]);
  assert.deepEqual(result.topology.asymmetricLinks, [{ from: "mbp", to: "mac-a" }]);
  const macToMbp = result.edges.find(e => e.from === "mac-a" && e.to === "mbp");
  assert.equal(macToMbp?.status, "unknown");
});

test("daemon observations override app observations and restrictive duplicate selection applies", () => {
  const result = analyzeMeshTopology({
    selfServerId: "mbp",
    observations: [
      obs("mbp", [link("mac-a", "online"), link("mac-a", "offline")], "daemon"),
      obs("mac-a", [link("mbp", "online")], "app"),
      obs("mac-a", [link("mbp", "disabled", "unknown", false)], "daemon"),
    ],
  });
  assert.equal(result.topology.fullMesh, false);
  assert.equal(result.edges.find(e => e.from === "mbp" && e.to === "mac-a")?.status, "offline");
  assert.equal(result.edges.find(e => e.from === "mac-a" && e.to === "mbp")?.status, "disabled");
  assert.equal(result.topology.inactiveLinks.length, 2);
});

test("mergePaseoNodes keeps self > daemon-linked > peer-observed > app-only priority", () => {
  const self: PaseoNodeEntry = { serverId: "mbp", name: "MacBook", status: "online", enabled: true, linkKind: "self" };
  const merged = mergePaseoNodes({
    self,
    daemonHosts: [{ serverId: "mac-a", name: "mac-a", status: "offline", enabled: true, linkKind: "daemon-linked" }],
    peerObservedHosts: [
      { serverId: "mac-a", name: "mac-a-peer", status: "online", enabled: true, linkKind: "peer-observed" },
      { serverId: "win", name: "Windows", status: "online", enabled: true, linkKind: "peer-observed" },
    ],
    appHosts: [
      { serverId: "mac-a", hostId: "h1", name: "mac-a-app", status: "online", enabled: true, linkKind: "app-only" },
      { serverId: "linux", hostId: "h2", name: "Linux", status: "online", enabled: true, linkKind: "app-only" },
    ],
  });
  assert.deepEqual(
    merged.map(n => [n.serverId, n.linkKind, n.status]),
    [
      ["mbp", "self", "online"],
      ["mac-a", "daemon-linked", "offline"],
      ["win", "peer-observed", "online"],
      ["linux", "app-only", "online"],
    ],
  );
  assert.equal(merged[1]?.hostId, "h1");
});

test("duplicate_host shadow registrations never hide an active owning link while non-duplicate errors remain restrictive", () => {
  const self: PaseoNodeEntry = { serverId: "mbp", name: "My MacBook Pro", status: "online", enabled: true, linkKind: "self" };
  const merged = mergePaseoNodes({
    self,
    daemonHosts: [
      { serverId: "mac-a", registrationId: "hst_ok", name: "mac-a", status: "online", enabled: true, linkKind: "daemon-linked", routeKind: "relay" },
      { serverId: "mac-a", registrationId: "hst_dup", name: "SWO", status: "error", enabled: true, linkKind: "daemon-linked", routeKind: "relay", errorCode: "duplicate_host" },
      { serverId: "truenas", registrationId: "hst_t_ok", name: "truenas", status: "online", enabled: true, linkKind: "daemon-linked", routeKind: "relay" },
      { serverId: "truenas", registrationId: "hst_t_err", name: "truenas", status: "error", enabled: true, linkKind: "daemon-linked", routeKind: "relay", errorCode: "server_id_mismatch" },
    ],
  });
  assert.equal(merged.find(n => n.serverId === "mac-a")?.status, "online");
  assert.equal(merged.find(n => n.serverId === "truenas")?.status, "error");

  const topo = analyzeMeshTopology({
    selfServerId: "mbp",
    observations: [
      obs("mbp", [
        { targetServerId: "mac-a", label: "mac-a", status: "online", enabled: true, routeKind: "relay" },
        { targetServerId: "mac-a", label: "SWO", status: "error", enabled: true, routeKind: "relay", errorCode: "duplicate_host" },
      ]),
      obs("mac-a", [link("mbp", "online", "relay")]),
    ],
  });
  assert.equal(topo.topology.verdict, "two-node-link");
  assert.equal(topo.edges.find(e => e.from === "mbp" && e.to === "mac-a")?.status, "online");
});
