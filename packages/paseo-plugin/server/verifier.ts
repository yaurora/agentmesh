import { delimiter, isAbsolute } from "node:path";
import {
  boundedText, MeshError, type AnchorVerifierHost, type VerificationCheck, type VerificationCheckResult,
  type VerificationRun,
} from "@agentmesh/core";
import { execCommand } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { AnchorActiveVerification } from "../shared/anchor";
import { isAllowedVerificationBinaryName } from "../shared/settings";
import { gitIsolated, mapBounded, prepareIsolatedAnchorWorktree } from "./anchor-worktree";
import type { registerBridge } from "./bridge";
import { CLASS_A_SCRUBBED_ENV, isolatedGitConfigVars } from "./runtime";

type Runtime = ReturnType<typeof registerBridge>;
type WorktreeRecord = {
  cwd: string;
  workspaceId?: string;
  projectId: string;
  worktreeRoot: string;
};

const MAX_EVIDENCE_BYTES = 64 * 1024;
const MAX_SUMMARY_CHARS = 2_048;
const MAX_COMMAND_BUFFER_BYTES = 256 * 1024;
const POLL_AGENT_INTERVAL_MS = 250;

const reviewVerdictSchema = z.strictObject({
  passed: z.boolean(),
  summary: z.string().trim().min(1).max(MAX_SUMMARY_CHARS),
  repairHint: z.string().trim().min(1).max(MAX_SUMMARY_CHARS).optional(),
});

function boundedSummary(text: string, fallback = "Completed.") {
  const trimmed = text.trim() || fallback;
  const cleaned = boundedText(trimmed, MAX_SUMMARY_CHARS).text.trim().slice(0, MAX_SUMMARY_CHARS);
  return cleaned || fallback;
}

function readStreamText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function clampExitCode(code: unknown): number {
  if (typeof code !== "number" || !Number.isSafeInteger(code)) return -1;
  return code >= -1 && code <= 255 ? code : -1;
}

function isAllowedBinary(binary: string, allowed: ReadonlySet<string>) {
  return isAllowedVerificationBinaryName(binary) && allowed.has(binary);
}

function sanitizedAbsolutePath(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined;
  const segments = rawPath.split(delimiter).filter(dir => dir.length > 0 && isAbsolute(dir));
  return segments.length > 0 ? segments.join(delimiter) : undefined;
}

function commandEnv(): NodeJS.ProcessEnv {
  const safePath = sanitizedAbsolutePath(process.env.PATH);
  return {
    ...(safePath !== undefined ? { PATH: safePath } : {}),
    ...(process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}),
    ...CLASS_A_SCRUBBED_ENV,
    ...isolatedGitConfigVars(),
    CI: "true",
  };
}

async function verifyCleanWorktree(cwd: string, expectedHeadSha: string): Promise<boolean> {
  try {
    const [head, status] = await Promise.all([
      gitIsolated(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]),
      gitIsolated(cwd, ["status", "--porcelain", "--untracked-files=all"]),
    ]);
    return head.trim() === expectedHeadSha && status === "";
  } catch {
    return false;
  }
}

