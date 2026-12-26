import { randomBytes } from "node:crypto";
import {
  DEFAULT_MAX_BUNDLE_BYTES,
  DEFAULT_REPO_CACHE_MAX_BYTES,
  SERVER_ID_RE,
  checkTargetRoute,
  computeRepoKey,
  resolveTargetProject,
  sanitizeRepoFolderName,
  sanitizeRepoSlug,
  type DispatchErrorCode,
  type HostRoutingPolicy,
  type PaseoProjectSummary,
  type RepoProvisionMode,
  type RepoProvisionOptions,
  type RepoProvisionStrategy,
} from "@agentmesh/core";
import type { PaseoApi } from "@getpaseo/client";
import type { BlockStore } from "./blocks";
import { readCapabilities, readLocalPaseoDirectory } from "./paseo-nodes";
import { runRepoWorkerOp, type RepoWorkerResult } from "./repo-provision-worker";
import type { TransferService } from "./transfer";

export type RepoProvisionPrepareResult =
  | {
      ok: true;
      mode: "managed_cache";
      repoKey: string;
      targetSha: string;
      originUrl?: string;
      strategy: RepoProvisionStrategy;
      registeredAsProject: false;
    }
  | {
      ok: true;
      mode: "registered_worktree";
      targetPath: string;
      targetSha: string;
      strategy: RepoProvisionStrategy;
      registeredAsProject: true;
    }
  | {
      ok: false;
      errorCode: DispatchErrorCode;
      reason: string;
    };

export interface RepoProvisioner {
  prepareTarget(params: {
    paseo: PaseoApi;
    target: PaseoApi;
    targetServerId: string;
    targetIsSelf: boolean;
    project: string;
    provisionRepo: Exclude<RepoProvisionMode, "never">;
    provisionOptions?: RepoProvisionOptions;
    targetHostPolicy?: HostRoutingPolicy;
  }): Promise<RepoProvisionPrepareResult>;
  checkoutManagedWorkspace(params: {
    target: PaseoApi;
    targetIsSelf: boolean;
    repoKey: string;
    workspaceDir: string;
    targetSha: string;
    attemptSlug: string;
    originUrl?: string;
  }): Promise<{ ok: true } | { ok: false; errorCode: "REPO_PROVISION_FAILED"; reason: string }>;
}

interface LandParams {
  target: PaseoApi;
  targetIsSelf: boolean;
  registerAsProject: boolean;
  mode: "bundle" | "clone";
  strategy: RepoProvisionStrategy;
  repoKey: string;
  repoName: string;
  repoFolderName: string;
  reposRoot?: string;
  targetSha: string;
  originUrl?: string;
  originIdentity?: string;
  rootCommitSha?: string;
  stagingRelPath?: string;
}

function asProvisionErrorCode(raw: string | undefined): DispatchErrorCode {
  if (
    raw === "REPO_SOURCE_NOT_FOUND" ||
    raw === "REPO_BUNDLE_TOO_LARGE" ||
    raw === "REPO_PATH_CONFLICT" ||
    raw === "REPO_PROVISION_FAILED"
  ) {
    return raw;
  }
  return "REPO_PROVISION_FAILED";
}

function failProv(errorCode: DispatchErrorCode, reason: string): Extract<RepoProvisionPrepareResult, { ok: false }> {
  return { ok: false, errorCode, reason };
}

function disposeSafe(handle: PaseoApi | undefined): void {
  if (!handle || typeof handle.dispose !== "function") return;
  try {
    void Promise.resolve(handle.dispose()).catch(() => {});
  } catch {
    // Ignore disposal errors.
  }
}

function repoIdentitiesConflict(
  targetTips: RepoWorkerResult,
  sourceOriginIdentity: string | undefined,
  sourceRootCommitSha: string | undefined,
): boolean {
  if (!targetTips.exists) return false;
  if (!targetTips.isGit) return true;
  if (targetTips.originIdentity && sourceOriginIdentity) {
    return targetTips.originIdentity.toLowerCase() !== sourceOriginIdentity.toLowerCase();
  }
  if (targetTips.rootCommitSha && sourceRootCommitSha) {
    return targetTips.rootCommitSha.toLowerCase() !== sourceRootCommitSha.toLowerCase();
  }
  return true;
}

