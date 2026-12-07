import path from "node:path";
import { promises as fs } from "node:fs";
import { simpleGit, type SimpleGit } from "simple-git";
import {
  Bundle,
  BundleError,
  findHeadingMatches,
  mergeFrontmatter,
  replaceSection,
  type ConceptPatch,
} from "./bundle.js";
import { parseDoc, hasNonEmptyType } from "./frontmatter.js";
import {
  DEFAULT_GUARD_CONFIG,
  evaluateBodyGuards,
  isValidOverride,
  loadGuardConfig,
  type DestructiveOverride,
  type GuardConfig,
  type GuardViolation,
} from "./guards.js";
import { MutationStore, type MutationAction, type MutationRecord } from "./history.js";
import { pruneEmptyDirs, regenerateIndexChain } from "./indexer.js";
import { appendLog, readLog } from "./logger.js";
import { searchBundle, listTypes, type SearchOptions } from "./search.js";
import { validateBundle } from "./validate.js";
import { lintBundle, type LintReport } from "./lint.js";
import { buildGraph, type GraphData } from "./graph.js";
import { contentHash } from "../util/hash.js";
import { writeFileAtomic } from "../util/atomic-write.js";
import type {
  Concept,
  ConceptFrontmatter,
  ConformanceReport,
  LogAction,
  LogEntry,
  SearchHit,
  TreeNode,
} from "./types.js";

export interface KnowledgeBaseOptions {
  /** Commit after each mutation. Requires the bundle to be inside a git repo. */
  gitAutocommit?: boolean;
  /**
   * Override individual mutation-guard settings. Unset keys come from the
   * environment (GUARD_*) and then from the conservative defaults.
   */
  guards?: Partial<GuardConfig>;
}

/**
 * Per-call context for a mutation. When it carries a `runId`, the mutation is
 * treated as agent-driven: revision checks (read-before-write / stale-content
 * rejection) apply, and the record is attributed to the actor/run. Absent (or
 * runId-less) = a direct, trusted caller (scripts, tests) — content guards
 * still apply, revision guards do not.
 */
export interface MutationContext {
  /** Origin label recorded in mutation history ("web-ui", "mcp-http", "dream", …). */
  actor?: string;
  profile?: string | null;
  /** Agent-run correlation id — the unit rollback operates on. */
  runId?: string;
  /** The tool/method that produced the mutation. */
  tool?: string;
  /** Revision (sha256) of the concept as read during this run. */
  revision?: string;
  /** Explicit, recorded confirmation for legitimate destructive changes. */
  override?: DestructiveOverride;
  /** replace_section intent when the heading is absent: "append" adds a new section. */
  whenAbsent?: "append";
}

/** A mutation the guards refused. Nothing was written; the message explains the retry. */
export class MutationRejectedError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly hint: string,
    public readonly violations: GuardViolation[] = []
  ) {
    super(message);
    this.name = "MutationRejectedError";
  }
}

/** A restore was refused because the document changed since the caller read it. */
export class StaleRestoreError extends Error {
  constructor(
    public readonly conceptPath: string,
    /** Current content hash, or null when the document no longer exists. */
    public readonly currentHash: string | null
  ) {
    super(
      `Cannot restore: ${conceptPath} changed since it was read` +
        (currentHash === null ? " (the document no longer exists)" : "") +
        `. Re-fetch the document and confirm the restore again.`
    );
    this.name = "StaleRestoreError";
  }
}

export interface RollbackReport {
  /** Paths whose pre-run content was restored (or creations removed). */
  restored: string[];
  /** Files that changed again after the run — deliberately left untouched. */
  conflicts: { path: string; reason: string }[];
}

/**
 * The one write-path into the bundle. Spec conformance (index.md, log.md,
 * frontmatter validation, timestamps) is enforced HERE, deterministically —
 * never delegated to the LLM. Mutations are serialized through a queue.
 *
 * On top of conformance, the mutation-safety layer runs here too: deterministic
 * guards (empty writes, content loss, truncation signatures, stale revisions,
 * unconfirmed deletions), an atomic append-only mutation history with content
 * snapshots under `.understory/`, per-run rollback, and version restore.
 */
export class KnowledgeBase {
  readonly bundle: Bundle;
  /** Mutation history + content snapshots (`.understory/`). Public for the API layer. */
  readonly mutationStore: MutationStore;
  private readonly git: SimpleGit | null;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private readonly guardConfig: GuardConfig;

