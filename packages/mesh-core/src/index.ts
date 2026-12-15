export { AgentMeshClient } from "./client/discovery.js";
export type { DiscoveryFilter, DiscoverySnapshot, MeshPeer, ServiceType } from "./client/discovery.js";
export type { MeshConnection } from "./client/transport.js";
export { MeshError, type MeshErrorCode } from "./client/errors.js";
export type { HostProject, HostWorkspace, HostRuntimeAdapter } from "./adapter/host-runtime.js";
export { startInspectionBridge } from "./mcp/bridge.js";
export { MeshTaskStore, type MeshTaskRecord, type PendingPermission, type GitStatus } from "./tasks/store.js";
export { TaskCoordinator, type SpawnRequest, type TaskHost, type Worktree } from "./tasks/coordinator.js";
export { generateNodeConfig, diagnoseNode, type Diagnostic } from "./config/node.js";
