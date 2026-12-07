export * from "./types.js";
export { parseDoc, serializeDoc, hasNonEmptyType, containsPlainObject, findPlainObjectKeys } from "./frontmatter.js";
export {
  Bundle,
  BundleError,
  replaceSection,
  findHeadingMatches,
  mergeFrontmatter,
  type ConceptPatch,
} from "./bundle.js";
export { regenerateIndex, regenerateIndexChain, pruneEmptyDirs } from "./indexer.js";
export { appendLog, readLog } from "./logger.js";
export { searchBundle, listTypes, type SearchOptions } from "./search.js";
export { validateBundle } from "./validate.js";
export { lintBundle } from "./lint.js";
export type { LintReport, LintFinding, BrokenLink } from "./lint.js";
export { buildGraph, scanGraph } from "./graph.js";
export type { GraphData, GraphNode, GraphEdge } from "./graph.js";
export {
  KnowledgeBase,
  MutationRejectedError,
  StaleRestoreError,
  type KnowledgeBaseOptions,
  type MutationContext,
  type RollbackReport,
} from "./knowledge-base.js";
export {
  DEFAULT_GUARD_CONFIG,
  loadGuardConfig,
  isValidOverride,
  evaluateBodyGuards,
  scanFences,
  type GuardConfig,
  type GuardViolation,
  type GuardCode,
  type DestructiveOverride,
  type BodyGuardInput,
} from "./guards.js";
export {
  MutationStore,
  SnapshotNotFoundError,
  newRecordId,
  type MutationRecord,
  type MutationAction,
  type MutationRecordResult,
  type MutationViolationRecord,
} from "./history.js";
export { unifiedDiff, type DiffLine, type DiffHunk } from "../util/diff.js";

