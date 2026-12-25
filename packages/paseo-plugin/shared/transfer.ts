import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { serverIdSchema } from "./paseo-nodes";

const projectRefSchema = z.string().trim().min(1).max(256);
const relativePathSchema = z.string().min(1).max(512);
const idSchema = z.string().min(1).max(128);

export const transferEndpointScopeSchema = z.enum(["project", "inbox"]);
export type TransferEndpointScope = z.infer<typeof transferEndpointScopeSchema>;

export const transferEndpointSchema = z.discriminatedUnion("scope", [
  z.strictObject({
    scope: z.literal("project"),
    serverId: serverIdSchema,
    project: projectRefSchema,
    relativePath: relativePathSchema,
  }),
  z.strictObject({
    scope: z.literal("inbox"),
    serverId: serverIdSchema,
    relativePath: relativePathSchema,
  }),
]);
export type TransferEndpoint = z.infer<typeof transferEndpointSchema>;

export const transferTransportModeSchema = z.enum(["auto", "tunnel-only", "relay-only", "direct-only"]);
export type TransferTransportMode = z.infer<typeof transferTransportModeSchema>;

export const transferTransportKindSchema = z.enum(["tailscale", "direct", "tunnel", "relay"]);
export type TransferTransportKind = z.infer<typeof transferTransportKindSchema>;

export const transferFallbackReasonSchema = z.enum([
  "DIRECT_UNREACHABLE",
  "DIRECT_TIMEOUT",
  "DIRECT_HANDSHAKE_FAILED",
  "TUNNEL_UNAVAILABLE",
  "PEER_TO_PEER_TUNNEL",
  "PEER_TO_PEER_RELAY_ONLY",
  "POLICY_TUNNEL_ONLY",
  "POLICY_RELAY_ONLY",
]);
export type TransferFallbackReason = z.infer<typeof transferFallbackReasonSchema>;

export const transferTunnelProtocolSchema = z.enum(["http2", "auto"]);
export type TransferTunnelProtocol = z.infer<typeof transferTunnelProtocolSchema>;

export const transferStateSchema = z.enum([
  "preparing",
  "connecting",
  "transferring",
  "verifying",
  "completed",
  "failed",
  "cancelled",
]);
export type TransferState = z.infer<typeof transferStateSchema>;

export const transferModeSchema = z.enum(["push", "pull", "peer_to_peer"]);
export type TransferMode = z.infer<typeof transferModeSchema>;

export const transferErrorCodeSchema = z.enum([
  "TRANSFER_NOT_FOUND",
  "TRANSFER_CONFLICT",
  "TRANSFER_CONFIG_INVALID",
  "TRANSFER_SAME_HOST",
  "TRANSFER_PATH_INVALID",
  "SOURCE_NOT_FOUND",
  "SOURCE_TOO_LARGE",
  "DEST_EXISTS",
  "PROJECT_BLOCKED",
  "PROJECT_NOT_FOUND",
  "PROJECT_AMBIGUOUS",
  "NODE_OFFLINE",
  "NODE_APP_ONLY_UNAVAILABLE",
  "NODE_IDENTITY_MISMATCH",
  "REMOTE_RUNTIME_UNAVAILABLE",
  "TRANSFER_TRANSPORT_FAILED",
  "TRANSFER_AUTH_FAILED",
  "TRANSFER_INTEGRITY_MISMATCH",
  "TRANSFER_TIMEOUT",
  "TRANSFER_CANCELLED",
]);
export type TransferErrorCode = z.infer<typeof transferErrorCodeSchema>;

