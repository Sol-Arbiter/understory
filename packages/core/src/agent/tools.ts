import { tool } from "ai";
import { z } from "zod";
import type { KnowledgeBase } from "../okf/index.js";
import { MutationRejectedError, findPlainObjectKeys } from "../okf/index.js";
import type { TreeNode } from "../okf/types.js";
import type { TraceRecorder } from "./trace.js";
import type { RunContext } from "./run-context.js";
import { recordHotDelete, recordHotWrite } from "./hot-memory.js";

/** Bundle-relative concept path, e.g. "/tables/customers.md". */
const conceptPath = z
  .string()
  .describe('Bundle-relative path starting with "/", ending in .md');

const frontmatterSchema = z
  .object({
    type: z.string().min(1).describe("Concept kind, e.g. 'API Endpoint'. Required."),
    title: z.string().optional(),
    description: z.string().optional().describe("One-line summary"),
    resource: z.string().optional().describe("Canonical URI of the underlying asset"),
    tags: z.array(z.string()).optional(),
  })
  .passthrough()
  .describe("YAML frontmatter. Additional producer-defined keys are allowed.");

/**
 * Per-key frontmatter patch values (merge semantics): the key's expected scalar/list
 * type, or null to delete the key. Previously this was `z.record(z.unknown())`, which
 * let models serialize plain objects into YAML frontmatter and corrupt the bundle (#39).
 */
export const frontmatterPatchSchema = z
  .object({
    type: z.string().min(1).nullable().optional().describe("Concept kind, e.g. 'API Endpoint'"),
    title: z.string().nullable().optional(),
    description: z.string().nullable().optional().describe("One-line summary"),
    resource: z.string().nullable().optional().describe("Canonical URI of the underlying asset"),
    tags: z.array(z.string()).nullable().optional(),
  })
  .passthrough()
  .refine(
    (v) => findPlainObjectKeys(v).length === 0,
    "Frontmatter values must be scalars or arrays of scalars, never plain objects (e.g. pass 'Description text', not { __type: 'string', __value: ... }). Set a key to null to remove it."
  )
  .describe(
    "Frontmatter keys to merge; set a key to null to remove them. Values must be strings, arrays of strings (for tags), or numbers — never objects." +
      " Producer-defined keys are allowed with the same value restrictions."
  );

const logSummary = z
  .string()
  .describe(
    "One past-tense sentence for the update log, with bundle-relative links, e.g. 'Added [Billing API](/apis/billing-api.md).'"
  );

/**
 * The explicit, controlled mechanism for legitimate destructive changes.
 * Deliberately permissive at the schema level so a sloppy `confirmed` value
 * produces the guards' descriptive rejection (which explains the exact
 * problem) rather than an opaque validation error.
 */
const overrideSchema = z
  .object({
    confirmed: z.boolean().describe("Must be true to confirm an intentional destructive change."),
    reason: z
      .string()
      .optional()
      .describe("Why this destructive change is intended (at least 8 characters). Recorded in the mutation history."),
  })
  .optional()
  .describe(
    "Required for intentional deletions and for content loss beyond the guard thresholds. Only set it when the destructive outcome is genuinely intended."
  );

/** A guard-refused tool call: nothing was written; the model retries per the hint. */
export interface RejectedResult {
  rejected: {
    code: string;
    message: string;
    hint: string;
    violations: { code: string; message: string; hint: string }[];
  };
}

function rejectionResult(err: unknown): RejectedResult | null {
  if (err instanceof MutationRejectedError) {
    return {
      rejected: {
        code: err.code,
        message: err.message,
        hint: err.hint,
        violations: err.violations.map((v) => ({ code: v.code, message: v.message, hint: v.hint })),
      },
    };
  }
  return null;
}

export function buildReadTools(kb: KnowledgeBase, trace?: TraceRecorder, run?: RunContext) {
  return {
    search_knowledge: tool({
      description:
        "Search the knowledge base by keywords, optionally filtered by concept type and/or tags. Returns ranked hits with paths and snippets. NOTE: matching is keyword-based, not semantic — a miss does NOT mean the knowledge is absent; it may be worded differently.",
      inputSchema: z.object({
        query: z.string().describe("Keywords to search for. May be empty when filtering by type/tags only."),
        type: z.string().optional().describe("Exact concept type filter"),
        tags: z.array(z.string()).optional().describe("Require ALL of these tags"),
      }),
      execute: async ({ query, type, tags }) => {
        const hits = await kb.search(query, { type, tags });
        trace?.record("search_knowledge", query, hits.map((h) => h.path));
        if (hits.length > 0) return hits;
        // Keyword miss ≠ knowledge absent. Put the map in the tool result so
        // the model's next step is to read plausible concepts, not give up.
        const tree = formatTree(await kb.listTree());
        return {
          hits: [],
          notice:
            "No keyword matches — but this search is literal, not semantic. The knowledge may exist under different wording. Before concluding it is absent: (1) retry with 1-2 synonyms or broader terms, (2) review the layout below and read_concept ANY concept whose type, name, or description could plausibly relate to the question.",
          bundle_layout: tree,
        };
      },
    }),
    read_concept: tool({
      description:
        "Read one concept document in full: frontmatter, markdown body, and its content revision. Reading is REQUIRED before patching or deleting an existing concept, and the revision is checked when your write lands — if the file changed since your read, the write is rejected as stale.",
      inputSchema: z.object({ path: conceptPath }),
      execute: async ({ path }) => {
        const c = await kb.readConcept(path);
        run?.noteRead(c.path, c.revision);
        trace?.record("read_concept", c.path, [c.path]);
        return { path: c.path, frontmatter: c.frontmatter, body: c.body, revision: c.revision };
      },
    }),
    list_directory: tool({
      description:
        "List the bundle's directory tree with concept types/titles/descriptions. Use to understand structure and decide where new concepts belong.",
      inputSchema: z.object({}),
      execute: async () => {
        trace?.record("list_directory", "", []);
        return formatTree(await kb.listTree());
      },
    }),
    lint_knowledge: tool({
      description:
        "Graph health check: orphaned concepts (nothing links to them) and broken links. Use to find what needs wiring into the graph or fixing.",
      inputSchema: z.object({}),
      execute: async () => {
        trace?.record("lint_knowledge", "", []);
        return kb.lint();
      },
    }),
  };
}

