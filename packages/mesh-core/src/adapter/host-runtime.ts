export interface HostProject {
  projectId: string;
  name: string;
  rootPath: string;
  remoteOrigin?: string;
}

// Discovery only needs the host's capability surface.
export interface HostRuntimeAdapter {
  readonly runtimeName: string;
  getNodeCapabilities(): Promise<{
    runtime: string;
    version: string;
    providers: string[];
    profiles: Array<{ id: string; notes?: string }>;
    allowlistedProjects: HostProject[];
    supportsNativePairing: boolean;
  }>;
}
