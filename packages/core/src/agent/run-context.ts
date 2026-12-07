import { randomUUID } from "node:crypto";
import type { KnowledgeBase, MutationContext, DestructiveOverride } from "../okf/index.js";

export interface RunContextOptions {
  /** Origin label recorded in mutation history ("web-ui", "mcp-http", "dream", …). */
  actor?: string;
  /** Profile name, when the KB serves a profile. */
  profile?: string | null;
  /** Reuse an existing run id; a fresh one is generated when omitted. */
  runId?: string;
}

/**
 * Per-agent-run state shared by the read and write tools: run identity for
 * history/rollback correlation, and the concept revisions read during this
 * run. Write tools hand `ctxFor(...)` to the KB, which checks every mutation
 * against the exact content the model read — the deterministic answer to
 * "two agents overwrote each other".
 */
export class RunContext {
  readonly runId: string;
  readonly actor: string;
  readonly profile: string | null;
  private readonly kb: KnowledgeBase;
  private readonly revisions = new Map<string, string>();

  constructor(kb: KnowledgeBase, options: RunContextOptions = {}) {
    this.kb = kb;
    this.runId = options.runId ?? `run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    this.actor = options.actor ?? "agent";
    this.profile = options.profile ?? null;
  }

  private normalize(conceptPath: string): string {
    try {
      return this.kb.bundle.toBundlePath(conceptPath);
    } catch {
      return conceptPath; // malformed path — the KB will reject it with its own error
    }
  }

  /** Remember the revision a read_concept returned, keyed by canonical path. */
  noteRead(conceptPath: string, revision?: string): void {
    if (revision) this.revisions.set(this.normalize(conceptPath), revision);
  }

  /** Build the MutationContext for one write-tool call. */
  ctxFor(
    tool: string,
    conceptPath: string,
    extra: { override?: DestructiveOverride; whenAbsent?: "append" } = {}
  ): MutationContext {
    return {
      actor: this.actor,
      profile: this.profile,
      runId: this.runId,
      tool,
      revision: this.revisions.get(this.normalize(conceptPath)),
      override: extra.override,
      whenAbsent: extra.whenAbsent,
    };
  }
}
