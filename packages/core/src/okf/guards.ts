/**
 * Deterministic mutation guards — the application-level protection between an
 * LLM's proposed write and the knowledge base. Nothing here trusts prompt
 * instructions or model behavior: every rule is a pure, testable check the KB
 * runs on the critical path of every mutation, so a confused, truncated or
 * adversarial tool call cannot destroy document content.
 *
 * A rejected mutation leaves the original bytes intact and returns a
 * descriptive, retryable error (code + message + hint). Legitimate destructive
 * intent stays possible through an explicit, recorded `override`.
 */

/** Why a mutation was rejected. Stable strings — the UI and tests key on them. */
export type GuardCode =
  | "EMPTY_BODY"
  | "CONTENT_LOSS"
  | "UNBALANCED_FENCE"
  | "SECTION_NOT_FOUND"
  | "SECTION_AMBIGUOUS"
  | "NOT_READ"
  | "STALE_REVISION"
  | "DELETE_UNCONFIRMED";

export interface GuardViolation {
  code: GuardCode;
  /** Human-readable reason, safe to show the model and the UI. */
  message: string;
  /** Concrete instruction for retrying correctly. */
  hint: string;
}

/** The explicit, controlled mechanism for legitimate destructive changes. */
export interface DestructiveOverride {
  confirmed: boolean;
  reason?: string;
}

export interface GuardConfig {
  /** Body shrink ratio (0–1) above which a loss counts as substantial. */
  maxLossRatio: number;
  /** Absolute body characters above which a loss counts as substantial. */
  maxLossChars: number;
  /** Reject replace_section on a heading that does not exist (unless when_absent:"append"). */
  sectionStrict: boolean;
  /** Mutating an existing concept requires read_concept of it in the same agent run. */
  requireFreshRead: boolean;
  /** Mutation-history records to retain before pruning. */
  historyRecords: number;
}

/** Conservative defaults: protect by default, with a clear explicit escape hatch. */
export const DEFAULT_GUARD_CONFIG: GuardConfig = Object.freeze({
  maxLossRatio: 0.5,
  maxLossChars: 1000,
  sectionStrict: true,
  requireFreshRead: true,
  historyRecords: 5000,
});

/**
 * Guard configuration from environment, following the repo's resolve* pattern:
 * an unusable value means the default plus a warning, never a silent fallback
 * and never a crash.
 */
export function loadGuardConfig(env: NodeJS.ProcessEnv = process.env): {
  config: GuardConfig;
  warnings: string[];
} {
  const warnings: string[] = [];
  const config: GuardConfig = { ...DEFAULT_GUARD_CONFIG };

  const ratio = env.GUARD_MAX_LOSS_RATIO;
  if (ratio !== undefined && ratio.trim() !== "") {
    const value = Number(ratio);
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      warnings.push(`GUARD_MAX_LOSS_RATIO="${ratio}" is not a fraction in [0,1] — using ${config.maxLossRatio}`);
    } else {
      config.maxLossRatio = value;
    }
  }

  const chars = env.GUARD_MAX_LOSS_CHARS;
  if (chars !== undefined && chars.trim() !== "") {
    const value = Number(chars);
    if (!Number.isInteger(value) || value < 1) {
      warnings.push(`GUARD_MAX_LOSS_CHARS="${chars}" is not a positive whole number — using ${config.maxLossChars}`);
    } else {
      config.maxLossChars = value;
    }
  }

  if (env.GUARD_SECTION_STRICT !== undefined && env.GUARD_SECTION_STRICT.trim() !== "") {
    config.sectionStrict = env.GUARD_SECTION_STRICT.trim() !== "false";
  }
  if (env.GUARD_REQUIRE_FRESH_READ !== undefined && env.GUARD_REQUIRE_FRESH_READ.trim() !== "") {
    config.requireFreshRead = env.GUARD_REQUIRE_FRESH_READ.trim() !== "false";
  }

  const records = env.GUARD_HISTORY_RECORDS;
  if (records !== undefined && records.trim() !== "") {
    const value = Number(records);
    if (!Number.isInteger(value) || value < 1) {
      warnings.push(`GUARD_HISTORY_RECORDS="${records}" is not a positive whole number — using ${config.historyRecords}`);
    } else {
      config.historyRecords = value;
    }
  }

  return { config, warnings };
}

