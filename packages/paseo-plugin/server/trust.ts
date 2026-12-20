import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import type { LinkChange } from "@agentmesh/core";
import { linksRpc, trustRpc, type Link } from "../shared/trust";
import type { registerBridge } from "./bridge";

type Runtime = ReturnType<typeof registerBridge>;
type Project = { projectId: string; name: string; rootPath?: string | undefined };

/** Reduce a Git remote to host/path so SSH and HTTPS clones of one repository compare equal. */
export function normalizeRemote(url: string) {
  const value = url.trim().replace(/^git\+/, "");
  let host: string;
  let path: string;
  if (/^[a-z][\w+.-]*:\/\//i.test(value)) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { return; }
    if (parsed.protocol === "file:") return;
    host = parsed.hostname;
    path = parsed.pathname;
  } else {
    // scp-like syntax: [user@]host:path. Single letters are Windows drives, not hosts.
    const scp = /^(?:[^@/\s]+@)?([^:/\s]{2,}):(?!\/\/)(.+)$/.exec(value);
    if (!scp) return;
    host = scp[1]!;
    path = scp[2]!;
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return host && path ? (host + "/" + path).toLowerCase() : undefined;
}

/** The salt binds fingerprints to one machine pair, so they cannot be compared across pairs. */
export function fingerprint(local: string, peer: string, remote: string) {
  return createHash("sha256").update([local, peer].sort().join("\n") + "\n" + remote).digest("hex");
}

const remoteTtl = 60_000;
const remoteCache = new Map<string, { at: number; remotes: Promise<string[]> }>();

function remotes(root: string) {
  const cached = remoteCache.get(root);
  if (cached && Date.now() - cached.at < remoteTtl) return cached.remotes;
  const read = execCommand("git", ["config", "--get-regexp", "^remote\\..*\\.url$"], { cwd: root, timeout: 5000 })
    .then(({ stdout }) => [...new Set(stdout.split("\n").map(line => normalizeRemote(line.split(" ").slice(1).join(" ")))
      .filter((remote): remote is string => !!remote))])
    .catch(() => []);
  remoteCache.set(root, { at: Date.now(), remotes: read });
  return read;
}

async function projectFingerprints(projects: Project[], local: string, peer: string) {
  return new Map(await Promise.all(projects.map(async project => [project.projectId,
    project.rootPath && isAbsolute(project.rootPath)
      ? (await remotes(project.rootPath)).map(remote => fingerprint(local, peer, remote)) : []] as const)));
}

const messages: Partial<Record<LinkChange["event"], (name: string, link: LinkChange["row"]) => [string, string]>> = {
  Received: (name, link) => [name + " wants to connect",
    link.level === "unattended" ? "Agents on both machines could run tasks without asking. Review the request." : "Connecting shares no projects. Review the request."],
  Confirmed: name => ["Connected to " + name, "You can now delegate tasks to " + name + "."],
  Declined: name => [name + " declined your request", "You can ask again later."],
  Revoked: name => [name + " disconnected", "Tasks can no longer move between your machines."],
  Withdrawn: name => [name + " withdrew the connection request", "No action is needed."],
};

export function registerTrust(server: PluginServerContext, runtime: Runtime) {
  async function projects(paseo?: Parameters<Runtime["host"]["capture"]>[0]) {
    if (paseo) runtime.host.capture(paseo);
    return runtime.host.listProjects();
  }
  async function suggestions(local: string, rows: ReturnType<NonNullable<Runtime["links"]>["list"]>, list: Project[]) {
    const links = runtime.links!;
    return Promise.all(rows.map(async (row): Promise<Link> => {
      const offered = row.phase === "incoming" ? links.offered(row) : [];
      if (!offered.length) return { ...row, suggested: [] };
      const ours = await projectFingerprints(list, local, row.peerId);
      return { ...row, suggested: list.filter(project => ours.get(project.projectId)?.some(f => offered.includes(f))).map(p => p.projectId) };
    }));
  }

  server.handle(linksRpc, async ({ local }, { paseo }) => {
    const links = runtime.links;
    if (!links) throw new Error("Wait for the mesh bridge.");
    const rows = links.list(local).map(row => row.state === "trusted" && runtime.machines
      ? { ...row, projects: [...runtime.machines.projectsFor(row.peerId)] } : row);
    const list = await projects(paseo).catch(() => undefined);
    return {
      members: runtime.machines?.list(local) ?? [], removed: runtime.machines?.removed(local).map(r => r.peerId) ?? [],
      localAccess: Object.fromEntries((runtime.values?.allowedProjectIds ?? []).map(id =>
        [id, runtime.machines?.localAccess(id) ?? "none"])),
      approved: runtime.values?.allowedProjectIds ?? [],
      links: await suggestions(local, rows, list ?? []),
      projects: (list ?? []).map(project => ({ id: project.projectId, name: project.name || project.projectId })),
      projectsUnavailable: !list,
      // Older clients require this field when parsing the links response.
      unattended: runtime.host.unattendedEligible,
    };
  });

  server.handle(trustRpc, async (input, { paseo }) => {
    const { links } = runtime;
    if (!links) throw new Error("Wait for the mesh bridge.");
    if (input.projects && !["connect", "request", "approve", "access"].includes(input.action)) throw new Error("Projects apply only when connecting.");
    const offering = input.action === "connect" || input.action === "request";
    // Only legacy clients explicitly offering projects need matching fingerprints.
    const list = input.projects?.length ? await projects(paseo) : [];
    if (input.projects?.some(id => !list.some(project => project.projectId === id))) throw new Error("Choose projects on this machine.");
    if (offering && !input.level) throw new Error("Choose how much to trust this machine.");
    const offer = offering
      ? [...new Set([...(await projectFingerprints(list.filter(p => input.projects?.includes(p.projectId)), input.local, input.peerId)).values()].flat())].slice(0, 128) : undefined;
    const result = await links.act({ ...input, ...(offer && { fingerprints: offer }) });
    if (links !== runtime.links) throw new Error("Refresh the active mesh host.");
    return { ...result, suggested: [] };
  });

  return runtime.subscribeLinks(({ row, event, remote }) => {
    if (runtime.values?.notifications === false) return;
    const message = remote && messages[event]?.(row.name, row);
    if (!message) return;
    const params = { view: "machines", peerId: row.peerId };
    // Names come from verified discovery labels. Never include project names or IDs in push payloads.
    void server.notifications.send({
      key: ["link", row.peerId, row.requestId ?? "", event].join(":"), title: message[0], body: message[1],
      open: { type: "screen", screenId: "mesh", params }, data: params,
    }).catch(() => console.warn("Could not send the machine connection notification. It remains visible in Machines."));
  });
}
