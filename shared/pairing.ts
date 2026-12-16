import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().regex(/^[\w-]+$/);
const tailscaleUrl = z.string().regex(/^wss?:\/\/(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[\w-]+\.)+ts\.net):\d{1,5}$/)
  .refine(url => { const port = Number(url.split(":").at(-1)); return port > 0 && port <= 65535; });

export const pairingSettings = z.strictObject({
  mode: z.enum(["off", "manual-approval", "tailscale-trusted-roles"]).default("off"),
  approvedPeerIds: z.array(id).default([]),
  trustedRoles: z.array(z.string().regex(/^[\w.-]+$/)).default([]),
  tailscaleUrl: tailscaleUrl.nullable().default(null),
  relay: z.boolean().default(false),
}).prefault({});

export const offer = z.discriminatedUnion("transport", [
  z.object({ serverId: id, transport: z.literal("tailscale"), connection: tailscaleUrl }),
  z.object({ serverId: id, transport: z.literal("paseo-relay"),
    connection: z.string().regex(/^https:\/\/app\.paseo\.sh\/#offer=[A-Za-z0-9_-]+={0,2}$/) }),
]);
export const pairRpc = defineRpc({
  name: "mesh.pair",
  input: z.strictObject({
    peerId: id, service: z.string().regex(/^[\w-][\w.-]*$/),
    confirmServerId: id.optional(), confirmationId: id.optional(),
  }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("unavailable"), reason: z.enum(["policy", "connection", "discovery", "offer"]) }),
    z.object({ status: z.literal("paired"), serverId: id }),
    z.object({ status: z.literal("server_id_mismatch"), serverId: id, confirmationId: id }),
  ]),
});
export const pairedRpc = defineRpc({
  name: "mesh.paired", input: z.strictObject({}), output: z.object({ peerIds: z.array(id) }),
});
export const unpairRpc = defineRpc({
  name: "mesh.unpair", input: z.strictObject({ peerId: id }), output: z.object({ removed: z.boolean() }),
});
