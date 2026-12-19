/** Consent recorded by this host for authenticated remote callers. */
export interface PeerAccess {
  decision?(peerId: string): { admitted: boolean; projects: readonly string[] };
  refreshRemovals?(peerId: string, service: string): Promise<void>;
  canExecute?(peerId: string, projectId: string): boolean;
  blocksDispatch?(peerId: string, projectId: string): boolean;
  /** True when this host accepted a relationship with the caller. */
  admits(peerId: string): boolean;
  /** Projects this host shares with the caller. */
  projectsFor(peerId: string): readonly string[];
}

type Scoped = {
  allowedProjectIds: readonly string[];
  access?: PeerAccess | undefined;
  machines?: PeerAccess | undefined;
  links?: PeerAccess | undefined;
};

export function receiverDecision(access: PeerAccess, peerId: string) {
  if (access.decision) return access.decision(peerId);
  const admitted = access.admits(peerId);
  return { admitted, projects: admitted ? access.projectsFor(peerId) : [] };
}

// Only standalone bridges without a relationship store use the static allowlist.
// Node probes have no caller and cannot inherit the local project inventory.
function admission(config: Scoped, caller?: string) {
  const access = config.machines ?? config.access ?? config.links;
  if (!access) return { admitted: true, projects: config.allowedProjectIds };
  if (!caller) return { admitted: false, projects: [] };
  const decision = receiverDecision(access, caller);
  if (!decision.admitted || !config.access || config.access === access) return decision;
  const additional = receiverDecision(config.access, caller);
  return { admitted: additional.admitted, projects: decision.projects.filter(id => additional.projects.includes(id)) };
}

export function callerProjects(config: Scoped, caller?: string): readonly string[] {
  return admission(config, caller).projects;
}

export function executionProjects(config: Scoped, caller?: string) {
  const allowed = callerProjects(config, caller);
  if (!caller) return allowed; // Only static standalone configurations can return projects here.
  const guard = config.machines ?? config.access ?? config.links;
  if (!guard) return allowed; // Standalone bridges use explicit static configuration.
  return allowed.filter(id => guard.canExecute?.(caller, id) === true &&
    (!config.access || config.access === guard || config.access.canExecute?.(caller, id) === true));
}

export function admitsCaller(config: Scoped, caller?: string) {
  return admission(config, caller).admitted;
}