/** An override only counts when it is an explicit, reasoned confirmation. */
export function isValidOverride(override: DestructiveOverride | undefined): boolean {
  return (
    override?.confirmed === true &&
    typeof override.reason === "string" &&
    override.reason.trim().length >= 8
  );
}

/**
 * Scan a document for fenced code blocks. `fenced[i]` marks lines inside (or
 * on) a fence; `openAtEnd` is true when a fence was never closed — the
 * deterministic signature of a truncated response.
 */
export function scanFences(text: string): { fenced: boolean[]; openAtEnd: boolean } {
  const lines = text.split("\n");
  const fenced: boolean[] = [];
  let openChar: string | null = null;
  let openLen = 0;
  for (const line of lines) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (openChar === null) {
      if (!fence) {
        fenced.push(false);
        continue;
      }
      openChar = fence[1][0];
      openLen = fence[1].length;
      fenced.push(true);
      continue;
    }
    const closes =
      !!fence && fence[1][0] === openChar && fence[1].length >= openLen && fence[2].trim() === "";
    if (closes) {
      openChar = null;
      openLen = 0;
    }
    fenced.push(true);
  }
  return { fenced, openAtEnd: openChar !== null };
}

export interface BodyGuardInput {
  /** Current body of the existing concept, or null when it does not exist yet. */
  existingBody: string | null;
  /** Body the mutation would produce. */
  nextBody: string;
  override?: DestructiveOverride;
  config: GuardConfig;
}

/**
 * Content guards for a planned write/patch: empty results, substantial
 * content loss, and truncation signatures. Section-match and revision guards
 * live with the KB (they need the document structure and run state).
 */
export function evaluateBodyGuards(input: BodyGuardInput): GuardViolation[] {
  const violations: GuardViolation[] = [];
  const { existingBody, nextBody, override, config } = input;

  if (nextBody.trim().length === 0) {
    violations.push({
      code: "EMPTY_BODY",
      message:
        "The resulting document body is empty or whitespace-only. A concept's body IS its content — writing it empty would destroy the document.",
      hint:
        "Write the full intended markdown body (frontmatter alone is not a concept). If this document should no longer exist at all, use delete_concept with an explicit override instead.",
    });
    // Nothing else can be meaningfully evaluated against an empty result.
    return violations;
  }

  if (existingBody !== null) {
    const lost = existingBody.length - nextBody.length;
    if (lost > 0) {
      const ratio = lost / existingBody.length;
      if (lost >= config.maxLossChars && ratio >= config.maxLossRatio && !isValidOverride(override)) {
        violations.push({
          code: "CONTENT_LOSS",
          message:
            `This change would remove ${lost} of ${existingBody.length} body characters ` +
            `(${Math.round(ratio * 100)}%), beyond the configured loss limits ` +
            `(${config.maxLossChars} chars and ${Math.round(config.maxLossRatio * 100)}%).`,
          hint:
            'If the document genuinely should shrink this much, retry with override: { confirmed: true, reason: "<why this loss is intended>" } — the reason is recorded in the mutation history. Otherwise re-read the concept and apply a targeted patch that preserves the content.',
        });
      }
    }
  }

  if (scanFences(nextBody).openAtEnd && !isValidOverride(override)) {
    violations.push({
      code: "UNBALANCED_FENCE",
      message:
        "The new body contains an unclosed code fence — the typical signature of a truncated model response.",
      hint:
        'This write looks incomplete. Re-read the concept and send the complete body with every code fence closed. If an unbalanced fence is genuinely intended, retry with override: { confirmed: true, reason: "<why>" }.',
    });
  }

  return violations;
}