function parseReviewJson(raw: string | undefined) {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    const parsed = reviewVerdictSchema.safeParse(JSON.parse(candidate));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function buildReviewPrompt(input: {
  objective: string;
  acceptanceCriteria: readonly string[];
  criterion: string;
  writeScope: readonly string[];
  headSha: string;
}) {
  const criteria = input.acceptanceCriteria.map((item, i) => `${i + 1}. ${item}`).join("\n");
  return [
    "You are an independent read-only verification reviewer inspecting a detached git worktree at commit " + input.headSha + ".",
    "Do NOT modify, create, or delete any files, and do NOT run git write commands.",
    `Goal: ${input.objective}`,
    criteria ? `Goal Acceptance Criteria:\n${criteria}` : "",
    `Check Criterion:\n${input.criterion}`,
    `Task Write Scope: ${input.writeScope.join(", ") || "(none)"}`,
    'Respond with ONLY a single JSON object (no surrounding prose) matching: {"passed": boolean, "summary": string, "repairHint"?: string}.',
  ].filter(Boolean).join("\n\n");
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new MeshError("UNREADY", "Verification aborted.", 503));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new MeshError("UNREADY", "Verification aborted.", 503));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms).unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createAnchorVerifierHost(deps: {
  runtime: Runtime;
  anchorPeerId: string;
  anchorPublicKey: string;
  workerPeerId: string;
  repoMap: Record<string, string>;
  allowedVerificationBinaries: readonly string[];
  now?: () => number;
  onActiveChange?: () => void;
}): AnchorVerifierHost & { activeVerifications(): AnchorActiveVerification[] } {
  const now = deps.now ?? Date.now;
  const allowedBinaries = new Set(deps.allowedVerificationBinaries.filter(isAllowedVerificationBinaryName));
  const worktrees = new Map<string, WorktreeRecord>();
  const running = new Map<string, AnchorActiveVerification>();
  const activeAgents = new Map<string, string>();

  function activeVerifications(): AnchorActiveVerification[] {
    return [...running.values()].slice(0, 64).map(entry => ({ ...entry }));
  }

  async function stopVerification(attemptId: string) {
    const agentId = activeAgents.get(attemptId);
    if (!agentId) return;
    activeAgents.delete(attemptId);
    await deps.runtime.host.cancelAgent(agentId, { archive: true }).catch(() => {});
  }

  return {
    activeVerifications,

    async prepareWorktree({ attemptId, repoId, baseCommit, resumeBundle }) {
      const prepared = await prepareIsolatedAnchorWorktree({
        runtime: deps.runtime,
        repoId,
        baseCommit,
        attemptId,
        repoMap: deps.repoMap,
        ...(resumeBundle ? { resumeBundle } : {}),
      });
      mapBounded(worktrees, attemptId, {
        cwd: prepared.cwd,
        ...(prepared.workspaceId !== undefined ? { workspaceId: prepared.workspaceId } : {}),
        projectId: prepared.projectId,
        worktreeRoot: prepared.worktreeRoot,
      });
      return {
        cwd: prepared.cwd,
        ...(prepared.workspaceId !== undefined ? { workspaceId: prepared.workspaceId } : {}),
        headSha: prepared.headSha,
      };
    },

    async runVerification(input): Promise<VerificationRun> {
      const { goal, task, attempt, cwd, workspaceId, headSha, signal } = input;
      const entry = worktrees.get(attempt.attemptId);
      if (!entry || entry.cwd !== cwd || !(await verifyCleanWorktree(cwd, headSha))) {
        throw new MeshError("FORBIDDEN", "Verifier worktree precondition failed.", 403);
      }

      const activeEntry: AnchorActiveVerification = {
        attemptId: attempt.attemptId,
        taskId: task.taskId,
        goalId: goal.goalId,
        epoch: attempt.epoch,
        get leaseExpiresAt() { return input.leaseToken.expiresAt; },
        candidateHeadSha: task.candidateHeadSha ?? headSha,
        independence: attempt.independence ?? "same_peer_fresh_worktree",
      };
      mapBounded(running, attempt.attemptId, activeEntry, 64);
      deps.onActiveChange?.();

      try {
        const policy = goal.verification;
        const executor = policy?.executor ?? "hybrid";
        const configuredChecks = policy?.checks ?? [];
        if (configuredChecks.length === 0 && executor === "command_only") {
          return {
            passed: false,
            summary: "No verification commands configured for command_only policy.",
            repairHint: "Configure at least one verification command in goal.verification.checks.",
            checks: [],
          };
        }

        const checks: VerificationCheck[] = configuredChecks.length > 0
          ? configuredChecks
          : [{
              id: "acceptance-review",
              label: "Acceptance criteria review",
              kind: "agent_review",
              criterion: (goal.acceptanceCriteria.join("\n") || goal.objective).slice(0, 1024),
              required: true,
              timeoutMs: 120_000,
            }];

        const results: VerificationCheckResult[] = [];
        const evidence: { text: string; checkId?: string }[] = [];
        const hints: string[] = [];
        let worktreeTainted = false;

        for (const check of checks) {
          if (signal.aborted) {
            throw new MeshError("UNREADY", "Verification aborted.", 503);
          }

          if (check.kind === "command") {
            const cmd = check.argv?.[0];
            if (!cmd || !check.argv || !isAllowedBinary(cmd, allowedBinaries)) {
              results.push({
                id: check.id,
                label: check.label,
                kind: "command",
                status: "error",
                summary: "Verification binary is not allowed by worker policy.",
              });
              hints.push(`${check.id}: disallowed verification binary.`);
              continue;
            }

            const effectiveTimeoutMs = check.timeoutMs;
            const combined = new AbortController();
            let timedOutFlag = false;
            const onOuterAbort = () => combined.abort();
            signal.addEventListener("abort", onOuterAbort, { once: true });
            const timer = setTimeout(() => {
              timedOutFlag = true;
              combined.abort();
            }, effectiveTimeoutMs).unref();

            let status: VerificationCheckResult["status"] = "passed";
            let exitCode: number | undefined = 0;
            let rawOutput = "";
            let checkSummary = "Passed.";

            try {
              const res = await execCommand(cmd, check.argv.slice(1), {
                cwd,
                env: commandEnv(),
                shell: false,
                timeout: effectiveTimeoutMs,
                maxBuffer: MAX_COMMAND_BUFFER_BYTES,
                signal: combined.signal,
              });
              rawOutput = [res.stdout, res.stderr].filter(Boolean).join("\n");
              checkSummary = boundedSummary(rawOutput, "Passed.");
            } catch (error) {
              if (signal.aborted) throw error;
              const err = error as NodeJS.ErrnoException & {
                killed?: boolean;
                stdout?: string | Buffer;
                stderr?: string | Buffer;
              };
              rawOutput = [readStreamText(err.stdout), readStreamText(err.stderr)].filter(Boolean).join("\n");
              const timedOut = timedOutFlag || err.killed === true;
              if (timedOut) {
                status = "error";
                exitCode = -1;
                checkSummary = boundedSummary(rawOutput ? `Verification command timed out.\n${rawOutput}` : "Verification command timed out.", "Verification command timed out.");
              } else if (typeof err.code === "number") {
                status = "failed";
                exitCode = clampExitCode(err.code);
                checkSummary = boundedSummary(rawOutput, `Command exited with code ${exitCode}.`);
              } else {
                status = "error";
                exitCode = -1;
                const codeLabel = typeof err.code === "string" ? err.code : "EXEC_ERROR";
                checkSummary = boundedSummary(rawOutput ? `Command execution error (${codeLabel}).\n${rawOutput}` : `Command execution error (${codeLabel}).`, "Command execution error.");
              }
            } finally {
              clearTimeout(timer);
              signal.removeEventListener("abort", onOuterAbort);
            }

            if (!(await verifyCleanWorktree(cwd, headSha))) {
              status = "error";
              checkSummary = "Verification command modified worktree or HEAD.";
              worktreeTainted = true;
            }

            const boundedEvidence = rawOutput ? boundedText(rawOutput, MAX_EVIDENCE_BYTES).text : "";
            if (boundedEvidence.length > 0 && evidence.length < 64) {
              evidence.push({ checkId: check.id, text: boundedEvidence });
            }

            results.push({
              id: check.id,
              label: check.label,
              kind: "command",
              status,
              ...(exitCode !== undefined ? { exitCode } : {}),
              summary: checkSummary,
            });
            if (status !== "passed") hints.push(`${check.id}: ${checkSummary}`);
            if (worktreeTainted) break;
            continue;
          }

          // kind === "agent_review"
          if (!workspaceId) {
            results.push({
              id: check.id,
              label: check.label,
              kind: "agent_review",
              status: "error",
              summary: "Verification review requires an isolated Paseo workspace.",
            });
            hints.push(`${check.id}: missing isolated workspace.`);
            continue;
          }

          const prompt = buildReviewPrompt({
            objective: goal.objective,
            acceptanceCriteria: goal.acceptanceCriteria,
            criterion: check.criterion ?? goal.objective,
            writeScope: task.writeScope,
            headSha,
          });
          if (signal.aborted) throw new MeshError("EPOCH_FENCED", "Verification stopped.", 409);
          const { agentId } = await deps.runtime.host.spawnAnchorVerifierAgent({
            workspaceId,
            cwd,
            title: "Verify task " + task.taskId.slice(0, 8),
            prompt,
            leaseToken: input.leaseToken,
            anchorPeerId: deps.anchorPeerId,
            anchorPublicKey: deps.anchorPublicKey,
            workerPeerId: deps.workerPeerId,
            projectId: entry.projectId,
            worktreeRoot: entry.worktreeRoot,
          });
          activeAgents.set(attempt.attemptId, agentId);

          let status: VerificationCheckResult["status"] = "error";
          let checkSummary = "Verification agent did not produce a verdict.";
          let agentReply = "";
          let agentHint: string | undefined;

          try {
            const effectiveTimeoutMs = check.timeoutMs;
            const deadline = now() + effectiveTimeoutMs;
            for (;;) {
              if (signal.aborted) {
                throw new MeshError("UNREADY", "Verification aborted.", 503);
              }
              const polled = await deps.runtime.host.getAgentStatus(agentId);
              if (polled.state === "idle") {
                agentReply = polled.summary ?? "";
                const verdict = parseReviewJson(polled.summary);
                if (!verdict) {
                  status = "error";
                  checkSummary = "Verification agent did not return a valid JSON verdict.";
                } else {
                  status = verdict.passed ? "passed" : "failed";
                  checkSummary = boundedSummary(verdict.summary, verdict.passed ? "Passed." : "Failed.");
                  agentHint = verdict.repairHint;
                }
                break;
              }
              if (polled.state === "failed" || polled.state === "closed") {
                status = "error";
                checkSummary = "Verification agent exited before returning a verdict.";
                break;
              }
              const remaining = deadline - now();
              if (remaining <= 0) {
                status = "error";
                checkSummary = "Verification review timed out.";
                break;
              }
              await delay(Math.min(POLL_AGENT_INTERVAL_MS, remaining), signal);
            }
          } catch (error) {
            if (signal.aborted) throw error;
            status = "error";
            checkSummary = "Verification review agent failed to report status.";
          } finally {
            activeAgents.delete(attempt.attemptId);
            await deps.runtime.host.cancelAgent(agentId, { archive: true }).catch(() => {});
          }

          if (!(await verifyCleanWorktree(cwd, headSha))) {
            status = "error";
            checkSummary = "Verification review agent modified worktree or HEAD.";
            worktreeTainted = true;
          }

          const boundedEvidence = agentReply ? boundedText(agentReply, MAX_EVIDENCE_BYTES).text : "";
          if (boundedEvidence.length > 0 && evidence.length < 64) {
            evidence.push({ checkId: check.id, text: boundedEvidence });
          }

          results.push({
            id: check.id,
            label: check.label,
            kind: "agent_review",
            status,
            summary: checkSummary,
          });
          if (status !== "passed") {
            hints.push(agentHint ? `${check.id}: ${agentHint}` : `${check.id}: ${checkSummary}`);
          }
          if (worktreeTainted) break;
        }

        const resultById = new Map(results.map(r => [r.id, r]));
        const passed = !worktreeTainted && results.length > 0 &&
          checks.every(c => c.required === false || resultById.get(c.id)?.status === "passed");

        const failedChecks = results.filter(r => r.status !== "passed");
        const summary = passed
          ? boundedSummary(
              results.length === 1 ? results[0]!.summary : `All ${results.length} verification checks passed.`,
              "Verification passed.",
            )
          : boundedSummary(
              failedChecks.length
                ? `Verification failed (${failedChecks.map(r => `${r.id}: ${r.summary}`).join("; ")}).`
                : "Verification failed.",
              "Verification failed.",
            );
        const repairHint = !passed && hints.length ? boundedSummary(hints.join("\n"), "Fix the failed verification checks.") : undefined;

        return {
          passed,
          summary,
          ...(repairHint ? { repairHint } : {}),
          checks: results,
          ...(evidence.length ? { evidence } : {}),
        };
      } finally {
        running.delete(attempt.attemptId);
        deps.onActiveChange?.();
      }
    },

    async stopVerification(attemptId) {
      await stopVerification(attemptId);
    },

    async cleanupWorktree({ cwd, workspaceId, attemptId }) {
      await stopVerification(attemptId);
      const entry = worktrees.get(attemptId);
      worktrees.delete(attemptId);
      running.delete(attemptId);
      deps.onActiveChange?.();
      if (entry) {
        await deps.runtime.host.archiveAnchorWorktree({
          ...(workspaceId !== undefined ? { workspaceId } : entry.workspaceId !== undefined ? { workspaceId: entry.workspaceId } : {}),
          cwd: entry.cwd || cwd,
          projectId: entry.projectId,
          attemptId,
        }).catch(() => {});
      }
    },
  };
}
