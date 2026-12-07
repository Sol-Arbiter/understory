import express, { type Router } from "express";
import {
  BundleError,
  SnapshotNotFoundError,
  StaleRestoreError,
  unifiedDiff,
  type DiffHunk,
  type KnowledgeBase,
  type MutationRecord,
} from "@understory/core";
import type { ResolvedMemory } from "../host.js";

const HASH_RE = /^[a-f0-9]{64}$/;

/** Best-effort snapshot read: null when the version was pruned or never stored. */
async function trySnapshot(kb: KnowledgeBase, hash: string | undefined): Promise<string | null> {
  if (!hash || !HASH_RE.test(hash)) return null;
  try {
    return await kb.mutationStore.readSnapshot(hash);
  } catch {
    return null;
  }
}

export interface VersionInfo {
  hash: string;
  /** ISO timestamp of the record that produced this version. */
  at: string;
  /** Human label: what this version is ("before: <summary>" / "after: <summary>"). */
  label: string;
  recordId: string;
  /** True when this is exactly what the document holds right now. */
  current: boolean;
  /** False when the snapshot was pruned — the version is listed but not restorable. */
  restorable: boolean;
}

/**
 * Mutation transparency + recovery API (see docs/RECOVERY.md): the audit
 * trail of every applied and rejected mutation, human-readable diffs, and
 * version restore. Read-only browsing never costs tokens; restore is a
 * recorded, conflict-checked mutation like any other.
 */
export function historyRouter(kb: KnowledgeBase): Router {
  const router = express.Router();

  /** Effective guard configuration — lets the UI show what is enforced. */
  router.get("/guards", (_req, res) => {
    res.json({ config: kb.guards });
  });

  /**
   * Mutation history, newest first. Filters: path, result (applied|rejected|
   * rolled-back), actor. Cursor pagination via beforeId (the last id of the
   * previous page).
   */
  router.get("/history", async (req, res) => {
    const limit = Math.min(Math.max(1, Number(req.query.limit) || 100), 1000);
    const result = req.query.result ? String(req.query.result) : undefined;
    const actor = req.query.actor ? String(req.query.actor) : undefined;
    const path = req.query.path ? String(req.query.path) : undefined;
    const beforeId = req.query.beforeId ? String(req.query.beforeId) : undefined;

    // Store-level filters keep pagination exact; result/actor filter after.
    let records = await kb.mutationStore.list({ path, limit: 1000, beforeId });
    if (result) records = records.filter((r) => r.result === result);
    if (actor) records = records.filter((r) => r.actor === actor);
    const page = records.slice(0, limit);
    res.json({
      records: page,
      nextBeforeId: records.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    });
  });

  /**
   * Distinct versions of one document, newest first — the restore picker.
   * Derived from the records: every applied mutation contributes its after
   * (and, for the newest record, the document's current content is marked).
   */
  router.get("/history/versions", async (req, res) => {
    const path = String(req.query.path ?? "");
    if (!path) {
      res.status(400).json({ error: "path is required" });
      return;
    }
    let currentHash: string | null = null;
    try {
      const concept = await kb.readConcept(path);
      currentHash = concept.revision;
    } catch {
      // Document does not exist — every version below is "not current".
    }

    const records = await kb.mutationStore.list({ path, limit: 1000 }); // newest first
    const versions: VersionInfo[] = [];
    const seen = new Set<string>();
    const push = (hash: string | undefined, at: string, label: string, recordId: string) => {
      if (!hash || !HASH_RE.test(hash) || seen.has(hash)) return;
      seen.add(hash);
      versions.push({
        hash,
        at,
        label,
        recordId,
        current: hash === currentHash,
        restorable: true, // checked below in one pass
      });
    };
    // Newest first: each applied record contributes its after state, then the
    // state it replaced. Consecutive versions chain (record N's before is
    // record N-1's after); dedupe keeps the first — newest — label.
    for (const rec of records) {
      if (rec.result !== "applied") continue;
      push(rec.afterHash, rec.at, `after — ${rec.summary}`, rec.id);
      push(rec.beforeHash, rec.at, `before — ${rec.summary}`, rec.id);
    }
    versions.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
    for (const v of versions) {
      v.restorable = await kb.mutationStore.hasSnapshot(v.hash);
    }
    res.json({ path, currentHash, versions });
  });

  /**
   * One record with its rendered diff. Rejected records carry no diff (they
   * changed nothing) — their violations tell the story. Deletions diff
   * against empty; creations against empty.
   */
  router.get("/history/:id", async (req, res) => {
    const record = await kb.mutationStore.get(String(req.params.id));
    if (!record) {
      res.status(404).json({ error: "record not found" });
      return;
    }
    const before = await trySnapshot(kb, record.beforeHash);
    const after = await trySnapshot(kb, record.afterHash);
    let hunks: DiffHunk[] | null = null;
    if (record.result === "applied" && (before !== null || after !== null)) {
      hunks = unifiedDiff(before ?? "", after ?? "");
    }
    res.json({ record, hasBefore: before !== null, hasAfter: after !== null, hunks });
  });

  /** Raw content of one side of a record — the "view full version" pane. */
  router.get("/history/:id/content", async (req, res) => {
    const record = await kb.mutationStore.get(String(req.params.id));
    if (!record) {
      res.status(404).json({ error: "record not found" });
      return;
    }
    const which = String(req.query.which ?? "after");
    const hash = which === "before" ? record.beforeHash : record.afterHash;
    const content = await trySnapshot(kb, hash ?? undefined);
    if (content === null) {
      res.status(404).json({ error: `no ${which} content retained for this record` });
      return;
    }
    res.json({ hash, content });
  });

  /**
   * Restore a document to a retained version. A restore is itself a recorded
   * mutation (never a Git rewrite). `expectedCurrentHash` makes it
   * conflict-checked: 409 when the document changed or vanished since the
   * caller read it.
   */
  router.post("/restore", async (req, res) => {
    const body = (req.body ?? {}) as {
      path?: unknown;
      snapshotHash?: unknown;
      expectedCurrentHash?: unknown;
      reason?: unknown;
    };
    const path = typeof body.path === "string" ? body.path : "";
    const snapshotHash = typeof body.snapshotHash === "string" ? body.snapshotHash : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!path || !HASH_RE.test(snapshotHash)) {
      res.status(400).json({ error: "path and a 64-hex snapshotHash are required" });
      return;
    }
    if (reason.length < 8) {
      res.status(400).json({ error: "reason is required (at least 8 characters) — restores are recorded" });
      return;
    }
    try {
      const concept = await kb.restoreVersion(path, snapshotHash, {
        reason,
        actor: "web-ui",
        profile: (res.locals.memory as ResolvedMemory | undefined)?.profile ?? null,
        expectedCurrentHash:
          typeof body.expectedCurrentHash === "string" && HASH_RE.test(body.expectedCurrentHash)
            ? body.expectedCurrentHash
            : undefined,
      });
      res.json({ path: concept.path, revision: concept.revision });
    } catch (err) {
      if (err instanceof StaleRestoreError) {
        res
          .status(409)
          .json({ error: err.message, path: err.conceptPath, currentHash: err.currentHash });
        return;
      }
      if (err instanceof SnapshotNotFoundError) {
        res.status(404).json({ error: err.message });
        return;
      }
      if (err instanceof BundleError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  return router;
}

/** Re-exported for the web client's types. */
export type { MutationRecord };