function checkExistingRegisteredTargetConflict(
  targetTips: RepoWorkerResult,
  sourceOriginIdentity: string | undefined,
  sourceRootCommitSha: string | undefined,
): Extract<RepoProvisionPrepareResult, { ok: false }> | null {
  if (!targetTips.exists) return null;
  if (targetTips.isSymlink) {
    return failProv("REPO_PATH_CONFLICT", "Target reposRoot path is a symbolic link and cannot be overwritten.");
  }
  if (!targetTips.isGit) {
    return failProv("REPO_PATH_CONFLICT", "Target reposRoot path already exists and is not a git repository.");
  }
  if (targetTips.isDirty) {
    return failProv("REPO_PATH_CONFLICT", "Target reposRoot repository has uncommitted local changes.");
  }
  if (repoIdentitiesConflict(targetTips, sourceOriginIdentity, sourceRootCommitSha)) {
    return failProv("REPO_PATH_CONFLICT", "Target reposRoot path already exists and belongs to a different repository.");
  }
  return null;
}

async function openVerifiedSourceRemote(
  paseo: PaseoApi,
  directory: Awaited<ReturnType<typeof readLocalPaseoDirectory>>,
  sourceServerId: string,
): Promise<{ ok: true; remote: PaseoApi } | { ok: false; errorCode: DispatchErrorCode; reason: string }> {
  const node = directory.nodes.find(n => n.serverId === sourceServerId);
  const route = checkTargetRoute({ selfServerId: directory.self.serverId, targetServerId: sourceServerId, node });
  if (!route.ok) return failProv("REPO_SOURCE_NOT_FOUND", "Source repository host is offline or unavailable.");
  let remote: PaseoApi | undefined;
  try {
    remote = await paseo.hosts.client(sourceServerId);
    const dir = await remote.hosts.list();
    const verified = typeof dir?.self?.serverId === "string" && SERVER_ID_RE.test(dir.self.serverId) ? dir.self.serverId : null;
    if (verified !== sourceServerId) {
      disposeSafe(remote);
      return failProv("NODE_IDENTITY_MISMATCH", "Source host identity did not match requested sourceServerId.");
    }
    return { ok: true, remote };
  } catch {
    disposeSafe(remote);
    return failProv("REPO_SOURCE_NOT_FOUND", "Could not connect to source repository host.");
  }
}

async function resolveSourceRepoHandle(
  paseo: PaseoApi,
  project: string,
  explicitSourceServerId: string | undefined,
): Promise<
  | {
      ok: true;
      sourceServerId: string;
      sourceIsSelf: boolean;
      sourceHandle: PaseoApi;
      remoteToDispose?: PaseoApi;
      sourceProject: PaseoProjectSummary;
    }
  | { ok: false; errorCode: DispatchErrorCode; reason: string }
> {
  let directory;
  try {
    directory = await readLocalPaseoDirectory(paseo);
  } catch {
    return failProv("NODE_OFFLINE", "Paseo host directory unavailable.");
  }
  const selfServerId = directory.self.serverId;
  if (!selfServerId) return failProv("REPO_SOURCE_NOT_FOUND", "Local Paseo server ID unavailable.");
  const sourceServerId = explicitSourceServerId ?? selfServerId;
  const sourceIsSelf = sourceServerId === selfServerId;
  let remote: PaseoApi | undefined;

  if (!sourceIsSelf) {
    const opened = await openVerifiedSourceRemote(paseo, directory, sourceServerId);
    if (!opened.ok) return opened;
    remote = opened.remote;
  }

  const sourceHandle = sourceIsSelf ? paseo : remote!;
  try {
    const caps = await readCapabilities(sourceHandle, sourceIsSelf, () => false);
    const resolved = resolveTargetProject(project, caps.projects ?? []);
    if (!resolved.ok || resolved.project.kind !== "git") {
      disposeSafe(remote);
      const msg = resolved.ok
        ? "Source project is not a git repository; repo provisioning supports git projects only."
        : "Source host does not have a unique matching project for provisioning.";
      return failProv("REPO_SOURCE_NOT_FOUND", msg);
    }
    return { ok: true, sourceServerId, sourceIsSelf, sourceHandle, remoteToDispose: remote, sourceProject: resolved.project };
  } catch {
    disposeSafe(remote);
    return failProv("REPO_SOURCE_NOT_FOUND", "Failed to inspect source repository host capabilities.");
  }
}

