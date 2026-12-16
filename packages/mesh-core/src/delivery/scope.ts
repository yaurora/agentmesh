import { z } from "zod";

export const scopePath = z.string().max(240).regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
  .refine(path => path.split("/").every(part => ![".", "..", ".git"].includes(part.toLowerCase()) && !part.endsWith(".")));
export const resourceId = z.string().regex(/^(?:(?:contract|migration|environment|deployment):)?[\w-][\w.-]{0,127}$/);
export const workScope = z.strictObject({
  writes: z.array(scopePath).max(64).default([]),
  contracts: z.array(resourceId).max(32).default([]),
});
