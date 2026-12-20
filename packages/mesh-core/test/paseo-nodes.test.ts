import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mergePaseoNodes, paseoNodeCapabilitiesSchema, paseoNodeEntrySchema, sanitizePaseoHostName,
  type PaseoNodeCapabilities, type PaseoNodeEntry, type PaseoNodeStatus,
} from "../src/index.js";

function node(serverId: string | null, overrides: Partial<PaseoNodeEntry> = {}): PaseoNodeEntry {
  return { serverId, name: "Laptop", status: "offline", enabled: false, linkKind: "daemon-linked", ...overrides };
}

function snapshot(observedAt: number, ...ids: string[]): PaseoNodeCapabilities {
  return {
    observedAt, projectCount: 1,
    providers: ids.map(id => ({ id, ready: true, models: [], modes: [] })),
  };
}

test("matching server IDs combine daemon registration with app host, never matching display names", () => {
  const self = node("local");
  const daemon = node("paired", { registrationId: "registration", name: "Laptop", status: "connecting" });
  const app = node("paired", { name: "Alias", hostId: "app", status: "online", enabled: true, linkKind: "app-only" });
  const result = mergePaseoNodes({ self, daemonHosts: [daemon, node("second")], appHosts: [app, node("third")] });
  assert.deepEqual(result.map(row => row.serverId), ["local", "paired", "second", "third"]);
  assert.deepEqual(result[1], { ...daemon, enabled: true, status: "online", hostId: "app" });
  assert.equal(result[3]?.linkKind, "app-only");
  assert.equal(daemon.status, "connecting");
  assert.equal(self.enabled, false);
});

test("self stays first and online while receiving the app host ID and freshest useful capabilities", () => {
  const self = node("local", { status: "disabled", name: "Owner", capabilities: snapshot(10, "a") });
  const latest = snapshot(20, "b");
  const result = mergePaseoNodes({
    self, daemonHosts: [node("local", { registrationId: "extra", capabilities: snapshot(15, "c") })],
    appHosts: [node("local", { hostId: "app", name: "Alias", capabilities: latest })],
  });
  assert.deepEqual(result, [{ ...self, linkKind: "self", status: "online", enabled: true, hostId: "app", capabilities: latest }]);
});

test("only an empty daemon or self name yields to an app name", () => {
  const rows = mergePaseoNodes({
    self: node("local", { name: "" }), daemonHosts: [node("peer", { name: "", hostId: "old" })],
    appHosts: [node("local", { name: "This device" }), node("peer", { name: "Remote", hostId: "new" })],
  });
  assert.equal(rows[0]?.name, "This device");
  assert.equal(rows[1]?.name, "Remote");
  assert.equal(rows[1]?.hostId, "new");
});

test("null server IDs do not identify self or other hosts, but repeated registrations coalesce", () => {
  const self = node(null, { registrationId: "one" });
  const rows = mergePaseoNodes({
    self, daemonHosts: [node(null, { registrationId: "one" }), node(null, { registrationId: "two" }),
      node(null, { registrationId: "one", status: "online", capabilities: snapshot(7) }), node(null)],
    appHosts: [node(null, { hostId: "app" })],
  });
  assert.equal(rows.length, 5);
  assert.equal(rows[0]?.linkKind, "self");
  assert.equal(rows[0]?.capabilities, undefined);
  assert.deepEqual(rows[1], node(null, { registrationId: "one", status: "online", capabilities: snapshot(7) }));
  assert.equal(rows.at(-1)?.hostId, "app");
});

test("status precedence and capability freshness are independent of input order", () => {
  const statuses: PaseoNodeStatus[] = ["online", "connecting", "offline", "error", "disabled"];
  for (const left of statuses) for (const right of statuses) {
    const rows = mergePaseoNodes({
      self: node("self"), daemonHosts: [node("peer", { status: left })], appHosts: [node("peer", { status: right })],
    });
    assert.equal(rows[1]?.status, statuses[Math.min(statuses.indexOf(left), statuses.indexOf(right))]);
  }
  const error = { ...snapshot(99), error: "Unavailable" };
  const rich = snapshot(10, "a", "b");
  for (const [preferred, other] of [[rich, error], [rich, snapshot(10, "a")], [snapshot(11, "b"), rich],
    [error, snapshot(1)]] as const) {
    for (const [left, right] of [[preferred, other], [other, preferred]] as const) {
      const rows = mergePaseoNodes({ self: node("self"), daemonHosts: [node("x", { capabilities: left })],
        appHosts: [node("x", { capabilities: right })] });
      assert.deepEqual(rows[1]?.capabilities, preferred);
    }
  }
});

test("sorting after self uses status, source, name and then server or registration ID", () => {
  const daemonHosts = [node("z"), node("a"), node(null, { registrationId: "b" }), node("c", { name: "Alpha" }),
    node("d", { status: "disabled" }), node("e", { status: "error" })];
  const appHosts = [node("app", { name: "Alpha" }), node("busy", { status: "connecting" }), node("up", { status: "online" })];
  for (const hosts of [daemonHosts, [...daemonHosts].reverse()]) {
    const rows = mergePaseoNodes({ self: node("self"), daemonHosts: hosts, appHosts });
    assert.deepEqual(rows.map(row => row.serverId ?? row.registrationId), ["self", "up", "busy", "c", "a", "b", "z", "app", "e", "d"]);
  }
});

test("node and capability schemas reject extra credentials, endpoints and oversized fields", () => {
  const capabilities = snapshot(1, "local");
  const entry = node("host-1.local", { capabilities });
  assert.deepEqual(paseoNodeEntrySchema.parse(entry), entry);
  for (const key of ["password", "url", "connection", "relayKey"]) {
    assert.equal(paseoNodeEntrySchema.safeParse({ ...entry, [key]: "sensitive" }).success, false);
    assert.equal(paseoNodeCapabilitiesSchema.safeParse({ ...capabilities, [key]: "sensitive" }).success, false);
  }
  for (const fields of [{ projectCount: 10_001 }, { providers: Array(65).fill(capabilities.providers[0]) },
    { os: "mac os" }, { observedAt: -1 }, { error: "x".repeat(241) }]) {
    assert.equal(paseoNodeCapabilitiesSchema.safeParse({ ...capabilities, ...fields }).success, false);
  }
  assert.equal(paseoNodeEntrySchema.safeParse(node("https://host")).success, false);
});

test("display names preserve Unicode and discard endpoints, credentials, controls and invalid characters", () => {
  assert.equal(sanitizePaseoHostName("  杨 · Cafe\u0301 (二)_3-Dev  ", "fallback"), "杨 · Cafe\u0301 (二)_3-Dev");
  for (const label of [null, undefined, "", "  ", "x".repeat(81), "ws://host", "https://host", "user@host",
    "bad\nlabel", "tab\tname", "\u0000", "name\u007f", "a.b", "host:123"]) {
    assert.equal(sanitizePaseoHostName(label, "fallback"), "fallback");
  }
});
