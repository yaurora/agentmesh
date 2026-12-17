import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import { entry } from "./host.mjs";

const trial = "../../test/paseo/hf01/";
const key = Symbol.for("agentmesh.hf01.trial");

test("HF-01 harness: only A mounts; both daemon RPCs answer, stale or isolated routes cannot pass", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const hosts = ["A", "B"].map(serverId => ({ serverId, status: "online" }));
  const api = serverId => ({ hosts: { list: async () => ({ self: { serverId } }) } });
  const calls = [];
  const borrowed = [];
  let route = api("B");
  const noop = () => () => {};
  function install(id) {
    const handlers = new Map();
    const server = entry(trial + "index.server.ts", {});
    server({ handle(contract, fn) { handlers.set(contract.name, fn); } });
    const client = entry(trial + "index.client.tsx", {
      "react-native": { View: "View", Text: "Text" },
      "@getpaseo/plugin/client/ui": { SidebarRow: "SidebarRow" },
      "@getpaseo/plugin/client": {
        useHosts: () => hosts,
        getPaseoClient: target => {
          borrowed.push(target);
          return target === "B" ? route : api(target);
        },
      },
    });
    let screen;
    const dispose = client({
      paseo: api(id),
      addSidebarHeaderItem: noop,
      addScreen({ Component }) { screen = Component; return noop(); },
      async rpc(contract, input) {
        const output = await handlers.get(contract.name)(contract.input.parse(input), { paseo: api(id) });
        calls.push({ id, name: contract.name, input, output });
        return contract.output.parse(output);
      },
    });
    return { screen, dispose };
  }
  const a = install("A");
  let b, view;
  t.after(async () => {
    await act(async () => view?.unmount());
    b?.dispose();
    a.dispose();
    delete globalThis[key];
  });
  const render = () => h(a.screen, { theme: { colors: { foreground: "#000" } } });
  await act(async () => { view = create(render()); });
  const text = () => view.root.findAllByType("Text").map(n => n.children.join("")).join(" ");
  assert.match(text(), /Unavailable/);
  const firstRuntime = globalThis[key];
  delete globalThis[key];
  const isolated = install("B");
  assert.match(text(), /Unavailable/);
  assert.equal(calls.length, 0);
  isolated.dispose();
  globalThis[key] = firstRuntime;
  await act(async () => { b = install("B"); });
  assert.match(text(), /Two distinct installations answered/);
  for (const id of ["A", "B"]) {
    const own = calls.find(c => c.id === id && c.name === "trial.challenge");
    const answer = calls.find(c => c.id !== id && c.name === "trial.answer");
    assert.equal(answer.input.sender, id);
    assert.equal(answer.output.nonce, own.output.nonce);
    assert.equal(answer.output.serverId, answer.id);
  }
  const prior = [...globalThis[key].endpoints][1];
  await act(async () => b.dispose());
  assert.match(text(), /Unavailable/);
  await assert.rejects(prior.issue(), /disposed/);
  assert.equal(calls.length, 4);
  await act(async () => { b = install("B"); });
  assert.match(text(), /Two distinct installations answered/);
  assert.equal(new Set(calls.filter(c => c.name === "trial.challenge").map(c => c.output.nonce)).size, 4);

  async function connection(status) {
    hosts[1].status = status;
    await act(async () => view.update(render()));
  }
  await connection("offline");
  assert.match(text(), /Requires two/);
  route = api("A");
  await connection("online");
  assert.match(text(), /Failed/);
  await connection("offline");
  let reads = 0;
  route = { hosts: { async list() {
    if (++reads > 1) throw new Error("Connection replaced");
    return { self: { serverId: "B" } };
  } } };
  await connection("online");
  assert.match(text(), /Failed/);
  await connection("offline");
  route = api("B");
  await connection("online");
  assert.match(text(), /Two distinct installations answered/);

  // A third online host without the trial plugin is neither required nor contacted.
  borrowed.length = 0;
  hosts.push({ serverId: "C", status: "online" });
  await act(async () => view.update(render()));
  assert.match(text(), /Two distinct installations answered/);
  await connection("offline");
  assert.match(text(), /Failed/);
  assert.deepEqual([...new Set(borrowed)].sort(), ["A", "B"]);
});
