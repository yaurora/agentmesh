import { MeshError, releaseDraft, type ReleaseGate } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { releasePreview } from "../shared/release";
import type { registerBridge } from "./bridge";

export function registerRelease(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>,
    quality: { snapshot(id: string): ReleaseGate | undefined | Promise<ReleaseGate | undefined> }) {
  server.handle(releasePreview, async ({ runId, revision }) => {
    const coordinator = runtime.tasks;
    const allowed = () => {
      const run = coordinator?.teams().find(r => r.id === runId && r.revision === revision);
      if (!run || runtime.tasks !== coordinator ||
          run.tasks.some(task => !runtime.values?.allowedProjectIds.includes(task.projectId)))
        throw new MeshError("FORBIDDEN", "Check the current run and project access.", 403);
      return run;
    };
    allowed();
    const gate = await quality.snapshot(runId);
    const run = allowed();
    if (!gate || gate.stage !== "integration") return { status: "unverified" as const, drafts: [] };
    const projects = new Set(run.tasks.map(t => t.projectId));
    if (gate.runId !== runId || gate.repositories.length !== projects.size ||
        gate.repositories.some(r => !projects.delete(r.projectId)))
      throw new MeshError("FORBIDDEN", "Check integration scope.", 403);
    const drafts = gate.repositories.map(repo => releaseDraft(gate, repo.projectId));
    return { status: drafts.every(d => d.ready) ? "verified" as const : "blocked" as const, drafts };
  });
}
