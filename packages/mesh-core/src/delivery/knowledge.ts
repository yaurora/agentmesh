import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";

const id = z.string().regex(/^[\w.-]{1,128}$/);
const time = z.int().nonnegative().max(8_640_000_000_000_000);
const proposal = z.strictObject({
  projectId: id, kind: z.enum(["decision", "fix", "test", "recovery", "incident", "suggestion"]),
  taskType: id, contract: id, environment: id, revisions: z.array(id).min(1).max(64),
  claim: z.string().trim().min(1).max(480).regex(/^[^\u0000-\u001f\u007f]+$/)
    .refine(value => !/bearer\s|(?:token|secret|password|api[-_]?key)\s*[:=]|PRIVATE KEY|<script|\x60\x60\x60/i.test(value)),
  sources: z.array(z.strictObject({ id, digest: z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(16),
  expiresAt: time,
});
const lesson = proposal.extend({
  id, version: z.int().positive(), author: id, createdAt: time,
  state: z.enum(["proposed", "approved", "revoked"]), reviewer: id.optional(), reviewedAt: time.optional(),
}).refine(entry => entry.state !== "approved" || (entry.reviewer !== undefined && entry.reviewedAt !== undefined));
const saved = z.strictObject({ schema: z.literal(1), lessons: z.array(lesson) });

export type KnowledgeProposal = z.infer<typeof proposal>;
export type Lesson = z.infer<typeof lesson>;
export interface LessonAttachment {
  id: string;
  version: number;
  projectId: string;
  claim: string;
  sources: Lesson["sources"];
  destination: { taskId: string; attemptId: string; peerId: string };
}

/** Methods are bound to the current authenticated operator. Missing access hides even the entry count. */
export interface KnowledgeHost {
  readonly operator: string;
  access(projectId: string): "read" | "maintain" | undefined;
  source(projectId: string, sourceId: string): { digest: string; verified: boolean } | undefined;
  /** Return the current binding only if source export and destination access are both allowed. */
  recipient?(projectId: string, taskId: string): (LessonAttachment["destination"] &
    { revision: string; environment: string; taskType: string; contract: string }) | undefined;
  attach?(excerpt: LessonAttachment): Promise<void>;
}

function denied(): never {
  throw new MeshError("FORBIDDEN", "Check project access, lesson version and current verification evidence.", 403);
}

export class KnowledgeStore {
  #pending = Promise.resolve();
  private constructor(private path: string, private host: KnowledgeHost, private lessons: Lesson[]) {}

  static async open(dir: string, host: KnowledgeHost) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "knowledge.json");
    const raw = await readFile(path, "utf8").catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (raw === undefined) return new KnowledgeStore(path, host, []);
    try {
      return new KnowledgeStore(path, host, saved.parse(JSON.parse(raw)).lessons);
    } catch {
      throw new Error("Invalid project knowledge store.");
    }
  }

  #save(change: () => Lesson) {
    const write = this.#pending.then(async () => {
      const selected = change();
      if (this.lessons.includes(selected)) return structuredClone(selected);
      const result = lesson.safeParse(selected);
      if (!result.success) denied();
      const next = [...this.lessons, result.data];
      const tmp = this.path + "." + randomUUID();
      try {
        await writeFile(tmp, JSON.stringify({ schema: 1, lessons: next }), { flag: "wx", mode: 0o600 });
        await rename(tmp, this.path);
      } catch (error) {
        await rm(tmp, { force: true });
        throw error;
      }
      this.lessons = next;
      return structuredClone(result.data);
    });
    this.#pending = write.then(() => {}, () => {});
    return write;
  }

  #status(entry: Lesson) {
    if (!this.host.access(entry.projectId)) return;
    const sources = entry.sources.map(ref => this.host.source(entry.projectId, ref.id));
    if (sources.some(s => !s)) return;
    if (entry.state === "revoked") return "revoked";
    if (entry.expiresAt <= Date.now()) return "expired";
    if (!sources.every((s, i) => s?.verified === true && s.digest === entry.sources[i]?.digest)) return "stale";
    return entry.state;
  }

  #current(projectId: string) {
    if (!this.host.access(projectId)) return [];
    const rows = this.lessons.filter(row => row.projectId === projectId);
    return [...new Map(rows.map(row => [row.id, row])).values()];
  }

  propose(input: KnowledgeProposal, replace?: { id: string; version: number }) {
    return this.#save(() => {
      const result = proposal.safeParse(input);
      if (!result.success) denied();
      if (replace) {
        const prior = this.lessons.findLast(row => row.id === replace.id);
        if (!prior || prior.projectId !== result.data.projectId || prior.version !== replace.version ||
            this.host.access(prior.projectId) !== "maintain" || !this.#status(prior)) denied();
      }
      if (!replace) {
        const previous = this.#current(result.data.projectId).find(row =>
          row.author === this.host.operator && isDeepStrictEqual(proposal.strip().parse(row), result.data));
        if (previous && this.#status(previous) === "proposed") return previous;
      }
      const entry: Lesson = { ...result.data, id: replace?.id ?? randomUUID(), version: (replace?.version ?? 0) + 1, author: this.host.operator,
        createdAt: Date.now(), state: "proposed" };
      if (this.#status(entry) !== "proposed") denied();
      return entry;
    });
  }

  review(lessonId: string, version: number, decision: "approve" | "revoke") {
    return this.#save(() => {
      const entry = this.lessons.findLast(row => row.id === lessonId);
      if (!entry || entry.version !== version || this.host.access(entry.projectId) !== "maintain") denied();
      const status = this.#status(entry);
      if (!status || status === "revoked" || (decision === "approve" && status !== "proposed")) denied();
      return { ...entry, version: version + 1, state: decision === "approve" ? "approved" : "revoked",
        reviewer: this.host.operator, reviewedAt: Date.now() };
    });
  }

  reviewQueue(projectId: string) {
    if (this.host.access(projectId) !== "maintain") return [];
    return this.#current(projectId).flatMap(entry => {
      const status = this.#status(entry);
      return status ? [{ ...structuredClone(entry), status }] : [];
    });
  }

  preview(lessonId: string, taskId: string): LessonAttachment {
    const row = this.lessons.findLast(item => item.id === lessonId);
    if (!row || this.#status(row) !== "approved") denied();
    const target = this.host.recipient?.(row.projectId, taskId);
    if (!target || target.taskId !== taskId || !row.revisions.includes(target.revision) ||
        row.environment !== target.environment || row.contract !== target.contract || row.taskType !== target.taskType ||
        ![taskId, target.attemptId, target.peerId].every(value => id.safeParse(value).success)) denied();
    return { id: row.id, version: row.version, projectId: row.projectId, claim: row.claim,
      sources: structuredClone(row.sources), destination: { taskId, attemptId: target.attemptId, peerId: target.peerId } };
  }

  async attach(preview: LessonAttachment) {
    await this.#pending;
    const current = this.preview(preview.id, preview.destination.taskId);
    if (!isDeepStrictEqual(current, preview) || !this.host.attach) denied();
    await this.host.attach(current);
  }

  search(projectId: string, filters: { revision?: string; contract?: string; environment?: string; taskType?: string } = {}) {
    return structuredClone(this.#current(projectId).filter(row => this.#status(row) === "approved" &&
      (!filters.revision || row.revisions.includes(filters.revision)) &&
      (!filters.contract || row.contract === filters.contract) &&
      (!filters.environment || row.environment === filters.environment) &&
      (!filters.taskType || row.taskType === filters.taskType)));
  }
}
