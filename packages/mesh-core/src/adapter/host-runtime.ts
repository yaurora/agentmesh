import type { PlacementFacts } from "../delivery/placement.js";

export interface HostProject {
  projectId: string;
  name: string;
  rootPath: string;
  remoteOrigin?: string;
}

export interface HostWorkspace {
  workspaceId: string;
  projectId?: string;
  name: string;
  cwd: string;
  branch?: string;
}

export interface NativePairingOffer {
  transport: "tailscale" | "paseo-relay";
  connection: string;
  serverId: string;
}

export interface HostRuntimeAdapter {
  createNativePairingOffer?(caller: { peerId: string; roles: readonly string[] }): Promise<NativePairingOffer>;
  readonly runtimeName: string;
  listProjects(): Promise<HostProject[]>;
  hasCommit?(projectId: string, baseCommit: string): Promise<boolean>;
  listWorkspaces(filter: { projectId: string }): Promise<HostWorkspace[]>;
  getNodeCapabilities(includeBases?: boolean): Promise<{
    runtime: string;
    version: string;
    providers: string[];
    profiles: Array<{ id: string; notes?: string }>;
    allowlistedProjects: HostProject[];
    supportsNativePairing: boolean;
    placement?: PlacementFacts;
  }>;
}
