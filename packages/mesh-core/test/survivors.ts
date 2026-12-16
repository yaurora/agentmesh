import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { ProtectedRun, type Attempt, type ProtectionHost, type RunRecord } from "../src/tasks/replica.js";

export async function survivors(t: TestContext, initial: Pick<RunRecord, "plan"> & Partial<RunRecord>, eligible = ["east", "west"]) {
  async function directory() {
    const dir = await mkdtemp(join(tmpdir(), "mesh-management-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }
  const allowed = new Set([initial.plan.owner, ...eligible]);
  const reports = new Map<string, Attempt>();
  const receipts = new Map<string, string>();
  const holds = new Set([...(initial.claims ?? []), ...(initial.reservations ?? [])].map(h => h.key));
  const policy = { runId: initial.plan.id, source: initial.plan.owner, replica: "archive", residency: "eu",
    expiresAt: Date.now() + 60_000, successors: eligible };
  const host: ProtectionHost = { authorityDirectory: await directory(), replicaDirectory: await directory(),
    replica: "archive", residency: "eu", grant: () => ({ ...policy, readers: [...allowed] }),
    authorize: async peer => allowed.has(peer),
    observe: async attempt => reports.get(attempt.meshTaskId), verifyHold: async hold => holds.has(hold.key),
    receipt: async key => receipts.get(key) };
  const run = await ProtectedRun.initialize(host, {
    attempts: [], reservations: [], claims: [], questions: [], evidence: [], effects: [], decisions: [],
    operations: [], notifications: [], ...initial,
  });
  return { run, host, policy, allowed, eligible, reports, receipts, holds, restart: () => ProtectedRun.open(host) };
}
