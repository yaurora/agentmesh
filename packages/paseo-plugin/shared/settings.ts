import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const port = z.int().min(1).max(65535);
export const meshSettings = defineSettings({
  id: "mesh", scope: "host", version: 1,
  schema: z.strictObject({
    nodeTransport: z.enum(["auto", "unix", "tcp"]).default("auto"),
    nodePort: port.default(8080),
    nodeDataDir: z.string().trim().min(1).nullable().default(null),
    bridgePort: port.default(6780),
    paseoPort: port.nullable().default(null),
    allowedProjectIds: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/)).default([]),
  }),
});

export type MeshSettings = z.output<typeof meshSettings.schema>;
