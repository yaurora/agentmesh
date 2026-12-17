import { getPaseoClient, useHosts, type PluginClientContext, type PluginScreenProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { answer, challenge } from "./shared/probe";

type Challenge = { serverId: string; nonce: string };
interface Endpoint {
  issue(): Promise<Challenge>;
  reply(sender: string, recipient: string, nonce: string): Promise<Challenge>;
}
type Registry = { endpoints: Set<Endpoint>; changed: Set<() => void> };
const key = Symbol.for("agentmesh.hf01.trial");
const timeoutMs = 5000;

// Deliberately test an undocumented property of the app, not a production transport.
function registry(): Registry | undefined {
  try {
    const app = globalThis as typeof globalThis & { [key]?: Registry };
    const shared = app[key] ??= { endpoints: new Set(), changed: new Set() };
    if (shared.endpoints instanceof Set && shared.changed instanceof Set) return shared;
  } catch { /* A sealed runtime does not support the proposed path. */ }
}

async function exchange(first: Endpoint, second: Endpoint, online: string[], current: () => boolean) {
  const [a, b] = await Promise.all([first.issue(), second.issue()]);
  if (a.serverId === b.serverId || a.nonce === b.nonce || !online.includes(a.serverId) || !online.includes(b.serverId)) {
    throw new Error("Identity mismatch");
  }
  // Retained APIs are released by Paseo on route replacement. Do not accept a reply
  // across a connection switch, even if the online summary never changed.
  // Borrow only the two installations' hosts; other online hosts must stay untouched.
  const routes = [a.serverId, b.serverId].map(id => ({ id, api: getPaseoClient(id) }));
  async function verifyRoutes() {
    await Promise.all(routes.map(async ({ id, api }) => {
      if (!current() || (await api.hosts.list()).self.serverId !== id) throw new Error("Stale route");
    }));
    if (!current()) throw new Error("Disposed");
  }
  await verifyRoutes();
  const [fromA, fromB] = await Promise.all([
    first.reply(b.serverId, a.serverId, b.nonce),
    second.reply(a.serverId, b.serverId, a.nonce),
  ]);
  await verifyRoutes();
  if (fromA.serverId !== a.serverId || fromB.serverId !== b.serverId ||
      fromA.nonce !== b.nonce || fromB.nonce !== a.nonce) throw new Error("Challenge mismatch");
}

export default function contribute(client: PluginClientContext) {
  const shared = registry();
  function active() {
    if (!shared?.endpoints.has(endpoint)) throw new Error("Installation disposed");
  }
  const endpoint: Endpoint = {
    async issue() {
      active();
      const value = await client.rpc(challenge, {});
      active();
      if ((await client.paseo.hosts.list()).self.serverId !== value.serverId) throw new Error("Wrong installation");
      active();
      return value;
    },
    async reply(sender, recipient, nonce) {
      active();
      const value = await client.rpc(answer, { sender, recipient, nonce });
      active();
      return value;
    },
  };
  shared?.endpoints.add(endpoint);
  shared?.changed.forEach(listener => listener());

  function Trial({ theme }: PluginScreenProps) {
    const online = JSON.stringify(useHosts().filter(h => h.status === "online").map(h => h.serverId).sort());
    const cycle = useRef(0);
    const [result, show] = useState("Waiting for two online installations.");
    useEffect(() => {
      if (!shared) { show("Unsupported: no shared runtime."); return; }
      const { endpoints, changed } = shared;
      const ids: string[] = JSON.parse(online);
      let cancel = () => {};
      function start() {
        cancel();
        const others = [...endpoints].filter(item => item !== endpoint);
        const other = others[0];
        if (new Set(ids).size < 2) { show("Requires two distinct online hosts."); return; }
        if (!other || others.length !== 1) { show("Unavailable: expected one other installation in this runtime."); return; }
        const number = ++cycle.current;
        const begin = Date.now();
        let pending = true;
        const current = () => pending && endpoints.has(endpoint) && endpoints.has(other);
        function finish(text: string) {
          if (!current()) return;
          cancel();
          const elapsed = Date.now() - begin;
          show("Cycle " + number + " · " + (elapsed >= timeoutMs ? "Timed out" : text) + " · " + elapsed + " ms / " + timeoutMs + " ms");
        }
        const timer = setTimeout(() => finish("Timed out"), timeoutMs);
        cancel = () => { pending = false; clearTimeout(timer); };
        show("Exchanging two fresh challenges…");
        void exchange(endpoint, other, ids, current).then(
          () => finish("Two distinct installations answered"),
          () => finish("Failed: check connection, identity or challenge"),
        );
      }
      changed.add(start);
      start();
      return () => { cancel(); changed.delete(start); };
    }, [online]);
    return <View style={{ padding: 16 }}>
      <Text style={{ color: theme.colors.foreground }}>HF-01 · Transport trial only</Text>
      <Text style={{ color: theme.colors.foreground }}>{result}</Text>
    </View>;
  }

  const screen = client.addScreen({ id: "mesh", title: "Mesh trial", Component: Trial });
  const item = client.addSidebarHeaderItem({ id: "trial", title: "Mesh trial", Component: ({ openScreen }) =>
    <SidebarRow icon="Network" onPress={() => openScreen({ screenId: "mesh" })} /> });
  return () => {
    shared?.endpoints.delete(endpoint);
    shared?.changed.forEach(listener => listener());
    item();
    screen();
  };
}
