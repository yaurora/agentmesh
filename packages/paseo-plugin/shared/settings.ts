import { defineSettings, defineRpc } from "@getpaseo/plugin";
import { pairingSettings } from "./pairing";
import { z } from "zod";

const mappingId = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const port = z.int().min(1).max(65535);
const path = z.string().trim().regex(/^(?:[A-Za-z]:[\\/]|\/)[^\x00-\x1f]+$/).nullable().default(null);
const service = z.string().regex(/^[A-Za-z0-9_][\w-]{0,62}(?:\.[A-Za-z0-9_][\w-]{0,62})*$/);
const tool = z.string().regex(/^[\w.-]+$/);
const anchorRepoId = z.string().min(1).max(256)
  .regex(/^[a-z0-9_-][a-z0-9_.-]*(?:\/[a-z0-9_-][a-z0-9_.-]*)*$/)
  .refine(value => !value.includes("..") && !value.endsWith(".git"));
export const meshSettings = defineSettings({
  id: "mesh", scope: "host", version: 3,
  // Version 1 stored the retired gateway wrap toggle (ADR-0010); v3 adds optional Anchor config.
  migrate(values) {
    if (!values || typeof values !== "object" || Array.isArray(values)) return values;
    const { enableGatewayWrap: _, ...current } = values as Record<string, unknown>;
    return current;
  },
  schema: z.strictObject({
    coordination: z.strictObject({
      authority: mappingId,
      projects: z.array(z.strictObject({
        peerId: mappingId, projectId: mappingId,
        repositoryId: mappingId,
      })).min(1).max(256),
    }).refine(v => new Set(v.projects.map(p => p.peerId + ":" + p.projectId)).size === v.projects.length).optional(),
    anchor: z.strictObject({
      enabled: z.boolean().default(false),
      peerId: mappingId.nullable().default(null),
      serviceName: service.default("anchor"),
      publicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/).nullable().default(null),
      credentialMode: z.enum(["stock-v04", "peer-bound-tar"]).default("stock-v04"),
      role: z.enum(["cockpit", "worker"]).default("cockpit"),
      heartbeatMs: z.int().min(5_000).max(60_000).default(30_000),
      milestoneIntervalMs: z.int().min(30_000).max(900_000).default(180_000),
      maxConcurrentAttempts: z.int().min(1).max(8).default(2),
      repoMap: z.record(anchorRepoId, z.string().regex(/^[A-Za-z0-9_-]+$/))
        .refine(map => Object.keys(map).length <= 256).default({}),
    }).optional(),
    nodeTransport: z.enum(["auto", "unix", "tcp"]).default("auto"),
    nodePort: port.default(8080),
    nodeDataDir: path,
    pairing: pairingSettings,
    exposeRawMeshMcp: z.boolean().default(false),
    allowCloneMissingRepos: z.boolean().default(false),
    pushToSharedRemote: z.boolean().default(false),
    nodeConfigPath: path,
    nodePath: path,
    paseoPath: path,
    mcpServiceName: service.default("paseo"),
    a2aServiceName: service.default("paseo-a2a"),
    defaultProvider: tool.default("codex"),
    defaultModel: z.string().regex(/^[\w.:/-]+$/).nullable().default(null),
    toolPolicy: z.strictObject({
      preapproved: z.array(z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("tool"), name: tool }),
        z.strictObject({ kind: z.literal("mcp"), server: tool, tool }),
      ])),
      unmatched: z.enum(["ask", "deny"]),
    }).default({ preapproved: [], unmatched: "ask" }),
    bridgePort: port.default(6780),
    paseoPort: port.nullable().default(null),
    recovery: z.array(z.strictObject({
      peerId: tool, projectId: tool, repositoryId: tool, mode: z.enum(["local", "portable"]),
    })).max(64).default([]),
    allowedProjectIds: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/)).default([]),
  }).refine(v => v.mcpServiceName !== v.a2aServiceName, "MCP and A2A names must differ."),
});

export type MeshSettings = z.output<typeof meshSettings.schema>;

export const configRpc = defineRpc({
  name: "mesh.generate-node-config", input: z.strictObject({}), output: z.object({ yaml: z.string() }),
});
export const doctorRpc = defineRpc({
  name: "mesh.doctor", input: z.strictObject({}),
  output: z.object({ checks: z.array(z.object({ check: z.string(), ok: z.boolean(), detail: z.string() })) }),
});

export const rolesRpc = defineRpc({
  name: "mesh.verified-roles", input: z.strictObject({ peerId: z.string().min(1) }),
  output: z.object({ roles: z.array(tool) }),
});
