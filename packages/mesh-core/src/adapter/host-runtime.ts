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

export interface HostRuntimeAdapter {
  readonly runtimeName: string;
  listProjects(): Promise<HostProject[]>;
  listWorkspaces(filter: { projectId: string }): Promise<HostWorkspace[]>;
  getNodeCapabilities(): Promise<{
    runtime: string;
    version: string;
    providers: string[];
    profiles: Array<{ id: string; notes?: string }>;
    allowlistedProjects: HostProject[];
    supportsNativePairing: boolean;
  }>;
}
