import { promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseDoc, serializeDoc, hasNonEmptyType, findPlainObjectKeys } from "./frontmatter.js";
import { scanFences } from "./guards.js";
import { writeFileAtomic } from "../util/atomic-write.js";
import { contentHash } from "../util/hash.js";
import { RESERVED_FILENAMES } from "./types.js";
import type { Concept, ConceptFrontmatter, TreeNode } from "./types.js";

/** Frontmatter keys the OKF spec defines; each holds a scalar or a list of strings. */
const STANDARD_KEYS = new Set(["type", "title", "description", "resource", "tags", "timestamp"]);

export class BundleError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "OUTSIDE_BUNDLE"
      | "RESERVED_NAME"
      | "NOT_FOUND"
      | "INVALID_FRONTMATTER"
      | "NOT_MARKDOWN"
  ) {
    super(message);
    this.name = "BundleError";
  }
}

/**
 * Filesystem access to one OKF bundle, sandboxed to its root directory.
 * All public methods take/return bundle-relative paths ("/dir/concept.md").
 */
export class Bundle {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** Resolve a bundle-relative path to an absolute one, rejecting escapes. */
  resolve(bundlePath: string): string {
    // Already an OS-absolute path inside the bundle (e.g. from a directory walk).
    if (
      path.isAbsolute(bundlePath) &&
      (bundlePath === this.root || bundlePath.startsWith(this.root + path.sep))
    ) {
      return path.resolve(bundlePath);
    }
    const cleaned = bundlePath.replace(/^\/+/, "");
    const abs = path.resolve(this.root, cleaned);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw new BundleError(`Path escapes bundle root: ${bundlePath}`, "OUTSIDE_BUNDLE");
    }
    return abs;
  }

  /** Normalize any input to a canonical bundle-relative path starting with "/". */
  toBundlePath(inputPath: string): string {
    const abs = this.resolve(inputPath);
    const rel = path.relative(this.root, abs);
    return "/" + rel.split(path.sep).join("/");
  }

  private assertConceptPath(bundlePath: string): void {
    if (!bundlePath.endsWith(".md")) {
      throw new BundleError(`Concept paths must end in .md: ${bundlePath}`, "NOT_MARKDOWN");
    }
    const base = path.posix.basename(bundlePath);
    if (RESERVED_FILENAMES.has(base)) {
      throw new BundleError(
        `"${base}" is a reserved filename (index.md/log.md) and cannot be a concept`,
        "RESERVED_NAME"
      );
    }
  }

  async exists(bundlePath: string): Promise<boolean> {
    try {
      await fs.access(this.resolve(bundlePath));
      return true;
    } catch {
      return false;
    }
  }

  async readConcept(bundlePath: string): Promise<Concept> {
    const canonical = this.toBundlePath(bundlePath);
    const abs = this.resolve(canonical);
    let raw: string;
    try {
      raw = await fs.readFile(abs, "utf-8");
    } catch {
      throw new BundleError(`Concept not found: ${canonical}`, "NOT_FOUND");
    }
    const { frontmatter, body } = parseDoc(raw);
    return {
      path: canonical,
      frontmatter: frontmatter as ConceptFrontmatter,
      body,
      raw,
      revision: contentHash(raw),
    };
  }

  async readFileRaw(bundlePath: string): Promise<string> {
    const abs = this.resolve(bundlePath);
    try {
      return await fs.readFile(abs, "utf-8");
    } catch {
      throw new BundleError(`File not found: ${bundlePath}`, "NOT_FOUND");
    }
  }

  async writeConcept(
    bundlePath: string,
    frontmatter: ConceptFrontmatter,
    body: string
  ): Promise<Concept> {
    const canonical = this.toBundlePath(bundlePath);
    this.assertConceptPath(canonical);
    if (!hasNonEmptyType(frontmatter)) {
      throw new BundleError(
        `Frontmatter must include a non-empty "type" field (OKF spec §5)`,
        "INVALID_FRONTMATTER"
      );
    }
    // Plain objects in frontmatter serialize to typed/anonymous YAML structures that
    // break OKF conformance and crash consumers (e.g. the web UI). Scalars, arrays of
    // scalars and dates are fine; anything else is a caller bug.
    const objectKeys = await this.rejectedObjectKeys(canonical, frontmatter);
    if (objectKeys.length > 0) {
      throw new BundleError(
        `Frontmatter values must be scalars or arrays of scalars, not objects. Offending key(s): ${objectKeys.join(", ")}. ` +
          `Pass a plain string (or a list of strings for tags), or null to remove the key.`,
        "INVALID_FRONTMATTER"
      );
    }
    const stamped: ConceptFrontmatter = {
      ...frontmatter,
      timestamp: new Date().toISOString(),
    };
    const abs = this.resolve(canonical);
    const raw = serializeDoc(stamped, body);
    // Atomic: an interrupted write leaves the old or the new complete file,
    // never a half-written document.
    await writeFileAtomic(abs, raw);
    return {
      path: canonical,
      frontmatter: stamped,
      body,
      raw,
      revision: contentHash(raw),
    };
  }

  /**
   * Frontmatter keys whose object values this write must not save.
   *
   * The standard OKF keys are scalars or string lists, so an object there is
   * always rejected. OKF also lets producers define their own keys, and a
   * bundle written elsewhere may hold structured ones (`owner: {team: ...}`).
   * Such a key is kept when it already exists in the file with exactly this
   * value, so patching or rewriting an imported concept does not destroy
   * metadata the write never touched. It can be carried forward, but not
   * created or altered here.
   */
  private async rejectedObjectKeys(
    canonical: string,
    frontmatter: ConceptFrontmatter
  ): Promise<string[]> {
    const objectKeys = findPlainObjectKeys(frontmatter);
    if (objectKeys.every((key) => STANDARD_KEYS.has(key))) return objectKeys;
    let existing: Record<string, unknown> = {};
    try {
      existing = (await this.readConcept(canonical)).frontmatter;
    } catch {
      // New or unreadable file: nothing to carry forward.
    }
    return objectKeys.filter(
      (key) => STANDARD_KEYS.has(key) || !isDeepStrictEqual(existing[key], frontmatter[key])
    );
  }

  /**
   * Targeted update: merge frontmatter keys (null deletes a key) and/or
   * replace the content under one heading (any level) "# Section".
   *
   * NOTE: the KB write path applies its own guards (section existence,
   * content loss, revisions) before computing the same plan — this method is
   * the direct, guard-free Bundle-level mechanic.
   */
  async patchConcept(bundlePath: string, changes: ConceptPatch): Promise<Concept> {
    const existing = await this.readConcept(bundlePath);
    const fm = mergeFrontmatter(existing.frontmatter, changes.frontmatter);
    let body = changes.replaceBody ?? existing.body;
    if (changes.replaceSection) {
      body = replaceSection(body, changes.replaceSection.heading, changes.replaceSection.content);
    }
    return this.writeConcept(existing.path, fm, body);
  }

  async deleteConcept(bundlePath: string): Promise<void> {
    const canonical = this.toBundlePath(bundlePath);
    this.assertConceptPath(canonical);
    const abs = this.resolve(canonical);
    try {
      await fs.unlink(abs);
    } catch {
      throw new BundleError(`Concept not found: ${canonical}`, "NOT_FOUND");
    }
  }

  /** All concept files (recursive), as bundle-relative paths. */
  async listConceptPaths(dir = "/"): Promise<string[]> {
    const out: string[] = [];
    await this.walk(this.resolve(dir), (abs, name) => {
      if (name.endsWith(".md") && !RESERVED_FILENAMES.has(name)) {
        out.push(this.toBundlePath(abs));
      }
    });
    return out.sort();
  }

  /** Immediate subdirectories of a directory. */
  async listSubdirectories(dir = "/"): Promise<string[]> {
    const abs = this.resolve(dir);
    const entries = await fs.readdir(abs, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => this.toBundlePath(path.join(abs, e.name)))
      .sort();
  }

  async listTree(dir = "/"): Promise<TreeNode> {
    const abs = this.resolve(dir);
    const name = abs === this.root ? "/" : path.basename(abs);
    const node: TreeNode = {
      name,
      path: this.toBundlePath(abs),
      kind: "directory",
      children: [],
    };
    const entries = await fs.readdir(abs, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      const childAbs = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        node.children!.push(await this.listTree(this.toBundlePath(childAbs)));
      } else if (entry.name.endsWith(".md")) {
        if (RESERVED_FILENAMES.has(entry.name)) {
          node.children!.push({
            name: entry.name,
            path: this.toBundlePath(childAbs),
            kind: "reserved",
          });
        } else {
          let fmSummary: { type?: string; title?: string; description?: string } = {};
          try {
            const { frontmatter } = parseDoc(await fs.readFile(childAbs, "utf-8"));
            fmSummary = {
              type: typeof frontmatter.type === "string" ? frontmatter.type : undefined,
              title: typeof frontmatter.title === "string" ? frontmatter.title : undefined,
              description:
                typeof frontmatter.description === "string" ? frontmatter.description : undefined,
            };
          } catch {
            // Permissive: unparseable file still appears in the tree.
          }
          node.children!.push({
            name: entry.name,
            path: this.toBundlePath(childAbs),
            kind: "concept",
            ...fmSummary,
          });
        }
      }
    }
    return node;
  }

  private async walk(
    absDir: string,
    visit: (absPath: string, name: string) => void
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const child = path.join(absDir, entry.name);
      if (entry.isDirectory()) await this.walk(child, visit);
      else visit(child, entry.name);
    }
  }
}

