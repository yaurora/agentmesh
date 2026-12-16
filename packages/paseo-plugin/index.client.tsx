import { useComposer, type PluginClientContext, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow, Toggle } from "@getpaseo/plugin/client/ui";
import { MeshSettingsScreen } from "./client/settings";
import { TaskPanel, TaskPill } from "./client/tasks";
import { MeshScreen } from "./client/mesh-screen";

function MeshItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Network"
      active={currentScreen?.screenId === "mesh"}
      onPress={() => openScreen({ screenId: "mesh" })}
    />
  );
}

function WrapToggle() {
  const composer = useComposer();
  return <Toggle title="Mesh gateway" icon="Network" value={composer.agent.metadata["agentmesh.wrap"] === true}
    onValueChange={({ value }) => composer.setMetadata({ "agentmesh.wrap": value ? true : null })} />;
}

export default function contribute(client: PluginClientContext) {
  const removeToggle = client.addComposerItem({ id: "mesh-wrap-toggle", Component: WrapToggle });
  const removeSettings = client.addSettingsScreen({ id: "mesh-settings", title: "Agent Mesh", icon: "Network", Component: MeshSettingsScreen });
  const removeScreen = client.addScreen({ id: "mesh", title: "Agent Mesh", Component: MeshScreen });
  const removeItem = client.addSidebarHeaderItem({ id: "mesh", title: "Agent Mesh", Component: MeshItem });
  const panel = client.addWorkspacePanel({ id: "mesh-tasks", title: "Mesh tasks", icon: "Network", Component: TaskPanel });
  const pill = client.addComposerPillItem({ id: "mesh-status", title: "Mesh status", Component: TaskPill });
  const taps = client.onNotificationOpen(({ event, navigation, openScreen }) => {
    const { agentId, runId, taskId, meshTaskId } = event.data ?? {};
    if (typeof runId === "string" && typeof taskId === "string" && typeof meshTaskId === "string" &&
        [runId, taskId, meshTaskId].every(id => /^[\w-][\w.-]{0,127}$/.test(id))) {
      openScreen({ screenId: "mesh", params: { runId, taskId, meshTaskId } });
      return;
    }
    const { view, peerId } = event.data ?? {};
    if (view === "machines" && typeof peerId === "string" && /^[\w-]{1,128}$/.test(peerId)) {
      openScreen({ screenId: "mesh", params: { view, peerId } });
      return;
    }
    if (typeof agentId === "string" && agentId) navigation.openAgent({ agentId });
    else openScreen({ screenId: "mesh" });
  });
  return () => {
    taps();
    panel();
    pill();
    removeItem();
    removeScreen();
    removeSettings();
    removeToggle();
  };
}