export const transferReceiptViewSchema = z.strictObject({
  transferId: idSchema,
  idempotencyKey: idSchema,
  normalizedConfigDigest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: transferModeSchema,
  source: transferEndpointSchema,
  destination: transferEndpointSchema,
  overwrite: z.boolean(),
  state: transferStateSchema,
  transportMode: transferTransportModeSchema,
  transportKind: transferTransportKindSchema.optional(),
  fallbackReason: transferFallbackReasonSchema.optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  bytesTransferred: z.number().int().nonnegative(),
  bytesPerSec: z.number().nonnegative().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  errorCode: transferErrorCodeSchema.optional(),
  errorSummary: z.string().max(240).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().optional(),
});
export type TransferReceiptView = z.infer<typeof transferReceiptViewSchema>;

export const transferConfigViewSchema = z.strictObject({
  transportMode: transferTransportModeSchema,
  relayUrl: z.string().min(1).max(512),
  directTimeoutMs: z.number().int().min(300).max(15_000),
  maxFileBytes: z.number().int().min(1024).max(10_737_418_240),
  chunkSize: z.number().int().min(16_384).max(1_048_576),
  tunnelEnabled: z.boolean(),
  tunnelProtocol: transferTunnelProtocolSchema,
  tunnelStartupTimeoutMs: z.number().int().min(2_000).max(60_000),
  tunnelManaged: z.boolean(),
  tunnelId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).optional(),
  tunnelName: z.string().min(1).max(128).optional(),
  tunnelHostname: z.string().min(1).max(253).optional(),
});
export type TransferConfigView = z.infer<typeof transferConfigViewSchema>;

export const tunnelBinarySourceSchema = z.enum(["system", "plugin", "none"]);
export type TunnelBinarySource = z.infer<typeof tunnelBinarySourceSchema>;

export const tunnelAuthStatusSchema = z.enum(["idle", "pending", "authorized", "failed", "cancelled"]);
export type TunnelAuthStatus = z.infer<typeof tunnelAuthStatusSchema>;

export const tunnelEffectiveModeSchema = z.enum(["quick", "managed-named", "external-named"]);
export type TunnelEffectiveMode = z.infer<typeof tunnelEffectiveModeSchema>;

export const tunnelSetupStatusSchema = z.strictObject({
  binarySource: tunnelBinarySourceSchema,
  binaryVersion: z.string().max(64).optional(),
  canInstallBinary: z.boolean(),
  managedAuthStatus: tunnelAuthStatusSchema,
  managedCertPresent: z.boolean(),
  managedCredentialsPresent: z.boolean(),
  externalCloudflaredDetected: z.boolean(),
  authUrl: z.string().url().max(1024).refine(v => v.startsWith("https://dash.cloudflare.com/"), {
    message: "Authorization URL must use https://dash.cloudflare.com/.",
  }).optional(),
  authError: z.string().max(240).optional(),
  effectiveMode: tunnelEffectiveModeSchema,
  config: transferConfigViewSchema,
});
export type TunnelSetupStatus = z.infer<typeof tunnelSetupStatusSchema>;

export const transferStartRpc = defineRpc({
  name: "mesh.transfer-file",
  input: z.strictObject({
    source: transferEndpointSchema,
    destination: transferEndpointSchema,
    overwrite: z.boolean().default(false),
    idempotencyKey: idSchema.optional(),
    transportMode: transferTransportModeSchema.optional(),
    waitForCompletion: z.boolean().default(true),
    waitTimeoutMs: z.number().int().min(1_000).max(600_000).default(120_000),
  }),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      reused: z.boolean(),
      completed: z.boolean(),
      trustBoundary: z.literal("host-level-guardrail"),
      receipt: transferReceiptViewSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: transferErrorCodeSchema,
      reason: z.string().max(480),
      receipt: transferReceiptViewSchema.optional(),
    }),
  ]),
});

export const transferStatusRpc = defineRpc({
  name: "mesh.transfer-status",
  input: z.strictObject({
    transferId: idSchema.optional(),
    idempotencyKey: idSchema.optional(),
  }).refine(value => Boolean(value.transferId || value.idempotencyKey), {
    message: "Provide either transferId or idempotencyKey.",
  }),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      receipt: transferReceiptViewSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: transferErrorCodeSchema,
      reason: z.string().max(480),
    }),
  ]),
});