export function buildWriteTools(
  kb: KnowledgeBase,
  filesChanged: Set<string>,
  trace?: TraceRecorder,
  run?: RunContext
) {
  return {
    write_concept: tool({
      description:
        "Create a new concept or fully overwrite an existing one. Frontmatter must include a non-empty 'type'. Overwriting an existing concept requires read_concept of it in this run. The body must not be empty; large content loss or an unclosed code fence needs an explicit override. index.md and log.md maintenance is automatic — never write those.",
      inputSchema: z.object({
        path: conceptPath,
        frontmatter: frontmatterSchema,
        body: z.string().describe("Markdown body (no frontmatter block). Must be non-empty."),
        log_summary: logSummary,
        override: overrideSchema,
      }),
      execute: async ({ path, frontmatter, body, log_summary, override }) => {
        try {
          const c = await kb.writeConcept(
            path,
            frontmatter,
            body,
            log_summary,
            run ? run.ctxFor("write_concept", path, { override }) : { override }
          );
          filesChanged.add(c.path);
          recordHotWrite(kb, c.path);
          trace?.record("write_concept", c.path, [c.path], true);
          return { written: c.path };
        } catch (err) {
          const rejected = rejectionResult(err);
          if (rejected) return rejected;
          throw err;
        }
      },
    }),
    patch_concept: tool({
      description:
        "Targeted update of an existing concept: merge frontmatter keys (null deletes a key) and/or replace one heading body section (any level, H1-H6). Prefer this over write_concept for small edits. Requires read_concept of the concept in this run. A replace_section whose heading does not exist is rejected — pass when_absent:'append' to deliberately add a new section.",
      inputSchema: z.object({
        path: conceptPath,
        frontmatter: frontmatterPatchSchema.optional(),
        replace_section: z
          .object({
            heading: z
              .string()
              .min(1)
              .describe("Heading name (any level, # through ######), e.g. 'Schema'. Must be non-empty — to replace the whole body use replace_body instead."),
            content: z.string().describe("New content for that section"),
            when_absent: z
              .enum(["append"])
              .optional()
              .describe(
                'Set to "append" ONLY when you intend to add this as a NEW section because the heading does not exist yet. Without it, a missing heading rejects the patch (SECTION_NOT_FOUND).'
              ),
          })
          .optional(),
        replace_body: z
          .string()
          .optional()
          .describe("Replace the entire markdown body (frontmatter untouched). Use for restructuring; prefer replace_section for targeted edits. Large content loss needs an explicit override."),
        log_summary: logSummary,
        override: overrideSchema,
      }),
      execute: async ({ path, frontmatter, replace_section, replace_body, log_summary, override }) => {
        try {
          const c = await kb.patchConcept(
            path,
            {
              frontmatter,
              replaceSection: replace_section
                ? { heading: replace_section.heading, content: replace_section.content }
                : undefined,
              replaceBody: replace_body,
            },
            log_summary,
            run
              ? run.ctxFor("patch_concept", path, {
                  override,
                  whenAbsent: replace_section?.when_absent,
                })
              : { override, whenAbsent: replace_section?.when_absent }
          );
          filesChanged.add(c.path);
          recordHotWrite(kb, c.path);
          trace?.record("patch_concept", c.path, [c.path], true);
          return { patched: c.path };
        } catch (err) {
          const rejected = rejectionResult(err);
          if (rejected) return rejected;
          throw err;
        }
      },
    }),
    delete_concept: tool({
      description:
        "Permanently delete a concept file. ALWAYS requires override {confirmed: true, reason: '<why>'} — the deletion is recorded and the content stays restorable. Prefer deprecation (tag 'deprecated' via patch_concept) unless content is wrong/harmful or deletion was explicitly requested.",
      inputSchema: z.object({
        path: conceptPath,
        log_summary: logSummary,
        override: overrideSchema,
      }),
      execute: async ({ path, log_summary, override }) => {
        try {
          await kb.deleteConcept(
            path,
            log_summary,
            run ? run.ctxFor("delete_concept", path, { override }) : { override }
          );
          filesChanged.add(path);
          recordHotDelete(kb, path);
          trace?.record("delete_concept", path, [path], true);
          return { deleted: path };
        } catch (err) {
          const rejected = rejectionResult(err);
          if (rejected) return rejected;
          throw err;
        }
      },
    }),
  };
}

/** Compact indented listing for prompts and the list_directory tool. */
export function formatTree(node: TreeNode, depth = 0): string {
  const lines: string[] = [];
  if (depth === 0) lines.push("/");
  for (const child of node.children ?? []) {
    const indent = "  ".repeat(depth + 1);
    if (child.kind === "directory") {
      lines.push(`${indent}${child.name}/`);
      lines.push(formatTree(child, depth + 1));
    } else if (child.kind === "concept") {
      const meta = [child.type, child.description].filter(Boolean).join(" — ");
      lines.push(`${indent}${child.name}${meta ? `  [${meta}]` : ""}`);
    }
  }
  return lines.filter(Boolean).join("\n");
}