/** A targeted-update plan: frontmatter merge, section replace, and/or whole-body replace. */
export interface ConceptPatch {
  frontmatter?: Record<string, unknown>;
  replaceSection?: { heading: string; content: string };
  replaceBody?: string;
}

/** Merge frontmatter patch keys into an existing frontmatter (null deletes a key). */
export function mergeFrontmatter(
  existing: ConceptFrontmatter,
  changes?: Record<string, unknown>
): ConceptFrontmatter {
  const fm: ConceptFrontmatter = { ...existing };
  if (changes) {
    for (const [k, v] of Object.entries(changes)) {
      if (v === null) delete fm[k];
      else fm[k] = v;
    }
  }
  return fm;
}

/**
 * Line indices of the headings in `body` whose title equals `heading`
 * (leading hashes and ATX closing sequences ignored; fenced code blocks are
 * not headings). Empty = no match; more than one = ambiguous.
 */
export function findHeadingMatches(body: string, heading: string): number[] {
  const normalized = heading.replace(/^#+\s*/, "");
  const lines = body.split("\n");
  const { fenced } = scanFences(body);
  const matches: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!fenced[i] && /^#{1,6}\s+/.test(lines[i]) && headingTitle(lines[i]) === normalized) {
      matches.push(i);
    }
  }
  return matches;
}

