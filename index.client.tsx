import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { MeshScreen } from "./client/mesh-screen";
import { AgentMeshSettingsScreen } from "./client/transport-settings";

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
  const removeScreen = client.addScreen({ id: "mesh", title: "Agent Mesh", Component: MeshScreen });
  const removeItem = client.addSidebarHeaderItem({ id: "mesh", title: "Agent Mesh", Component: MeshItem });
  const removeSettings = client.addSettingsScreen({
    id: "transport",
    title: "Agent Mesh",
    icon: "Network",
    Component: AgentMeshSettingsScreen,
  });
  return () => {
    removeSettings();
    removeItem();
    removeScreen();
  };
}