async function landBareCacheOnTarget(
  params: LandParams,
  workerOpts: { pollIntervalMs?: number },
): Promise<RepoProvisionPrepareResult> {
  const res = await runRepoWorkerOp(params.target, params.targetIsSelf, {
    op: "prepare_bare_cache",
    mode: params.mode,
    repoKey: params.repoKey,
    repoName: params.repoName,
    targetSha: params.targetSha,
    ...(params.stagingRelPath ? { stagingRelPath: params.stagingRelPath } : {}),
    ...(params.mode === "clone" && params.originUrl ? { cloneUrl: params.originUrl } : {}),
    cacheMaxBytes: DEFAULT_REPO_CACHE_MAX_BYTES,
  }, workerOpts);
  if (!res.ok) return failProv(asProvisionErrorCode(res.code), res.reason ?? "Failed to prepare bare repository cache.");
  return {
    ok: true,
    mode: "managed_cache",
    repoKey: params.repoKey,
    targetSha: params.targetSha,
    ...(params.originUrl ? { originUrl: params.originUrl } : {}),
    strategy: params.strategy,
    registeredAsProject: false,
  };
}

async function landRegisteredRepoOnTarget(
  params: LandParams,
  allowFile: boolean,
  workerOpts: { pollIntervalMs?: number },
): Promise<RepoProvisionPrepareResult> {
  const res = await runRepoWorkerOp(params.target, params.targetIsSelf, {
    op: "prepare_registered_repo",
    mode: params.mode,
    ...(params.reposRoot ? { reposRoot: params.reposRoot } : {}),
    repoFolderName: params.repoFolderName,
    targetSha: params.targetSha,
    ...(params.originIdentity ? { sourceOriginIdentity: params.originIdentity } : {}),
    ...(params.rootCommitSha ? { sourceRootCommitSha: params.rootCommitSha } : {}),
    ...(params.stagingRelPath ? { stagingRelPath: params.stagingRelPath } : {}),
    ...(params.mode === "clone" && params.originUrl ? { cloneUrl: params.originUrl } : {}),
    ...(params.originUrl ? { originUrl: params.originUrl } : {}),
    allowFileRemote: allowFile,
  }, workerOpts);
  if (!res.ok || !res.targetPath) {
    return failProv(asProvisionErrorCode(res.code), res.reason ?? "Failed to prepare registered repository.");
  }
  return {
    ok: true,
    mode: "registered_worktree",
    targetPath: res.targetPath,
    targetSha: params.targetSha,
    strategy: params.strategy,
    registeredAsProject: true,
  };
}

async function checkTargetNotBlocked(
  blocks: BlockStore,
  targetServerId: string,
  refs: readonly string[],
): Promise<Extract<RepoProvisionPrepareResult, { ok: false }> | null> {
  try {
    if (await blocks.isBlocked(targetServerId, refs)) {
      return failProv("PROJECT_BLOCKED", "This project is blocked for plugin-initiated dispatch on the target host (host-level-guardrail).");
    }
    return null;
  } catch {
    return failProv("DISPATCH_CONFIG_INVALID", "Local blocklist configuration is invalid or unreadable.");
  }
}

