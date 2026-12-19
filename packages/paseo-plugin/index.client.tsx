import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { MeshSettingsScreen } from "./client/settings";
import { TaskPanel, TaskPill } from "./client/tasks";
import { MeshScreen } from "./client/mesh-screen";
import { isUuid } from "./client/uuid";

function MeshItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Network"
      active={currentScreen?.screenId === "mesh"}
      onPress={() => openScreen({ screenId: "mesh" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({ id: "mesh-settings", title: "Agent Mesh", icon: "Network", Component: MeshSettingsScreen });
  const removeScreen = client.addScreen({ id: "mesh", title: "Agent Mesh", Component: MeshScreen });
  const removeItem = client.addSidebarHeaderItem({ id: "mesh", title: "Agent Mesh", Component: MeshItem });
  const panel = client.addWorkspacePanel({ id: "mesh-tasks", title: "Mesh tasks", locations: ["explorer"], icon: "Network", Component: TaskPanel });
  const pill = client.addComposerPillItem({ id: "mesh-status", title: "Mesh status", Component: TaskPill });
  const taps = client.onNotificationOpen(({ event, navigation, openScreen }) => {
    const { goalId, escalationId, agentId, runId, taskId, meshTaskId, view, peerId, introRequestId } = event.data ?? {};
    if (isUuid(goalId)) {
      const validEscalationId = isUuid(escalationId) ? escalationId : undefined;
      openScreen({
        screenId: "mesh",
        params: {
          view: "cockpit",
          goalId,
          ...(validEscalationId ? { escalationId: validEscalationId } : {}),
        },
      });
      return;
    }
    if (typeof runId === "string" && typeof taskId === "string" && typeof meshTaskId === "string" &&
        [runId, taskId, meshTaskId].every(id => /^[\w-][\w.-]{0,127}$/.test(id))) {
      openScreen({ screenId: "mesh", params: { runId, taskId, meshTaskId } });
      return;
    }
    if (view === "machines" && typeof peerId === "string" && /^[\w-]{1,128}$/.test(peerId)) {
      const params: Record<string, string> = { view, peerId };
      if (typeof introRequestId === "string" && /^[\w-]{1,128}$/.test(introRequestId)) params.introRequestId = introRequestId;
      openScreen({ screenId: "mesh", params });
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
  };
}
