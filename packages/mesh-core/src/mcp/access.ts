/** Consent recorded by this host for authenticated remote callers. */
export interface PeerAccess {
  blocksDispatch?(peerId: string, projectId: string): boolean;
  /** True when this host accepted a relationship with the caller. */
  admits(peerId: string): boolean;
  /** Projects this host shares with the caller. */
  projectsFor(peerId: string): readonly string[];
}

type Scoped = { allowedProjectIds: readonly string[]; access?: PeerAccess | undefined };

/** Projects a caller may use. Without a caller the request is local and keeps host-wide access. */
export function callerProjects(config: Scoped, caller?: string): readonly string[] {
  if (!caller || !config.access) return config.allowedProjectIds;
  return config.access.admits(caller) ? config.access.projectsFor(caller) : [];
}

export function admitsCaller(config: Scoped, caller?: string) {
  return !caller || !config.access || config.access.admits(caller);
}
