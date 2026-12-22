import { paseoProviderCapabilitySchema, type PaseoProviderCapability } from "./paseo-nodes";

export const CAPABILITY_TIMEOUT_MS = 5_000;
const PROVIDER_ID_RE = /^[\w.-]{1,64}$/;
const MODEL_ID_RE = /^[\w.:/-]{1,128}$/;
const MODE_ID_RE = /^[\w.-]{1,64}$/;

export function sanitizeProvider(input: {
  id: string;
  ready: boolean;
  models: Array<{ id: string; isSelectable?: boolean; isDefault?: boolean }>;
  modes: Array<{ id: string }>;
}): PaseoProviderCapability | undefined {
  if (!PROVIDER_ID_RE.test(input.id)) return undefined;
  const models: string[] = [];
  const seenModels = new Set<string>();
  let defaultModel: string | undefined;
  for (const model of input.models) {
    if (model.isSelectable === false || !MODEL_ID_RE.test(model.id)) continue;
    if (!seenModels.has(model.id) && models.length < 128) {
      seenModels.add(model.id);
      models.push(model.id);
    }
    if (!defaultModel && model.isDefault === true) defaultModel = model.id;
  }
  const modes: string[] = [];
  const seenModes = new Set<string>();
  for (const mode of input.modes) {
    if (!MODE_ID_RE.test(mode.id) || seenModes.has(mode.id) || modes.length >= 32) continue;
    seenModes.add(mode.id);
    modes.push(mode.id);
  }
  const parsed = paseoProviderCapabilitySchema.safeParse({
    id: input.id,
    ready: input.ready,
    models,
    modes,
    ...(defaultModel ? { defaultModel } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

// Both the daemon and the app expose provider snapshots. Keep only display-safe fields.
export function snapshotProviders(entries: readonly {
  provider: string;
  enabled: boolean;
  status: string;
  models?: Array<{ id: string; isSelectable?: boolean; isDefault?: boolean }>;
  modes?: Array<{ id: string }>;
}[]): PaseoProviderCapability[] {
  const providers: PaseoProviderCapability[] = [];
  for (const entry of entries) {
    if (providers.length >= 64) break;
    const normalized = sanitizeProvider({
      id: entry.provider,
      ready: entry.enabled === true && entry.status === "ready",
      models: Array.isArray(entry.models) ? entry.models : [],
      modes: Array.isArray(entry.modes) ? entry.modes : [],
    });
    if (normalized) providers.push(normalized);
  }
  return providers;
}
