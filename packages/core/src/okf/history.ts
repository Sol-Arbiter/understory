import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../util/atomic-write.js";
import { contentHash } from "../util/hash.js";

/**
 * Mutation history — the audit trail and recovery source for every write the
 * KB makes or refuses. Lives under `<bundle>/.understory/` (a dot-directory:
 * invisible to the OKF walkers, conformance, indexes, graph and search), so
 * plain markdown stays the only authoritative content format.
 *
 * - `history.jsonl`  — append-only records of applied AND rejected mutations.
 * - `snapshots/<sha>` — content-addressed raw document versions. Every applied
 *   mutation snapshots the content it replaces, which is what makes rollback
 *   and "restore a previous version" possible — with or without git.
 */

export type MutationAction = "Creation" | "Update" | "Deletion" | "Restore";
export type MutationRecordResult = "applied" | "rejected" | "rolled-back";

export interface MutationViolationRecord {
  code: string;
  message: string;
  hint?: string;
}

export interface MutationRecord {
  id: string;
  /** ISO timestamp. */
  at: string;
  action: MutationAction;
  result: MutationRecordResult;
  /** Bundle-relative canonical path. */
  path: string;
  /** Origin label: web-ui, mcp-http, stdio, dream, cli, rollback, agent, … */
  actor: string;
  profile?: string | null;
  /** Agent-run correlation id (one run may touch several files). */
  runId?: string;
  /** The tool/method that produced the mutation. */
  tool?: string;
  /** log summary (applied) or the intended change (rejected). */
  summary: string;
  /** Why the mutation was refused (result="rejected"). */
  violations?: MutationViolationRecord[];
  /** Reason attached to an explicit destructive override. */
  override?: { reason: string };
  /** sha256 of the raw content before the mutation; snapshots/<beforeHash> holds it. */
  beforeHash?: string;
  /** sha256 of the raw content after the mutation. */
  afterHash?: string;
  bodyChars?: { before: number; after: number };
  /** Ids of the records this rollback entry reverted. */
  rollbackOf?: string[];
}

export class SnapshotNotFoundError extends Error {
  constructor(public readonly hash: string) {
    super(`Snapshot not found: ${hash}`);
    this.name = "SnapshotNotFoundError";
  }
}

export function newRecordId(): string {
  return `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

export class MutationStore {
  private readonly dir: string;
  private readonly historyFile: string;
  private readonly snapshotDir: string;

  constructor(bundleRoot: string, private readonly maxRecords = 5000) {
    this.dir = path.join(bundleRoot, ".understory");
    this.historyFile = path.join(this.dir, "history.jsonl");
    this.snapshotDir = path.join(this.dir, "snapshots");
  }

  // ── Snapshots (content-addressed, deduplicated) ─────────────────────

  private snapshotPath(hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new SnapshotNotFoundError(hash);
    return path.join(this.snapshotDir, hash);
  }

  /** Store raw content under its hash. Returns the hash. */
  async writeSnapshot(raw: string): Promise<string> {
    const hash = contentHash(raw);
    const file = this.snapshotPath(hash);
    try {
      await fs.access(file);
      return hash; // already stored (content-addressed dedupe)
    } catch {
      // not there yet — write it
    }
    await fs.mkdir(this.snapshotDir, { recursive: true });
    await writeFileAtomic(file, raw);
    return hash;
  }

  async readSnapshot(hash: string): Promise<string> {
    try {
      return await fs.readFile(this.snapshotPath(hash), "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new SnapshotNotFoundError(hash);
      throw err;
    }
  }

  async hasSnapshot(hash: string): Promise<boolean> {
    try {
      if (!/^[a-f0-9]{64}$/.test(hash)) return false;
      await fs.access(path.join(this.snapshotDir, hash));
      return true;
    } catch {
      return false;
    }
  }

  // ── History records ─────────────────────────────────────────────────

  /** Append one record (id + timestamp assigned here). */
  async append(record: Omit<MutationRecord, "id" | "at">): Promise<MutationRecord> {
    const full: MutationRecord = { ...record, id: newRecordId(), at: new Date().toISOString() };
    await fs.mkdir(this.dir, { recursive: true });
    await fs.appendFile(this.historyFile, `${JSON.stringify(full)}\n`, "utf-8");
    await this.prune();
    return full;
  }

  /** All records in append order (oldest first). Corrupt lines are skipped. */
  async all(): Promise<MutationRecord[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.historyFile, "utf-8");
    } catch {
      return [];
    }
    const records: MutationRecord[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed) as MutationRecord);
      } catch {
        // Skip a corrupt line rather than losing the whole history.
      }
    }
    return records;
  }

  /**
   * Records newest-first, optionally filtered to one concept, with
   * cursor pagination (`beforeId` = the last id of the previous page).
   */
  async list(opts: { path?: string; limit?: number; beforeId?: string } = {}): Promise<MutationRecord[]> {
    let records = (await this.all()).reverse(); // file order is append order
    if (opts.path) records = records.filter((r) => r.path === opts.path);
    if (opts.beforeId) {
      const idx = records.findIndex((r) => r.id === opts.beforeId);
      if (idx !== -1) records = records.slice(idx + 1);
    }
    const limit = Math.min(Math.max(1, opts.limit ?? 100), 1000);
    return records.slice(0, limit);
  }

  /**
   * The applied write records of one agent run, oldest first — the rollback
   * worklist. Rollback entries (tool="rollback") are excluded so a rollback
   * is never itself rolled back.
   */
  async listByRun(runId: string): Promise<MutationRecord[]> {
    const records = await this.all();
    return records
      .filter((r) => r.runId === runId && r.result === "applied" && r.tool !== "rollback")
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  }

  async get(id: string): Promise<MutationRecord | null> {
    if (!/^[a-z0-9-]+$/i.test(id)) return null;
    for (const r of await this.all()) {
      if (r.id === id) return r;
    }
    return null;
  }

  /**
   * Keep at most `maxRecords` (newest); drop snapshots no surviving record
   * references (as a beforeHash OR afterHash — both are restore targets).
   * Best-effort: pruning must never break an append, so failures surface to
   * the caller's catch.
   */
  private async prune(): Promise<void> {
    const records = await this.all(); // append order
    if (records.length <= this.maxRecords) return;
    const keep = records.slice(records.length - this.maxRecords);
    await writeFileAtomic(
      this.historyFile,
      keep.map((r) => JSON.stringify(r)).join("\n") + "\n"
    );
    const referenced = new Set(
      keep.flatMap((r) => [r.beforeHash, r.afterHash]).filter((h): h is string => !!h)
    );
    let files: string[];
    try {
      files = await fs.readdir(this.snapshotDir);
    } catch {
      return;
    }
    for (const file of files) {
      if (!referenced.has(file)) {
        await fs.unlink(path.join(this.snapshotDir, file)).catch(() => {});
      }
    }
  }
}