export function createRepoProvisioner(deps: {
  blocks: BlockStore;
  transfer?: TransferService;
  allowFileRemoteForTests?: boolean;
  workerPollIntervalMs?: number;
}): RepoProvisioner {
  const workerOpts = { pollIntervalMs: deps.workerPollIntervalMs };
  const allowFile = deps.allowFileRemoteForTests === true;

  function landOnTarget(params: LandParams): Promise<RepoProvisionPrepareResult> {
    return params.registerAsProject
      ? landRegisteredRepoOnTarget(params, allowFile, workerOpts)
      : landBareCacheOnTarget(params, workerOpts);
  }

  async function transferBundleFile(params: {
    paseo: PaseoApi;
    sourceHandle: PaseoApi;
    sourceIsSelf: boolean;
    sourceServerId: string;
    targetHandle: PaseoApi;
    targetIsSelf: boolean;
    targetServerId: string;
    stagingRelPath: string;
  }): Promise<{ ok: true } | Extract<RepoProvisionPrepareResult, { ok: false }>> {
    if (!deps.transfer) {
      await runRepoWorkerOp(params.sourceHandle, params.sourceIsSelf, { op: "cleanup_staging", stagingRelPath: params.stagingRelPath }, workerOpts);
      return failProv("REPO_PROVISION_FAILED", "Mesh file transfer service unavailable for git bundle provisioning.");
    }
    try {
      const xfer = await deps.transfer.start({
        idempotencyKey: `rp-${randomBytes(8).toString("hex")}`,
        source: { serverId: params.sourceServerId, scope: "inbox", relativePath: params.stagingRelPath },
        destination: { serverId: params.targetServerId, scope: "inbox", relativePath: params.stagingRelPath },
        overwrite: true,
        waitForCompletion: true,
        waitTimeoutMs: 120_000,
      }, params.paseo);
      if (!xfer.ok || !xfer.completed || xfer.receipt.state !== "completed") {
        await runRepoWorkerOp(params.targetHandle, params.targetIsSelf, { op: "cleanup_staging", stagingRelPath: params.stagingRelPath }, workerOpts).catch(() => {});
        const msg = xfer.ok ? "Bundle transfer did not complete in time." : xfer.reason;
        return failProv("REPO_PROVISION_FAILED", `Bundle transfer failed: ${msg}`);
      }
      return { ok: true };
    } finally {
      await runRepoWorkerOp(params.sourceHandle, params.sourceIsSelf, { op: "cleanup_staging", stagingRelPath: params.stagingRelPath }, workerOpts);
    }
  }

  async function executeBundlePipeline(params: {
    paseo: PaseoApi;
    sourceHandle: PaseoApi;
    sourceIsSelf: boolean;
    sourceServerId: string;
    sourceRootPath: string;
    targetServerId: string;
    provisionRepo: "bundle" | "auto";
    maxBundleBytes: number;
    knownTips: string[];
    landBase: Omit<LandParams, "mode" | "strategy" | "stagingRelPath">;
  }): Promise<RepoProvisionPrepareResult> {
    const stagingRelPath = `repo-staging/${randomBytes(8).toString("hex")}.bundle`;
    const bundleRes = await runRepoWorkerOp(params.sourceHandle, params.sourceIsSelf, {
      op: "create_bundle",
      rootPath: params.sourceRootPath,
      targetSha: params.landBase.targetSha,
      knownTips: params.knownTips,
      maxBundleBytes: params.maxBundleBytes,
      stagingRelPath,
    }, workerOpts);

    if (!bundleRes.ok) {
      if (bundleRes.code === "REPO_BUNDLE_TOO_LARGE" && params.provisionRepo === "auto" && params.landBase.originUrl) {
        return landOnTarget({ ...params.landBase, mode: "clone", strategy: "clone" });
      }
      return failProv(asProvisionErrorCode(bundleRes.code), bundleRes.reason ?? "Bundle creation failed.");
    }
    if (bundleRes.alreadyUpToDate) {
      return landOnTarget({ ...params.landBase, mode: "bundle", strategy: "bundle-incremental" });
    }
    const transferred = await transferBundleFile({
      paseo: params.paseo,
      sourceHandle: params.sourceHandle,
      sourceIsSelf: params.sourceIsSelf,
      sourceServerId: params.sourceServerId,
      targetHandle: params.landBase.target,
      targetIsSelf: params.landBase.targetIsSelf,
      targetServerId: params.targetServerId,
      stagingRelPath,
    });
    if (!transferred.ok) return transferred;
    return landOnTarget({
      ...params.landBase,
      mode: "bundle",
      strategy: bundleRes.incremental ? "bundle-incremental" : "bundle",
      stagingRelPath,
    });
  }

  async function inspectSourceMetadata(
    params: Parameters<RepoProvisioner["prepareTarget"]>[0],
    src: Extract<Awaited<ReturnType<typeof resolveSourceRepoHandle>>, { ok: true }>,
  ) {
    const inspected = await runRepoWorkerOp(src.sourceHandle, src.sourceIsSelf, {
      op: "inspect_source",
      rootPath: src.sourceProject.rootPath,
      ...(params.provisionOptions?.ref ? { ref: params.provisionOptions.ref } : {}),
      allowFileRemote: allowFile,
    }, workerOpts);
    if (!inspected.ok || !inspected.targetSha) {
      return failProv(asProvisionErrorCode(inspected.code), inspected.reason ?? "Failed to inspect source repository.");
    }
    const identitySeed = inspected.originIdentity ?? `${src.sourceServerId}:${src.sourceProject.projectId}:${inspected.rootCommitSha ?? ""}`;
    const repoKey = computeRepoKey(src.sourceProject.name, identitySeed);
    const repoFolderName = sanitizeRepoFolderName(src.sourceProject.name);
    const blockRefs = [params.project, src.sourceProject.projectId, src.sourceProject.name, src.sourceProject.rootPath, repoKey];
    const blockFail = await checkTargetNotBlocked(deps.blocks, params.targetServerId, blockRefs);
    if (blockFail) return blockFail;
    return { ok: true as const, inspected, targetSha: inspected.targetSha, repoKey, repoFolderName };
  }

  async function inspectAndVerifyTarget(
    params: Parameters<RepoProvisioner["prepareTarget"]>[0],
    src: Extract<Awaited<ReturnType<typeof resolveSourceRepoHandle>>, { ok: true }>,
  ): Promise<
    | { ok: true; landBase: Omit<LandParams, "mode" | "strategy" | "stagingRelPath">; knownTips: string[] }
    | Extract<RepoProvisionPrepareResult, { ok: false }>
  > {
    const meta = await inspectSourceMetadata(params, src);
    if (!meta.ok) return meta;

    const registerAsProject = params.provisionOptions?.registerAsProject ?? params.targetHostPolicy?.registerProvisionedRepos ?? false;
    const tipsRes = await runRepoWorkerOp(params.target, params.targetIsSelf, {
      op: "query_target_tips",
      repoKey: meta.repoKey,
      registerAsProject,
      ...(params.targetHostPolicy?.reposRoot ? { reposRoot: params.targetHostPolicy.reposRoot } : {}),
      repoFolderName: meta.repoFolderName,
      allowFileRemote: allowFile,
    }, workerOpts);
    if (!tipsRes.ok) return failProv(asProvisionErrorCode(tipsRes.code), tipsRes.reason ?? "Failed to query target host repository state.");
    if (registerAsProject) {
      const conflict = checkExistingRegisteredTargetConflict(tipsRes, meta.inspected.originIdentity, meta.inspected.rootCommitSha);
      if (conflict) return conflict;
    }

    return {
      ok: true,
      knownTips: tipsRes.tips ?? [],
      landBase: {
        target: params.target,
        targetIsSelf: params.targetIsSelf,
        registerAsProject,
        repoKey: meta.repoKey,
        repoName: src.sourceProject.name,
        repoFolderName: meta.repoFolderName,
        reposRoot: params.targetHostPolicy?.reposRoot,
        targetSha: meta.targetSha,
        originUrl: meta.inspected.originUrl,
        originIdentity: meta.inspected.originIdentity,
        rootCommitSha: meta.inspected.rootCommitSha,
      },
    };
  }

  async function prepareWithVerifiedSource(
    params: Parameters<RepoProvisioner["prepareTarget"]>[0],
    src: Extract<Awaited<ReturnType<typeof resolveSourceRepoHandle>>, { ok: true }>,
  ): Promise<RepoProvisionPrepareResult> {
    const pre = await inspectAndVerifyTarget(params, src);
    if (!pre.ok) return pre;

    if (params.provisionRepo === "clone") {
      if (!pre.landBase.originUrl) {
        return failProv("REPO_PROVISION_FAILED", "Source repository has no usable remote origin URL for clone provisioning.");
      }
      return landOnTarget({ ...pre.landBase, mode: "clone", strategy: "clone" });
    }
    return executeBundlePipeline({
      paseo: params.paseo,
      sourceHandle: src.sourceHandle,
      sourceIsSelf: src.sourceIsSelf,
      sourceServerId: src.sourceServerId,
      sourceRootPath: src.sourceProject.rootPath,
      targetServerId: params.targetServerId,
      provisionRepo: params.provisionRepo,
      maxBundleBytes: params.provisionOptions?.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES,
      knownTips: pre.knownTips,
      landBase: pre.landBase,
    });
  }

  const prepareTarget: RepoProvisioner["prepareTarget"] = async params => {
    const src = await resolveSourceRepoHandle(params.paseo, params.project, params.provisionOptions?.sourceServerId);
    if (!src.ok) return src;
    try {
      return await prepareWithVerifiedSource(params, src);
    } finally {
      disposeSafe(src.remoteToDispose);
    }
  };

  const checkoutManagedWorkspace: RepoProvisioner["checkoutManagedWorkspace"] = async params => {
    const branchName = `agentmesh/${sanitizeRepoSlug(params.attemptSlug)}`;
    const res = await runRepoWorkerOp(params.target, params.targetIsSelf, {
      op: "checkout_managed_workspace",
      repoKey: params.repoKey,
      workspaceDir: params.workspaceDir,
      targetSha: params.targetSha,
      branchName,
      ...(params.originUrl ? { originUrl: params.originUrl } : {}),
    }, workerOpts);
    if (!res.ok) {
      return { ok: false, errorCode: "REPO_PROVISION_FAILED", reason: res.reason ?? "Failed to check out provisioned repository." };
    }
    return { ok: true };
  };

  return { prepareTarget, checkoutManagedWorkspace };
}