export const transferListRpc = defineRpc({
  name: "mesh.transfers",
  input: z.strictObject({}),
  output: z.strictObject({
    trustBoundary: z.literal("host-level-guardrail"),
    receipts: z.array(transferReceiptViewSchema).max(200),
  }),
});

export const transferCancelRpc = defineRpc({
  name: "mesh.transfer-cancel",
  input: z.strictObject({
    transferId: idSchema,
  }),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      receipt: transferReceiptViewSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: transferErrorCodeSchema,
      reason: z.string().max(480),
    }),
  ]),
});

export const transferConfigRpc = defineRpc({
  name: "mesh.transfer-config",
  input: z.union([
    z.strictObject({ action: z.literal("get") }),
    z.strictObject({
      action: z.literal("set"),
      patch: z.strictObject({
        transportMode: transferTransportModeSchema.optional(),
        relayUrl: z.string().min(1).max(512).optional(),
        directTimeoutMs: z.number().int().min(300).max(15_000).optional(),
        maxFileBytes: z.number().int().min(1024).max(10_737_418_240).optional(),
        tunnelEnabled: z.boolean().optional(),
        tunnelProtocol: transferTunnelProtocolSchema.optional(),
        tunnelStartupTimeoutMs: z.number().int().min(2_000).max(60_000).optional(),
        tunnelName: z.string().max(128).nullable().optional(),
        tunnelHostname: z.string().max(253).nullable().optional(),
      }),
    }),
  ]),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      config: transferConfigViewSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: transferErrorCodeSchema,
      reason: z.string().max(480),
    }),
  ]),
});

export const transferTunnelSetupRpc = defineRpc({
  name: "mesh.transfer-tunnel-setup",
  input: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("status") }),
    z.strictObject({ action: z.literal("install-binary") }),
    z.strictObject({ action: z.literal("remove-binary") }),
    z.strictObject({ action: z.literal("start-auth") }),
    z.strictObject({ action: z.literal("cancel-auth") }),
    z.strictObject({
      action: z.literal("provision"),
      tunnelHostname: z.string().min(1).max(253),
      tunnelName: z.string().min(1).max(128).default("agentmesh-xfer"),
      overwriteDns: z.boolean().default(false),
    }),
    z.strictObject({ action: z.literal("disconnect") }),
  ]),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      status: tunnelSetupStatusSchema,
      message: z.string().max(240).optional(),
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: transferErrorCodeSchema,
      reason: z.string().max(480),
      status: tunnelSetupStatusSchema.optional(),
    }),
  ]),
});

export const transferTestTunnelRpc = defineRpc({
  name: "mesh.transfer-test-tunnel",
  input: z.strictObject({}),
  output: z.union([
    z.strictObject({
      ok: z.literal(true),
      mode: tunnelEffectiveModeSchema,
      protocol: transferTunnelProtocolSchema,
      elapsedMs: z.number().int().nonnegative(),
      summary: z.string().max(240),
    }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: z.enum(["TUNNEL_UNAVAILABLE", "TRANSFER_CONFIG_INVALID", "TRANSFER_TIMEOUT"]),
      mode: tunnelEffectiveModeSchema,
      elapsedMs: z.number().int().nonnegative(),
      summary: z.string().max(240),
    }),
  ]),
});

export const transferLiveSub = defineSubscription({
  name: "mesh.transfer-live",
  input: z.strictObject({}),
  event: z.union([
    z.strictObject({
      type: z.literal("snapshot"),
      receipts: z.array(transferReceiptViewSchema).max(200),
    }),
    z.strictObject({
      type: z.literal("update"),
      receipt: transferReceiptViewSchema,
    }),
  ]),
});

export function isActiveTransferState(state: TransferState): boolean {
  return state === "preparing" || state === "connecting" || state === "transferring" || state === "verifying";
}
