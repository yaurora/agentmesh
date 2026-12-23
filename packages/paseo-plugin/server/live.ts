import { SERVER_ID_RE } from "@agentmesh/core";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  agentStreamSub,
  fleetLiveSub,
  type FleetLiveAgent,
  type TimelineEventEntry,
} from "../shared/paseo-nodes";

const FLEET_HOST_LIMIT = 16;
const AGENT_LIST_LIMIT = 20;
const TAIL_LIMIT = 16;

const STATUS_PRIORITY: Record<FleetLiveAgent["status"], number> = {
  running: 4,
  initializing: 3,
  error: 2,
  idle: 1,
  closed: 0,
};

function cleanText(raw: unknown, max: number, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  const text = raw
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/wss?:\/\/\S+/gi, "[url]")
    .replace(/relay:\/\/\S+/gi, "[relay]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return fallback;
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

function safeIso(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 64 ? raw : undefined;
}

function sanitizeLiveAgent(entry: { agent?: Record<string, unknown> } | undefined): FleetLiveAgent | null {
  const a = entry?.agent;
  if (!a || typeof a.id !== "string" || !a.id || a.id.length > 128) return null;
  if (a.archivedAt != null) return null;
  const status = a.status === "initializing" || a.status === "idle" || a.status === "running" || a.status === "error" || a.status === "closed"
    ? a.status
    : "idle";
  const attentionReason = a.attentionReason === "finished" || a.attentionReason === "error" || a.attentionReason === "permission"
    ? a.attentionReason
    : undefined;
  const model = typeof a.model === "string" && a.model.trim() ? cleanText(a.model, 128) : undefined;
  const workspaceId = typeof a.workspaceId === "string" && a.workspaceId.length > 0 && a.workspaceId.length <= 128
    ? a.workspaceId
    : undefined;
  const startedAt = safeIso(a.lastUserMessageAt ?? a.createdAt);
  const updatedAt = safeIso(a.updatedAt);
  const lastStep = attentionReason === "permission"
    ? "Waiting for permission"
    : status === "running" || status === "initializing"
      ? "Working…"
      : status === "error"
        ? "Error reported"
        : undefined;
  return {
    id: a.id,
    title: cleanText(a.title, 120, "Untitled agent"),
    provider: cleanText(a.provider, 64, "unknown"),
    ...(model ? { model } : {}),
    status,
    ...(typeof a.requiresAttention === "boolean" ? { requiresAttention: a.requiresAttention } : {}),
    ...(attentionReason ? { attentionReason } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(lastStep ? { lastStep } : {}),
  };
}

function summarizeAgents(entries: readonly unknown[]): {
  agents: FleetLiveAgent[];
  runningCount: number;
  waitingCount: number;
} {
  const parsed = entries
    .map(entry => sanitizeLiveAgent(entry as { agent?: Record<string, unknown> }))
    .filter((item): item is FleetLiveAgent => item !== null)
    .sort((a, b) => {
      const pa = (a.attentionReason === "permission" ? 12 : a.requiresAttention ? 6 : 0) + STATUS_PRIORITY[a.status];
      const pb = (b.attentionReason === "permission" ? 12 : b.requiresAttention ? 6 : 0) + STATUS_PRIORITY[b.status];
      if (pa !== pb) return pb - pa;
      return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
    });
  const runningCount = parsed.filter(a => a.status === "running" || a.status === "initializing").length;
  const waitingCount = parsed.filter(a => a.attentionReason === "permission").length;
  return {
    agents: parsed.slice(0, AGENT_LIST_LIMIT),
    runningCount,
    waitingCount,
  };
}

function basename(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const parts = raw.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? cleanText(parts[parts.length - 1], 48) : "";
}

function sanitizeToolDetail(name: string, detail: Record<string, unknown> | undefined): string {
  const tool = cleanText(name, 48, "tool");
  if (!detail) return tool;
  const type = typeof detail.type === "string" ? detail.type : "";
  if (type === "shell" || type === "command") {
    const summary = cleanText(detail.title ?? detail.summary ?? detail.description, 90);
    return summary ? summary : `Run ${tool}`;
  }
  if (type === "edit" || type === "write" || type === "patch") {
    const file = basename(detail.path ?? detail.filePath ?? detail.file);
    return file ? `Edit ${file}` : `Edit file`;
  }
  if (type === "read") {
    const file = basename(detail.path ?? detail.filePath ?? detail.file);
    return file ? `Read ${file}` : `Read file`;
  }
  const file = basename(detail.path ?? detail.filePath ?? detail.file);
  if (file) return `${tool} · ${file}`;
  return tool;
}

export function sanitizeTimelineItem(item: unknown, fallbackId: string, now = Date.now()): TimelineEventEntry | null {
  if (!item || typeof item !== "object") return null;
  const raw = item as Record<string, unknown>;
  const type = typeof raw.type === "string" ? raw.type : "";
  if (type === "tool_call") {
    const callId = typeof raw.callId === "string" && raw.callId.length <= 120 ? raw.callId : fallbackId;
    const name = typeof raw.name === "string" ? raw.name : "tool";
    const status = typeof raw.status === "string" ? raw.status : "";
    const detail = raw.detail && typeof raw.detail === "object" ? raw.detail as Record<string, unknown> : undefined;
    const isEdit = /edit|write|patch/i.test(name) || (detail?.type === "edit" || detail?.type === "write" || detail?.type === "patch");
    const label = sanitizeToolDetail(name, detail);
    if (status === "error" || status === "failed") {
      return { id: callId, kind: "error", label: cleanText(`${label} failed`, 160, "Tool failed"), at: now };
    }
    return { id: callId, kind: isEdit ? "edit" : "tool", label: cleanText(label, 160, "Tool call"), at: now };
  }
  if (type === "assistant_message") {
    const text = cleanText(raw.text, 140);
    if (!text) return null;
    const id = typeof raw.messageId === "string" && raw.messageId.length <= 120 ? raw.messageId : fallbackId;
    return { id, kind: "assistant", label: text, at: now };
  }
  if (type === "error") {
    return { id: fallbackId, kind: "error", label: "Error reported by agent", at: now };
  }
  if (type === "permission") {
    return { id: fallbackId, kind: "permission", label: "Waiting for permission approval", at: now };
  }
  return null;
}

function disposeSafe(target: PaseoApi | undefined) {
  if (!target || typeof target.dispose !== "function") return;
  try {
    void Promise.resolve(target.dispose()).catch(() => {});
  } catch {
    // Ignore disposal errors.
  }
}

export function registerLive(server: PluginServerContext) {
  server.handle(fleetLiveSub, async (_input, { paseo, push, signal }) => {
    const cleanups: Array<() => void> = [];
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch {
          // Ignore teardown errors.
        }
      }
    };
    signal.addEventListener("abort", cleanup, { once: true });

    let directory;
    try {
      directory = await paseo.hosts.list();
    } catch {
      return cleanup;
    }
    if (signal.aborted) {
      cleanup();
      return cleanup;
    }

    const selfId = typeof directory?.self?.serverId === "string" && SERVER_ID_RE.test(directory.self.serverId)
      ? directory.self.serverId
      : null;
    const targets: { serverId: string; isSelf: boolean }[] = [];
    if (selfId) targets.push({ serverId: selfId, isSelf: true });
    for (const host of Array.isArray(directory?.hosts) ? directory.hosts : []) {
      const id = typeof host.serverId === "string" && SERVER_ID_RE.test(host.serverId) ? host.serverId : null;
      if (!id || id === selfId || host.enabled !== true || host.status !== "online") continue;
      if (targets.some(t => t.serverId === id)) continue;
      targets.push({ serverId: id, isSelf: false });
      if (targets.length >= FLEET_HOST_LIMIT) break;
    }

    await Promise.all(targets.map(async ({ serverId, isSelf }) => {
      let remote: PaseoApi | undefined;
      try {
        if (!isSelf && typeof paseo.hosts.client !== "function") {
          await push({ type: "host", serverId, observedAt: Date.now(), unavailable: true, agents: [], runningCount: 0, waitingCount: 0 });
          return;
        }
        const target = isSelf ? paseo : (remote = await paseo.hosts.client(serverId));
        if (remote) cleanups.push(() => disposeSafe(remote));
        if (signal.aborted || closed) return;

        if (!isSelf) {
          const remoteDir = await target.hosts.list();
          const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
            ? remoteDir.self.serverId
            : null;
          if (verifiedId !== serverId) {
            await push({ type: "host", serverId, observedAt: Date.now(), unavailable: true, agents: [], runningCount: 0, waitingCount: 0 });
            return;
          }
        }

        if (typeof target.agents?.list !== "function") {
          await push({ type: "host", serverId, observedAt: Date.now(), unavailable: true, agents: [], runningCount: 0, waitingCount: 0 });
          return;
        }

        let refreshTimer: ReturnType<typeof setTimeout> | undefined;
        let refreshing = false;
        const emitFromEntries = async (entries: readonly unknown[]) => {
          if (closed || signal.aborted) return;
          const summary = summarizeAgents(entries);
          await push({
            type: "host",
            serverId,
            observedAt: Date.now(),
            ...summary,
          });
        };
        const scheduleRefresh = () => {
          if (closed || signal.aborted || refreshTimer) return;
          refreshTimer = setTimeout(() => {
            refreshTimer = undefined;
            if (closed || signal.aborted || refreshing) return;
            refreshing = true;
            void target.agents.list({})
              .then(res => emitFromEntries(res.entries ?? []))
              .catch(() => {})
              .finally(() => { refreshing = false; });
          }, 350);
          refreshTimer.unref?.();
        };
        cleanups.push(() => {
          if (refreshTimer) {
            clearTimeout(refreshTimer);
            refreshTimer = undefined;
          }
        });

        try {
          const subRes = await target.agents.list({ subscribe: {} });
          if (closed || signal.aborted) {
            void subRes.subscription?.release?.().catch(() => {});
            return;
          }
          await emitFromEntries(subRes.entries ?? []);
          if (subRes.subscription && typeof subRes.subscription.subscribe === "function") {
            const unsub = subRes.subscription.subscribe({
              snapshot(snap) {
                const entries = (snap as { value?: { entries?: unknown[] }; entries?: unknown[] })?.value?.entries ??
                  (snap as { entries?: unknown[] })?.entries;
                if (Array.isArray(entries)) void emitFromEntries(entries);
              },
              update() {
                scheduleRefresh();
              },
              error() {
                if (!closed && !signal.aborted) {
                  void push({ type: "host", serverId, observedAt: Date.now(), unavailable: true, agents: [], runningCount: 0, waitingCount: 0 });
                }
              },
            });
            cleanups.push(() => {
              unsub();
              void subRes.subscription?.release?.().catch(() => {});
            });
          }
        } catch {
          // Graceful one-shot fallback if live subscribe isn't supported on this host version.
          const once = await target.agents.list({});
          await emitFromEntries(once.entries ?? []);
        }
      } catch {
        if (!closed && !signal.aborted) {
          await push({ type: "host", serverId, observedAt: Date.now(), unavailable: true, agents: [], runningCount: 0, waitingCount: 0 });
        }
      }
    }));

    return cleanup;
  });

  server.handle(agentStreamSub, async ({ serverId, agentId }, { paseo, push, signal }) => {
    let remote: PaseoApi | undefined;
    let unsubTimeline: (() => void) | undefined;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      try {
        unsubTimeline?.();
      } catch {
        // Ignore teardown errors.
      }
      disposeSafe(remote);
    };
    signal.addEventListener("abort", cleanup, { once: true });

    let directory;
    try {
      directory = await paseo.hosts.list();
    } catch {
      await push({ type: "reset", serverId, agentId, entries: [], unavailable: true });
      return cleanup;
    }

    const selfId = typeof directory?.self?.serverId === "string" && SERVER_ID_RE.test(directory.self.serverId)
      ? directory.self.serverId
      : null;
    const isSelf = selfId === serverId;
    if (!isSelf && typeof paseo.hosts.client !== "function") {
      await push({ type: "reset", serverId, agentId, entries: [], unavailable: true });
      return cleanup;
    }

    try {
      const target = isSelf ? paseo : (remote = await paseo.hosts.client(serverId));
      if (closed || signal.aborted) {
        cleanup();
        return cleanup;
      }
      if (!isSelf) {
        const remoteDir = await target.hosts.list();
        const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
          ? remoteDir.self.serverId
          : null;
        if (verifiedId !== serverId) {
          await push({ type: "reset", serverId, agentId, entries: [], unavailable: true });
          cleanup();
          return cleanup;
        }
      }

      const handle = target.agents.ref(agentId);
      const sendTail = async () => {
        if (closed || signal.aborted || typeof handle.timeline?.refetch !== "function") return;
        const page = await handle.timeline.refetch({ direction: "tail", limit: TAIL_LIMIT });
        const entries: TimelineEventEntry[] = [];
        for (const [idx, row] of (page.entries ?? []).entries()) {
          const parsed = sanitizeTimelineItem(row.item, `tail-${idx}`, Date.now());
          if (parsed) entries.push(parsed);
        }
        const snap = handle.current();
        const rawUsage = snap?.lastUsage;
        const usage = rawUsage && typeof rawUsage === "object"
          ? {
              ...(typeof rawUsage.inputTokens === "number" && Number.isFinite(rawUsage.inputTokens) && rawUsage.inputTokens >= 0
                ? { inputTokens: Math.round(rawUsage.inputTokens) }
                : {}),
              ...(typeof rawUsage.outputTokens === "number" && Number.isFinite(rawUsage.outputTokens) && rawUsage.outputTokens >= 0
                ? { outputTokens: Math.round(rawUsage.outputTokens) }
                : {}),
            }
          : undefined;
        await push({
          type: "reset",
          serverId,
          agentId,
          entries: entries.slice(-TAIL_LIMIT),
          ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
        });
      };

      await sendTail();
      if (closed || signal.aborted) {
        cleanup();
        return cleanup;
      }

      if (typeof handle.timeline?.subscribe === "function") {
        let seq = 0;
        const sub = handle.timeline.subscribe(packet => {
          if (closed || signal.aborted) return;
          const ev = (packet as { event?: Record<string, unknown> })?.event;
          if (!ev || typeof ev.type !== "string") return;
          if (ev.type === "replacement" || ev.type === "subscription_restored" || ev.type === "rewind") {
            void sendTail().catch(() => {});
            return;
          }
          if (ev.type === "timeline") {
            const parsed = sanitizeTimelineItem(ev.item, `live-${++seq}`, Date.now());
            if (parsed) {
              void push({ type: "append", serverId, agentId, entry: parsed }).catch(() => {});
            }
            return;
          }
          if (ev.type === "permission_requested") {
            void push({
              type: "append",
              serverId,
              agentId,
              entry: { id: `perm-${++seq}`, kind: "permission", label: "Waiting for permission approval", at: Date.now() },
            }).catch(() => {});
          }
        });
        unsubTimeline = typeof sub === "function" ? sub : undefined;
      }
    } catch {
      if (!closed && !signal.aborted) {
        await push({ type: "reset", serverId, agentId, entries: [], unavailable: true });
      }
    }
    return cleanup;
  });
}
