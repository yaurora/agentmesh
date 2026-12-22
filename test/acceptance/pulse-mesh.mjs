import assert from "node:assert/strict";
import { clientHost, props, visible, expectText, press } from "../paseo/client-host.mjs";

const installed = "Context: the Agent Mesh client is installed";

export function pulseMeshBinding({ criterion, environment, steps, example }) {
  if (environment !== "paseo" || !criterion.startsWith("UI-")) return;
  const matches = (...expected) => expected.length === steps.length && expected.every((s, i) => steps[i] === s);
  if (criterion === "UI-01" && matches(installed,
    "Action: I press its sidebar row",
    "Outcome: its registered Mesh screen opens and the row reflects selection",
  )) return sidebar;
  if (criterion === "UI-02" && matches(installed,
    "Action: Paseo collects its workspace panel registrations",
    "Outcome: exactly one Mesh tasks panel is registered in Explorer and Delivery is absent",
  )) return explorer;
  const layout = example.layout;
  if (criterion === "UI-08" && matches(
    "Context: a wide screen with verified peer builder offering a2a coding",
    "Action: I select builder in Machines and choose Rename machine",
    "Outcome: the Friendly name editor offers Save name, Cancel and Use reported name",
  )) return rename;
  if (layout !== "wide" && layout !== "compact") return;
  if (criterion === "UI-01" && matches(
    `Context: a fresh ${layout} Paseo Native screen`,
    "Action: the primary navigation renders",
    "Outcome: its destinations in order are Overview, Machines and Settings",
    "Outcome: only Overview is selected",
  )) return t => navigation(t, layout, true);
  if (criterion === "UI-01" && matches(
    `Context: a fresh ${layout} Mesh screen with the optional execution network ready`,
    "Action: the primary navigation renders",
    "Outcome: its destinations in order are Overview, Machines, Tasks and Settings",
    "Outcome: only Overview is selected",
  )) return t => navigation(t, layout);
  if (criterion === "UI-07" && matches(
    `Context: a ${layout} screen with verified peer builder offering a2a coding`,
    "Action: I select builder in Machines and inspect its details",
    "Outcome: the inspector identifies builder and its a2a coding service",
  )) return t => inspect(t, layout);
}

async function sidebar(t) {
  const host = clientHost(t, assert.fail);
  const item = host.items.get("mesh");
  let currentScreen;
  const openScreen = route => { currentScreen = route; };
  const view = await host.render(item.Component, { currentScreen: null, openScreen });
  const row = () => view.root.findByType("SidebarRow").props;
  assert.equal(row().active, false);
  row().onPress();
  assert.equal(host.screens.get(currentScreen.screenId).title, "Agent Mesh");
  await host.render(item.Component, { currentScreen, openScreen });
  assert.equal(row().active, true);
  return "The sidebar opened the registered Mesh screen and reflected selection.";
}

function explorer(t) {
  const host = clientHost(t, assert.fail);
  const panels = [...host.panels];
  assert.equal(panels[0]?.title, "Mesh tasks");
  assert.equal(panels[0]?.id, "mesh-tasks");
  assert.equal(panels.length, 1);
  assert.deepEqual(panels[0].locations, ["explorer"]);
  return "One Mesh tasks panel registered in Explorer only.";
}

async function screen(t, layout, native = false) {
  const host = clientHost(t, async name => {
    if (native) {
      const self = { serverId: "laptop", name: "Laptop", status: "online", enabled: true, linkKind: "self" };
      const snapshot = { self, nodes: [self], observedAt: 1 };
      if (name === "mesh.paseo-nodes") return snapshot;
      assert.equal(name, "mesh.peers");
      return { ...snapshot, ready: true, runtime: "paseo", peers: [] };
    }
    assert.equal(name, "mesh.peers");
    return { ready: true, localPeerId: "local-id", peers: [
      { peerId: "builder", labels: { team: "dev" }, services: [{ type: "a2a", name: "coding" }] },
    ] };
  });
  return host.render(host.screens.get("mesh").Component, props(layout === "compact"));
}

async function navigation(t, layout, native = false) {
  const view = await screen(t, layout, native);
  if (native) await expectText(t, view, /Paseo hosts/);
  const controls = view.root.findAllByType("Pressable").map(n => n.props)
    .filter(p => typeof p.accessibilityState?.selected === "boolean");
  const tabs = native ? ["Overview", "Machines", "Settings"] : ["Overview", "Machines", "Tasks", "Settings"];
  assert.deepEqual(controls.map(p => p.accessibilityLabel), tabs);
  assert.deepEqual(controls.map(p => p.accessibilityState.selected), tabs.map(tab => tab === "Overview"));
  if (native) return "Paseo Native selected Overview and displayed the machine and settings tabs.";
  return "Overview selected with the optional execution network active.";
}

async function selectBuilder(t, layout) {
  const view = await screen(t, layout);
  await press(view, "Machines");
  await expectText(t, view, /builder/);
  await press(view, "Inspect machine · builder");
  return view;
}

async function inspect(t, layout) {
  const view = await selectBuilder(t, layout);
  if (!visible(view).includes("a2a://coding")) await press(view, "Details");
  await expectText(t, view, /a2a:\/\/coding/);
  assert.match(visible(view), /builder/);
  return "Selected builder and observed its a2a coding service.";
}

async function rename(t) {
  const view = await selectBuilder(t, "wide");
  await press(view, "Rename machine");
  assert.match(visible(view), /Friendly name/);
  for (const label of ["Save name", "Cancel", "Use reported name"]) {
    assert.ok(view.root.findAllByType("Pressable").some(node => node.props.accessibilityLabel === label));
  }
  return "Opened friendly name editing with save, cancel and restore controls.";
}
