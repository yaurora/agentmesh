import { defineSettings, defineRpc } from "@getpaseo/plugin";
import { pairingSettings } from "./pairing";
import { z } from "zod";

const mappingId = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const port = z.int().min(1).max(65535);
const path = z.string().trim().regex(/^(?:[A-Za-z]:[\\/]|\/)[^\x00-\x1f]+$/).nullable().default(null);
const service = z.string().regex(/^[A-Za-z0-9_][\w-]{0,62}(?:\.[A-Za-z0-9_][\w-]{0,62})*$/);
const tool = z.string().regex(/^[\w.-]+$/);
export const DISALLOWED_VERIFICATION_BINARIES: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh",
  "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh",
  "sudo", "su", "doas", "curl", "wget", "ssh", "scp", "sftp", "nc", "ncat", "netcat",
]);
export const DEFAULT_ALLOWED_VERIFICATION_BINARIES = [
  "npm", "node", "pnpm", "yarn", "pytest", "go", "cargo", "swift", "dotnet",
] as const;
const VERIFICATION_BINARY_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DISALLOWED_VERIFICATION_SUFFIX_RE = /\.(?:cmd|bat|com|ps1|vbs|wsf|scr|pif|msi)$/i;

export function isAllowedVerificationBinaryName(name: string): boolean {
  if (!VERIFICATION_BINARY_BASENAME_RE.test(name)) return false;
  if (name.includes("..") || name.endsWith(".")) return false;
  if (DISALLOWED_VERIFICATION_SUFFIX_RE.test(name)) return false;
  const lower = name.toLowerCase();
  const stem = lower.replace(/\.exe$/i, "");
  return !DISALLOWED_VERIFICATION_BINARIES.has(lower) && !DISALLOWED_VERIFICATION_BINARIES.has(stem);
}

const verificationBinary = z.string()
  .refine(isAllowedVerificationBinaryName, "Verification binary must be an allowed bare executable name.");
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
    notifications: z.boolean().optional(),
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
      maxConcurrentVerifications: z.int().min(0).max(8).default(2),
      allowedVerificationBinaries: z.array(verificationBinary).max(32).default([...DEFAULT_ALLOWED_VERIFICATION_BINARIES]),
      repoMap: z.record(anchorRepoId, z.string().regex(/^[A-Za-z0-9_-]+$/))
        .refine(map => Object.keys(map).length <= 256).default({}),
    }).optional(),
    // Older installations have no toggle. Preserve deliberate node settings only.
    enableGoogleAgentMesh: z.boolean().optional(),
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
      // Read legacy consent for Full Access only. Other unattended launches always deny unmatched tools.
      unmatched: z.enum(["ask", "deny"]),
    }).default({ preapproved: [], unmatched: "deny" }),
    bridgePort: port.default(6780),
    paseoPort: port.nullable().default(null),
    recovery: z.array(z.strictObject({
      peerId: tool, projectId: tool, repositoryId: tool, mode: z.enum(["local", "portable"]),
    })).max(64).default([]),
    projectBindings: z.array(z.strictObject({
      id: z.string().regex(/^[\w-]{1,128}$/), existingScope: z.literal(true).optional(), teamId: z.string().regex(/^[\w-]{1,64}$/).optional(),
    })).max(256).refine(rows => new Set(rows.map(row => row.id)).size === rows.length, "Duplicate project binding.").default([]),
    allowedProjectIds: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/)).default([]),
  }).refine(v => v.mcpServiceName !== v.a2aServiceName, "MCP and A2A names must differ."),
});

export type MeshSettings = z.output<typeof meshSettings.schema>;

export function usesGoogleAgentMesh(values: MeshSettings, environmentOverride = false) {
  return values.enableGoogleAgentMesh ?? Boolean(environmentOverride || values.nodeTransport !== "auto" ||
    values.nodeDataDir || values.nodeConfigPath || values.nodePath || values.exposeRawMeshMcp || values.anchor?.enabled);
}

export const configRpc = defineRpc({
  name: "mesh.generate-node-config", input: z.strictObject({}), output: z.object({ yaml: z.string() }),
});
const repairState = z.enum(["unavailable", "missing-token", "token-restored", "available", "repairing", "waiting", "unverified", "connected", "failed"]);
export type RepairState = z.infer<typeof repairState>;
export const repairNodeRpc = defineRpc({
  name: "mesh.repair-node",
  input: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("status") }),
    z.strictObject({ action: z.literal("repair"), confirm: z.literal(true) }),
    z.strictObject({ action: z.literal("restore-token"), confirm: z.literal(true) }),
  ]),
  output: z.strictObject({ state: repairState }),
});

export const pluginGitUrl = "https://github.com/yaurora/agentmesh.git";
export const gitRevision = z.string().regex(/^[0-9a-f]{40}$/);
export const pluginUpdateRpc = defineRpc({
  name: "mesh.plugin-update", input: z.strictObject({}),
  output: z.strictObject({
    running: z.strictObject({ version: z.string(), revision: z.string().regex(/^[0-9a-f]{40}(-dirty)?$/) }).nullable(),
    git: z.strictObject({ installed: gitRevision, offered: z.union([gitRevision, z.literal("current")]).nullable() }).nullable(),
  }),
});

export const doctorRpc = defineRpc({
  name: "mesh.doctor", input: z.strictObject({}),
  output: z.object({ checks: z.array(z.object({ check: z.string(), ok: z.boolean(), detail: z.string(), optional: z.literal(true).optional() })) }),
});

export const rolesRpc = defineRpc({
  name: "mesh.verified-roles", input: z.strictObject({ peerId: z.string().min(1) }),
  output: z.object({ roles: z.array(tool) }),
});