  constructor(bundleRoot: string, private readonly options: KnowledgeBaseOptions = {}) {
    this.bundle = new Bundle(bundleRoot);
    this.git = options.gitAutocommit ? simpleGit(this.bundle.root) : null;
    const loaded = loadGuardConfig();
    for (const warning of loaded.warnings) console.error(`[understory] ${warning}`);
    this.guardConfig = { ...loaded.config, ...options.guards };
    this.mutationStore = new MutationStore(this.bundle.root, this.guardConfig.historyRecords);
  }

  /** Effective guard configuration (for the settings API/UI and tests). */
  get guards(): Readonly<GuardConfig> {
    return this.guardConfig;
  }

  /**
   * Verify autocommit can actually work (issue #21: a missing git binary made
   * GIT_AUTOCOMMIT=true silently commit nothing). Call at startup and fail
   * loudly on the result. A bundle that isn't a repo yet is initialized with
   * a first commit of the current state — that's what the operator asked for.
   */
  async ensureGitReady(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.git) return { ok: true }; // autocommit not requested
    const version = await this.git.version().catch(() => ({ installed: false }));
    if (!version.installed) {
      return {
        ok: false,
        reason:
          "git binary not found in PATH — autocommit cannot work (the official Docker image ships git as of this fix; rebuild/re-pull, or install git)",
      };
    }
    try {
      const isRepo = await this.git.checkIsRepo();
      if (!isRepo) await this.git.init();
      // Environments without a global committer identity (fresh containers,
      // CI) get a repo-local fallback — same identity the Docker image sets
      // at system scope.
      const email = await this.git.raw(["config", "--get", "user.email"]).catch(() => "");
      if (!email.trim()) {
        await this.git.addConfig("user.name", "understory");
        await this.git.addConfig("user.email", "understory@localhost");
      }
      if (!isRepo) {
        // --allow-empty: always produces the commit and proves committing
        // works, independent of staging quirks; the first real mutation's
        // add+commit captures the existing content.
        await this.git.raw(["commit", "--allow-empty", "-m", "chore: initialize memory history"]);
      }
      // Surface identity/ownership problems now, not on the first mutation.
      await this.git.raw(["rev-parse", "--git-dir"]);
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  // ── Reads (no queue) ────────────────────────────────────────────────

  readConcept(conceptPath: string): Promise<Concept> {
    return this.bundle.readConcept(conceptPath);
  }

  listTree(): Promise<TreeNode> {
    return this.bundle.listTree();
  }

  search(query: string, options?: SearchOptions): Promise<SearchHit[]> {
    return searchBundle(this.bundle, query, options);
  }

  listTypes(): Promise<string[]> {
    return listTypes(this.bundle);
  }

  readLog(): Promise<LogEntry[]> {
    return readLog(this.bundle);
  }

  validate(): Promise<ConformanceReport> {
    return validateBundle(this.bundle);
  }

  /** Graph health: orphaned concepts + broken links (deterministic, no LLM). */
  lint(): Promise<LintReport> {
    return lintBundle(this.bundle);
  }

  /** Inter-concept link graph (nodes + edges) for visualization. */
  graph(): Promise<GraphData> {
    return buildGraph(this.bundle);
  }

  // ── Mutations (serialized; guarded; auto index + log + optional commit) ──

  writeConcept(
    conceptPath: string,
    frontmatter: ConceptFrontmatter,
    body: string,
    logSummary: string,
    ctx?: MutationContext
  ): Promise<Concept> {
    return this.enqueue(async () => {
      const canonical = this.bundle.toBundlePath(conceptPath);
      const existing = await this.readExisting(canonical);

      const violations = evaluateBodyGuards({
        existingBody: existing?.body ?? null,
        nextBody: body,
        override: ctx?.override,
        config: this.guardConfig,
      });
      if (existing) violations.push(...this.revisionViolations(canonical, existing.raw, ctx));
      if (violations.length > 0) {
        await this.rejectMutation(canonical, existing ? "Update" : "Creation", body, logSummary, violations, ctx, existing?.raw);
      }

      const beforeHash = existing ? contentHash(existing.raw) : undefined;
      if (existing) await this.persistSnapshot(existing.raw);

      const concept = await this.writeGuarded(canonical, frontmatter, body, {
        action: existing ? "Update" : "Creation",
        logSummary,
        ctx,
        beforeHash,
        bodyChars: { before: existing?.body.length ?? 0, after: body.length },
      });
      await this.persistSnapshot(concept.raw);

      await this.afterMutation(concept.path, existing ? "Update" : "Creation", logSummary);
      await this.record({
        action: existing ? "Update" : "Creation",
        result: "applied",
        path: canonical,
        ...attribution(ctx),
        summary: logSummary,
        beforeHash,
        afterHash: contentHash(concept.raw),
        bodyChars: { before: existing?.body.length ?? 0, after: body.length },
        override: overrideReason(ctx),
      });
      return concept;
    });
  }

  patchConcept(
    conceptPath: string,
    changes: ConceptPatch,
    logSummary: string,
    ctx?: MutationContext
  ): Promise<Concept> {
    return this.enqueue(async () => {
      const canonical = this.bundle.toBundlePath(conceptPath);
      const existing = await this.readExisting(canonical);
      if (!existing) throw new BundleError(`Concept not found: ${canonical}`, "NOT_FOUND");

      const violations: GuardViolation[] = [];

      // A patch must match what it claims to patch: a missing heading is a
      // rejection (unless the caller explicitly asks to append a new section),
      // never a silent append that lands the content somewhere unexpected.
      if (changes.replaceSection && this.guardConfig.sectionStrict && ctx?.whenAbsent !== "append") {
        const heading = changes.replaceSection.heading.replace(/^#+\s*/, "").trim();
        const matches = findHeadingMatches(existing.body, changes.replaceSection.heading);
        if (matches.length === 0) {
          violations.push({
            code: "SECTION_NOT_FOUND",
            message: `replace_section: no heading "${heading}" exists in ${canonical}.`,
            hint: `Patch a heading that exists in the document, or — to genuinely add a new section — retry with replace_section.when_absent: "append".`,
          });
        } else if (matches.length > 1) {
          violations.push({
            code: "SECTION_AMBIGUOUS",
            message: `replace_section: heading "${heading}" matches ${matches.length} sections in ${canonical}.`,
            hint: "Resolve the duplicate headings first (for example via replace_body), then retry the targeted patch.",
          });
        }
      }

      // Compute the planned result so the content guards can judge it.
      let plannedBody = changes.replaceBody ?? existing.body;
      if (changes.replaceSection && violations.length === 0) {
        plannedBody = replaceSection(
          plannedBody,
          changes.replaceSection.heading,
          changes.replaceSection.content
        );
      }
      const plannedFrontmatter = mergeFrontmatter(existing.frontmatter, changes.frontmatter);

      violations.push(
        ...evaluateBodyGuards({
          existingBody: existing.body,
          nextBody: plannedBody,
          override: ctx?.override,
          config: this.guardConfig,
        })
      );
      violations.push(...this.revisionViolations(canonical, existing.raw, ctx));
      if (violations.length > 0) {
        await this.rejectMutation(canonical, "Update", plannedBody, logSummary, violations, ctx, existing.raw);
      }

      const beforeHash = contentHash(existing.raw);
      await this.persistSnapshot(existing.raw);

      const concept = await this.writeGuarded(canonical, plannedFrontmatter, plannedBody, {
        action: "Update",
        logSummary,
        ctx,
        beforeHash,
        bodyChars: { before: existing.body.length, after: plannedBody.length },
      });
      await this.persistSnapshot(concept.raw);

      await this.afterMutation(concept.path, "Update", logSummary);
      await this.record({
        action: "Update",
        result: "applied",
        path: canonical,
        ...attribution(ctx),
        summary: logSummary,
        beforeHash,
        afterHash: contentHash(concept.raw),
        bodyChars: { before: existing.body.length, after: plannedBody.length },
        override: overrideReason(ctx),
      });
      return concept;
    });
  }

  deleteConcept(conceptPath: string, logSummary: string, ctx?: MutationContext): Promise<void> {
    return this.enqueue(async () => {
      const canonical = this.bundle.toBundlePath(conceptPath);
      const existing = await this.readExisting(canonical);
      if (!existing) throw new BundleError(`Concept not found: ${canonical}`, "NOT_FOUND");

      if (!isValidOverride(ctx?.override)) {
        const provided = ctx?.override;
        const detail =
          provided === undefined
            ? ""
            : provided.confirmed !== true
              ? " override.confirmed must be true."
              : !provided.reason || provided.reason.trim().length < 8
                ? " override.reason must be a real sentence (at least 8 characters)."
                : "";
        await this.rejectMutation(
          canonical,
          "Deletion",
          "",
          logSummary,
          [
            {
              code: "DELETE_UNCONFIRMED",
              message:
                `Deleting ${canonical} requires explicit confirmation — an unconfirmed deletion is how knowledge gets lost.${detail}`,
              hint:
                'If this deletion is genuinely intended, retry with override: { confirmed: true, reason: "<why>" } — it is recorded in the mutation history and the content stays restorable from it. Otherwise prefer deprecating: patch_concept to tag it \'deprecated\' and explain in the body.',
            },
          ],
          ctx,
          existing.raw
        );
      }

      const beforeHash = contentHash(existing.raw);
      await this.persistSnapshot(existing.raw);
      await this.bundle.deleteConcept(canonical);
      await this.afterMutation(canonical, "Deletion", logSummary);
      await this.record({
        action: "Deletion",
        result: "applied",
        path: canonical,
        ...attribution(ctx),
        summary: logSummary,
        beforeHash,
        bodyChars: { before: existing.body.length, after: 0 },
        override: overrideReason(ctx),
      });
    });
  }

  // ── Recovery ────────────────────────────────────────────────────────

  /**
   * Undo every change one agent run made — the all-or-nothing half of the
   * safety layer. Called when a run fails, is aborted, hits its step limit or
   * is truncated. Restores pre-run content in reverse order, but only where
   * the file still holds exactly what the run wrote (hash-checked); anything
   * changed since is left alone and reported as a conflict.
   */
  async rollbackRun(runId: string): Promise<RollbackReport> {
    return this.enqueue(async () => {
      const report: RollbackReport = { restored: [], conflicts: [] };
      const records = await this.mutationStore.listByRun(runId);

      for (const rec of [...records].reverse()) {
        const abs = this.bundle.resolve(rec.path);
        let currentRaw: string | null = null;
        try {
          currentRaw = await fs.readFile(abs, "utf-8");
        } catch {
          // File is absent.
        }
        const currentHash = currentRaw === null ? null : contentHash(currentRaw);

        // Idempotence: a file that already holds the pre-run content (this
        // rollback ran before, or someone restored it by hand) is a no-op —
        // NOT a conflict.
        if (rec.action !== "Creation" && rec.beforeHash && currentHash === rec.beforeHash) {
          report.restored.push(rec.path);
          continue;
        }

        try {
          if (rec.action === "Creation") {
            if (currentHash === null) {
              report.restored.push(rec.path); // already gone — nothing to do
              continue;
            }
            if (currentHash !== rec.afterHash) {
              report.conflicts.push({ path: rec.path, reason: "file changed after the run — left untouched" });
              continue;
            }
            await fs.unlink(abs);
          } else {
            if (!rec.beforeHash) {
              report.conflicts.push({ path: rec.path, reason: "no snapshot of the pre-mutation content" });
              continue;
            }
            if (currentHash !== null && currentHash !== rec.afterHash) {
              report.conflicts.push({ path: rec.path, reason: "file changed after the run — left untouched" });
              continue;
            }
            const beforeRaw = await this.mutationStore.readSnapshot(rec.beforeHash);
            if (currentRaw !== null) await this.persistSnapshot(currentRaw); // keep the bad state inspectable
            await writeFileAtomic(abs, beforeRaw);
            await this.persistSnapshot(beforeRaw);
          }
          report.restored.push(rec.path);
          await this.record({
            action: "Restore",
            result: "applied",
            path: rec.path,
            actor: "rollback",
            profile: rec.profile ?? null,
            runId,
            tool: "rollback",
            summary: `Rolled back ${rec.tool ?? rec.action.toLowerCase()} of incomplete run ${runId}`,
            beforeHash: currentHash ?? undefined,
            afterHash: rec.beforeHash,
            rollbackOf: [rec.id],
          });
        } catch (err) {
          report.conflicts.push({ path: rec.path, reason: (err as Error).message });
        }
      }

      if (report.restored.length > 0) {
        // Rebuild derived state the same way a normal mutation does: husk
        // sweep, index chain, log entry, optional commit.
        await pruneEmptyDirs(this.bundle);
        for (const dir of new Set(report.restored.map((p) => path.posix.dirname(p)))) {
          await regenerateIndexChain(this.bundle, dir);
        }
        const linked = report.restored.map((p) => `[${p.split("/").pop()}](${p})`).join(", ");
        await appendLog(
          this.bundle,
          "Update",
          `Reverted incomplete changes from run ${runId} (${linked}) — mutation-safety rollback.`
        );
        await this.gitCommit(`revert: undo incomplete run ${runId}`);
      }
      return report;
    });
  }

  /**
   * Bring a document back to a previous version (from `.understory/snapshots/`).
   * A restore is itself a recorded, logged, committed mutation — Git history is
   * never rewritten. `expectedCurrentHash` (the revision the caller saw) makes
   * the restore conflict-checked: if the document changed or vanished since,
   * this throws StaleRestoreError instead of clobbering.
   */
  async restoreVersion(
    conceptPath: string,
    snapshotHash: string,
    opts: {
      reason: string;
      actor?: string;
      profile?: string | null;
      expectedCurrentHash?: string | null;
    }
  ): Promise<Concept> {
    return this.enqueue(async () => {
      const canonical = this.bundle.toBundlePath(conceptPath);
      const raw = await this.mutationStore.readSnapshot(snapshotHash); // throws SnapshotNotFoundError
      const existing = await this.readExisting(canonical);

      if (opts.expectedCurrentHash !== undefined && opts.expectedCurrentHash !== null) {
        const currentHash = existing ? contentHash(existing.raw) : null;
        if (currentHash !== opts.expectedCurrentHash) throw new StaleRestoreError(canonical, currentHash);
      }

      const { frontmatter, body } = parseDoc(raw);
      if (!hasNonEmptyType(frontmatter)) {
        throw new BundleError(
          `Snapshot ${snapshotHash.slice(0, 12)} has no valid "type" frontmatter and cannot be restored`,
          "INVALID_FRONTMATTER"
        );
      }

      const beforeHash = existing ? contentHash(existing.raw) : undefined;
      if (existing) await this.persistSnapshot(existing.raw);
      const concept = await this.bundle.writeConcept(canonical, frontmatter as ConceptFrontmatter, body);
      await this.persistSnapshot(concept.raw);

      const summary = `Restored [${canonical.split("/").pop()}](${canonical}) to version ${snapshotHash.slice(0, 12)} — ${opts.reason}`;
      await this.afterMutation(concept.path, existing ? "Update" : "Creation", summary);
      await this.record({
        action: "Restore",
        result: "applied",
        path: canonical,
        actor: opts.actor ?? "restore",
        profile: opts.profile ?? null,
        tool: "restore",
        summary,
        beforeHash,
        afterHash: contentHash(concept.raw),
        bodyChars: { before: existing?.body.length ?? 0, after: body.length },
        override: { reason: opts.reason },
      });
      return concept;
    });
  }

  // ── Internals ───────────────────────────────────────────────────────

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.catch(() => {});
    return next;
  }

  private async readExisting(canonical: string): Promise<Concept | null> {
    try {
      return await this.bundle.readConcept(canonical);
    } catch (err) {
      if (err instanceof BundleError && err.code === "NOT_FOUND") return null;
      throw err;
    }
  }

  /**
   * Revision guards for mutating an existing concept. Only agent-run calls
   * (ctx.runId present — the RunContext always sets one) are checked: direct
   * callers are trusted code, agents are not.
   */
  private revisionViolations(canonical: string, currentRaw: string, ctx?: MutationContext): GuardViolation[] {
    if (!ctx?.runId) return [];
    const current = contentHash(currentRaw);
    if (ctx.revision === undefined) {
      if (!this.guardConfig.requireFreshRead) return [];
      return [
        {
          code: "NOT_READ",
          message: `${canonical} exists but was not read during this run.`,
          hint: `Call read_concept on ${canonical} first, then retry — every mutation is checked against the exact content you read, so nobody can silently overwrite a concurrent change.`,
        },
      ];
    }
    if (ctx.revision !== current) {
      return [
        {
          code: "STALE_REVISION",
          message:
            `${canonical} changed since this run read it (read revision ${ctx.revision.slice(0, 8)}…, ` +
            `file is now ${current.slice(0, 8)}…). Another writer got there first.`,
          hint: "Re-read the concept, re-apply your edit against the current content, and retry. Do not force a write over someone else's change.",
        },
      ];
    }
    return [];
  }

  /** Record a rejection (best-effort) and throw the retryable error. */
  private async rejectMutation(
    canonical: string,
    action: MutationAction,
    nextBody: string,
    logSummary: string,
    violations: GuardViolation[],
    ctx: MutationContext | undefined,
    existingRaw: string | undefined
  ): Promise<never> {
    await this.record({
      action,
      result: "rejected",
      path: canonical,
      ...attribution(ctx),
      summary: logSummary,
      violations: violations.map((v) => ({ code: v.code, message: v.message, hint: v.hint })),
      beforeHash: existingRaw ? contentHash(existingRaw) : undefined,
      bodyChars: { before: existingRaw ? parseDoc(existingRaw).body.length : 0, after: nextBody.length },
    });
    const first = violations[0];
    throw new MutationRejectedError(
      first.code,
      violations.map((v) => `[${v.code}] ${v.message}`).join(" "),
      first.hint,
      violations
    );
  }

  /**
   * The bundle write itself, with conformance errors (e.g. INVALID_FRONTMATTER)
   * recorded as rejections before they propagate — every refusal ends up in
   * the history, applied or not.
   */
  private async writeGuarded(
    canonical: string,
    frontmatter: ConceptFrontmatter,
    body: string,
    meta: {
      action: MutationAction;
      logSummary: string;
      ctx?: MutationContext;
      beforeHash?: string;
      bodyChars: { before: number; after: number };
    }
  ): Promise<Concept> {
    try {
      return await this.bundle.writeConcept(canonical, frontmatter, body);
    } catch (err) {
      if (err instanceof BundleError) {
        await this.record({
          action: meta.action,
          result: "rejected",
          path: canonical,
          ...attribution(meta.ctx),
          summary: meta.logSummary,
          violations: [{ code: err.code, message: err.message }],
          beforeHash: meta.beforeHash,
          bodyChars: meta.bodyChars,
        });
      }
      throw err;
    }
  }

  private async persistSnapshot(raw: string): Promise<void> {
    try {
      await this.mutationStore.writeSnapshot(raw);
    } catch (err) {
      // History is transparency, not a write blocker — but say so loudly.
      console.error(`[understory] mutation snapshot failed: ${(err as Error).message}`);
    }
  }

  private async record(entry: Omit<MutationRecord, "id" | "at">): Promise<void> {
    try {
      await this.mutationStore.append(entry);
    } catch (err) {
      console.error(`[understory] mutation history record failed: ${(err as Error).message}`);
    }
  }

  private async afterMutation(
    conceptPath: string,
    action: LogAction,
    logSummary: string
  ): Promise<void> {
    // Sweep husks first (dirs holding only their auto-generated index.md) so
    // the reindex below never resurrects a pruned directory. Whole-bundle:
    // cheap at this scale, and it also heals husks from before this feature.
    await pruneEmptyDirs(this.bundle);
    await regenerateIndexChain(this.bundle, path.posix.dirname(conceptPath));
    const linked = `[${conceptPath.split("/").pop()}](${conceptPath})`;
    await appendLog(this.bundle, action, logSummary || `${action} of ${linked}.`);
    await this.gitCommit(`${action.toLowerCase()}: ${logSummary || conceptPath}`);
  }

  /**
   * Best-effort autocommit. `.understory/` (history + snapshots) is excluded:
   * git versions the authoritative markdown; the guard metadata would only
   * duplicate it and bloat every clone.
   */
  private async gitCommit(message: string): Promise<void> {
    if (!this.git) return;
    try {
      await this.git.raw(["add", "--", ".", ":(exclude).understory"]);
      await this.git.commit(message);
    } catch (err) {
      // Autocommit is best-effort; the KB write itself already succeeded.
      console.error(`[understory] git autocommit failed: ${(err as Error).message}`);
    }
  }
}

function attribution(ctx: MutationContext | undefined): Pick<MutationRecord, "actor" | "profile" | "runId" | "tool"> {
  return {
    actor: ctx?.actor ?? "agent",
    profile: ctx?.profile ?? null,
    runId: ctx?.runId,
    tool: ctx?.tool,
  };
}

function overrideReason(ctx: MutationContext | undefined): { reason: string } | undefined {
  return isValidOverride(ctx?.override) ? { reason: (ctx!.override as DestructiveOverride).reason!.trim() } : undefined;
}
