import type { MeshTaskRecord } from "./store.js";

type Subject = Pick<MeshTaskRecord, "callerPeerId" | "meshTaskId" | "projectId">;
type Outcome = "spawn.created" | "spawn.failed" | "permission.allow" | "permission.deny" |
  "permission.resolved" | "permission.failed" | "pairing.granted";

// Only identifiers from the authenticated request and validated task may enter logs.
// Never spread the request, task, permission, pairing offer or caught error here.
export function audit(subject: Subject | Pick<Subject, "callerPeerId">, outcome: Outcome) {
  console.info({
    timestamp: new Date().toISOString(),
    callerPeerId: subject.callerPeerId,
    meshTaskId: "meshTaskId" in subject ? subject.meshTaskId : null,
    projectId: "projectId" in subject ? subject.projectId : null,
    outcome,
  });
}
