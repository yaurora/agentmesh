export { AgentMeshClient } from "./client/discovery.js";
export type { DiscoveryFilter, DiscoverySnapshot, MeshPeer, ServiceType } from "./client/discovery.js";
export type { MeshConnection } from "./client/transport.js";
export { MeshError, type MeshErrorCode } from "./client/errors.js";
export type { HostProject, HostWorkspace, HostRuntimeAdapter } from "./adapter/host-runtime.js";
export { startInspectionBridge } from "./mcp/bridge.js";
