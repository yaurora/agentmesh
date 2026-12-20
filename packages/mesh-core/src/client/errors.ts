export const NO_UNATTENDED_MODE = "No permitted unattended mode on this machine.";
export const TASK_BLOCKED = "Task blocked";

export type MeshErrorCode =
  | "CONFLICT" | "KEY_MISMATCH" | "EPOCH_FENCED" | "INCOMPATIBLE_VERSION" | "IDENTITY_MISMATCH"
  | "PERMISSIONS" | "INVALID_TOKEN" | "UNREACHABLE" | "UNREADY"
  | "UNAUTHORIZED" | "FORBIDDEN" | "HTTP_ERROR" | "INVALID_RESPONSE"
  | "TLS_ERROR" | "WORK_CONFLICT" | "SPAWN_REJECTED" | "DECLINED";

export class MeshError extends Error {
  readonly code: MeshErrorCode;
  readonly status: number | undefined;

  constructor(code: MeshErrorCode, message: string, status?: number) {
    super(message);
    this.name = "MeshError";
    this.code = code;
    this.status = status;
  }
}

export function httpError(route: string, status: number): MeshError {
  if (status === 401) return new MeshError("UNAUTHORIZED", `Check agentmesh-node credentials for ${route}.`, status);
  if (status === 403) return new MeshError("FORBIDDEN", `Check mesh policy and transport access for ${route}.`, status);
  if (route === "/readyz") return new MeshError("UNREADY", "/readyz failed. Check agentmesh-node enrollment and router connectivity.", status);
  return new MeshError("HTTP_ERROR", `Check agentmesh-node status for ${route}.`, status);
}

export function invalidResponse(): never {
  throw new MeshError("INVALID_RESPONSE", "Check agentmesh-node version and discovery response format.");
}