/** Heading title without leading hashes; optional ATX closing sequence (CommonMark §4.2). */
function headingTitle(line: string): string {
  return line.replace(/^#{1,6}\s+/, "").trim().replace(/\s+#+$/, "");
}

/** Replace the content under a heading of any level; append a top-level
 * section if absent; throw on ambiguous (multiple) matches. */
export function replaceSection(body: string, heading: string, content: string): string {
  const matches = findHeadingMatches(body, heading);
  const normalized = heading.replace(/^#+\s*/, "");
  const lines = body.split("\n");
  // A "# comment" inside a fenced code block is code, not a heading.
  const { fenced } = scanFences(body);
  const isHeading = (i: number) => !fenced[i] && /^#{1,6}\s+/.test(lines[i]);
  const level = (line: string) => line.match(/^#+/)![0].length;
  if (matches.length > 1) {
    throw new Error(
      `replace_section: section "${normalized}" found ${matches.length} times — resolve duplicates via replace_body first.`
    );
  }
  const start = matches.length ? matches[0] : -1;
  if (start !== -1) {
    // Normalize: strip a leading content line that duplicates the target heading
    const cLines = content.split("\n");
    const fi = cLines.findIndex((l) => l.trim().length > 0);
    if (fi >= 0 && /^#{1,6}\s+/.test(cLines[fi]) && headingTitle(cLines[fi]) === normalized) {
      content = cLines.slice(fi + 1).join("\n");
    }
  }
  if (start === -1) {
    const suffix = body.trim().length > 0 ? "\n\n" : "";
    return `${body.trimEnd()}${suffix}# ${normalized}\n\n${content.trim()}\n`;
  }
  const matchedLevel = level(lines[start]);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (isHeading(i) && level(lines[i]) <= matchedLevel) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0, start + 1).join("\n");
  const after = lines.slice(end).join("\n");
  return `${before}\n\n${content.trim()}\n${after ? "\n" + after : ""}`;
}
