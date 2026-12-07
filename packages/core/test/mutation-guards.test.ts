import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_GUARD_CONFIG,
  KnowledgeBase,
  MutationRejectedError,
  evaluateBodyGuards,
  isValidOverride,
  loadGuardConfig,
  scanFences,
} from "../src/okf/index.js";

let root: string;
let kb: KnowledgeBase;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-guards-"));
  kb = new KnowledgeBase(root);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function rawOf(rel: string): Promise<string> {
  return fs.readFile(path.join(root, rel), "utf-8");
}

async function rejected(promise: Promise<unknown>): Promise<MutationRejectedError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof MutationRejectedError) return err;
    throw err;
  }
  throw new Error("expected the mutation to be rejected");
}

describe("EMPTY_BODY (never overridable by content, only by deleting)", () => {
  it("rejects an empty body on a new concept and writes nothing", async () => {
    const err = await rejected(kb.writeConcept("/a.md", { type: "T" }, "", "Empty."));
    expect(err.code).toBe("EMPTY_BODY");
    await expect(fs.access(path.join(root, "a.md"))).rejects.toThrow();
  });

  it("rejects a whitespace-only body", async () => {
    const err = await rejected(kb.writeConcept("/a.md", { type: "T" }, "   \n\t \n", "Whitespace."));
    expect(err.code).toBe("EMPTY_BODY");
  });

  it("rejects a frontmatter-only overwrite of an existing concept and leaves it intact", async () => {
    await kb.writeConcept("/a.md", { type: "T", title: "A" }, "real content", "Created.");
    const before = await rawOf("a.md");
    const err = await rejected(kb.writeConcept("/a.md", { type: "T", title: "A" }, "", "Wiped."));
    expect(err.code).toBe("EMPTY_BODY");
    expect(await rawOf("a.md")).toBe(before);
  });

  it("records the rejection in mutation history", async () => {
    await rejected(kb.writeConcept("/a.md", { type: "T" }, "", "Empty."));
    const records = await kb.mutationStore.all();
    expect(records).toHaveLength(1);
    expect(records[0].result).toBe("rejected");
    expect(records[0].violations?.[0].code).toBe("EMPTY_BODY");
    expect(records[0].path).toBe("/a.md");
  });
});

describe("CONTENT_LOSS", () => {
  it("rejects a shrink beyond both default thresholds", async () => {
    const big = "x".repeat(3000);
    await kb.writeConcept("/a.md", { type: "T" }, big, "Created.");
    const before = await rawOf("a.md");
    const err = await rejected(
      kb.writeConcept("/a.md", { type: "T" }, "tiny", "Shrunk.")
    );
    expect(err.code).toBe("CONTENT_LOSS");
    expect(err.message).toContain("remove");
    expect(err.hint).toContain("override");
    expect(await rawOf("a.md")).toBe(before);
  });

  it("allows a legitimate small edit", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "The sky is blue. " + "y".repeat(200), "Created.");
    const c = await kb.writeConcept("/a.md", { type: "T" }, "The sky is azure. " + "y".repeat(200), "Edited.");
    expect(c.body).toContain("azure");
  });

  it("allows a big shrink when below the character threshold", async () => {
    // Loss ratio is high but the absolute loss is under maxLossChars (1000).
    await kb.writeConcept("/a.md", { type: "T" }, "z".repeat(1200), "Created.");
    const c = await kb.writeConcept("/a.md", { type: "T" }, "z".repeat(400), "Trimmed.");
    expect(c.body).toHaveLength(400);
  });

  it("honors configured thresholds", async () => {
    const strict = new KnowledgeBase(root, { guards: { maxLossChars: 50, maxLossRatio: 0.4 } });
    await strict.writeConcept("/b.md", { type: "T" }, "q".repeat(200), "Created.");
    const err = await rejected(strict.writeConcept("/b.md", { type: "T" }, "q".repeat(100), "Trimmed."));
    expect(err.code).toBe("CONTENT_LOSS");
  });

  it("applies the shrink with a valid override and records the reason", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "x".repeat(3000), "Created.");
    const c = await kb.writeConcept("/a.md", { type: "T" }, "consolidated", "Consolidated.", {
      override: { confirmed: true, reason: "Duplicated a whole book by mistake." },
    });
    expect(c.body).toBe("consolidated");
    const records = await kb.mutationStore.all();
    const applied = records.findLast((r) => r.result === "applied");
    expect(applied?.override?.reason).toBe("Duplicated a whole book by mistake.");
  });

  it("still rejects with an override that lacks a real reason", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "x".repeat(3000), "Created.");
    const err = await rejected(
      kb.writeConcept("/a.md", { type: "T" }, "tiny", "Shrunk.", {
        override: { confirmed: true, reason: "yes" },
      })
    );
    expect(err.code).toBe("CONTENT_LOSS");
  });
});

describe("UNBALANCED_FENCE (truncation signature)", () => {
  it("rejects a body whose code fence is never closed", async () => {
    const err = await rejected(
      kb.writeConcept("/a.md", { type: "T" }, "Intro:\n\n```js\nconst x = 1;\n", "Truncated.")
    );
    expect(err.code).toBe("UNBALANCED_FENCE");
    await expect(fs.access(path.join(root, "a.md"))).rejects.toThrow();
  });

  it("accepts a balanced fence, including tildes and nesting", async () => {
    const body = "Text\n\n````md\n```js\ncode\n```\n````\n\n~~~\nmore\n~~~\n";
    const c = await kb.writeConcept("/a.md", { type: "T" }, body, "Created.");
    expect(c.body).toBe(body);
  });

  it("applies with a valid override", async () => {
    const c = await kb.writeConcept("/a.md", { type: "T" }, "```py\nprint(1)\n", "Odd.", {
      override: { confirmed: true, reason: "Documenting an intentionally truncated snippet." },
    });
    expect(c.body).toContain("print(1)");
  });
});

describe("SECTION guards on patch", () => {
  beforeEach(async () => {
    await kb.writeConcept(
      "/a.md",
      { type: "T", title: "A" },
      "# Alpha\n\nalpha content\n\n# Beta\n\nbeta content\n",
      "Created."
    );
  });

  it("rejects a patch whose heading does not exist (no silent append)", async () => {
    const before = await rawOf("a.md");
    const err = await rejected(
      kb.patchConcept("/a.md", { replaceSection: { heading: "Gamma", content: "new" } }, "Patch.")
    );
    expect(err.code).toBe("SECTION_NOT_FOUND");
    expect(err.hint).toContain("when_absent");
    expect(await rawOf("a.md")).toBe(before);
  });

  it("appends when the caller explicitly asks for when_absent: append", async () => {
    const c = await kb.patchConcept(
      "/a.md",
      { replaceSection: { heading: "Gamma", content: "brand new section" } },
      "Patch.",
      { whenAbsent: "append" }
    );
    expect(c.body).toContain("# Gamma");
    expect(c.body).toContain("brand new section");
    expect(c.body).toContain("alpha content"); // existing content untouched
  });

  it("rejects an ambiguous heading (duplicate sections)", async () => {
    await kb.writeConcept("/d.md", { type: "T" }, "# Notes\n\none\n\n# Mid\n\nx\n\n# Notes\n\ntwo\n", "Created.");
    const err = await rejected(
      kb.patchConcept("/d.md", { replaceSection: { heading: "Notes", content: "merged" } }, "Patch.")
    );
    expect(err.code).toBe("SECTION_AMBIGUOUS");
  });

  it("sectionStrict=false restores the legacy append-on-missing behavior", async () => {
    const loose = new KnowledgeBase(root, { guards: { sectionStrict: false } });
    const c = await loose.patchConcept(
      "/a.md",
      { replaceSection: { heading: "Delta", content: "added" } },
      "Patch."
    );
    expect(c.body).toContain("# Delta");
  });
});

describe("DELETE_UNCONFIRMED", () => {
  beforeEach(async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "content", "Created.");
  });

  it("rejects a delete without an override and keeps the file", async () => {
    const err = await rejected(kb.deleteConcept("/a.md", "Delete."));
    expect(err.code).toBe("DELETE_UNCONFIRMED");
    await expect(fs.access(path.join(root, "a.md"))).resolves.toBeUndefined();
  });

  it("rejects confirmed:false", async () => {
    const err = await rejected(
      kb.deleteConcept("/a.md", "Delete.", { override: { confirmed: false, reason: "not sure yet" } })
    );
    expect(err.code).toBe("DELETE_UNCONFIRMED");
    expect(err.message).toContain("confirmed must be true");
  });

  it("rejects a stub reason", async () => {
    const err = await rejected(
      kb.deleteConcept("/a.md", "Delete.", { override: { confirmed: true, reason: "nope" } })
    );
    expect(err.code).toBe("DELETE_UNCONFIRMED");
    expect(err.message).toContain("at least 8 characters");
  });

  it("deletes with a valid override; the content stays restorable", async () => {
    await kb.deleteConcept("/a.md", "Delete.", {
      override: { confirmed: true, reason: "Content was duplicated elsewhere." },
    });
    await expect(fs.access(path.join(root, "a.md"))).rejects.toThrow();
    const records = await kb.mutationStore.all();
    const del = records.find((r) => r.action === "Deletion");
    expect(del?.result).toBe("applied");
    expect(del?.override?.reason).toBe("Content was duplicated elsewhere.");
    expect(del?.beforeHash).toMatch(/^[a-f0-9]{64}$/);
    // The deleted content is recoverable from the snapshot store.
    const snap = await kb.mutationStore.readSnapshot(del!.beforeHash!);
    expect(snap).toContain("content");
  });
});

describe("revision guards (agent-driven mutations)", () => {
  beforeEach(async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "original", "Created.");
  });

  it("rejects a mutation of an unread concept (NOT_READ)", async () => {
    const err = await rejected(
      kb.writeConcept("/a.md", { type: "T" }, "clobbered", "Overwrite.", { actor: "test", runId: "run-x" })
    );
    expect(err.code).toBe("NOT_READ");
    expect(err.hint).toContain("read_concept");
  });

  it("rejects a mutation whose revision went stale (concurrent writer)", async () => {
    const read = await kb.readConcept("/a.md");
    // Another writer lands first.
    await kb.writeConcept("/a.md", { type: "T" }, "theirs", "Theirs.");
    const err = await rejected(
      kb.writeConcept("/a.md", { type: "T" }, "mine", "Mine.", {
        actor: "test",
        runId: "run-x",
        revision: read.revision,
      })
    );
    expect(err.code).toBe("STALE_REVISION");
    expect((await rawOf("a.md"))).toContain("theirs"); // their write survives
  });

  it("accepts a mutation carrying the revision it read", async () => {
    const read = await kb.readConcept("/a.md");
    const c = await kb.writeConcept("/a.md", { type: "T" }, "mine", "Mine.", {
      actor: "test",
      runId: "run-x",
      revision: read.revision,
    });
    expect(c.body).toBe("mine");
  });

  it("requireFreshRead=false allows blind writes (documented knob)", async () => {
    const loose = new KnowledgeBase(root, { guards: { requireFreshRead: false } });
    const c = await loose.writeConcept("/a.md", { type: "T" }, "blind", "Blind.", { actor: "test", runId: "run-x" });
    expect(c.body).toBe("blind");
  });

  it("new concepts need no read", async () => {
    const c = await kb.writeConcept("/fresh.md", { type: "T" }, "brand new", "Created.", {
      actor: "test",
      runId: "run-x",
    });
    expect(c.body).toBe("brand new");
  });
});

describe("rejections never touch derived state", () => {
  it("a rejected write leaves log.md and index.md unchanged", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "content", "Created.");
    const logBefore = await rawOf("log.md");
    const indexBefore = await rawOf("index.md");
    await rejected(kb.writeConcept("/a.md", { type: "T" }, "", "Wipe."));
    expect(await rawOf("log.md")).toBe(logBefore);
    expect(await rawOf("index.md")).toBe(indexBefore);
  });
});

describe("loadGuardConfig", () => {
  it("defaults are conservative", () => {
    expect(DEFAULT_GUARD_CONFIG).toMatchObject({
      maxLossRatio: 0.5,
      maxLossChars: 1000,
      sectionStrict: true,
      requireFreshRead: true,
    });
  });

  it("parses valid overrides", () => {
    const { config, warnings } = loadGuardConfig({
      GUARD_MAX_LOSS_RATIO: "0.7",
      GUARD_MAX_LOSS_CHARS: "500",
      GUARD_SECTION_STRICT: "false",
      GUARD_REQUIRE_FRESH_READ: "false",
      GUARD_HISTORY_RECORDS: "42",
    });
    expect(warnings).toEqual([]);
    expect(config).toMatchObject({
      maxLossRatio: 0.7,
      maxLossChars: 500,
      sectionStrict: false,
      requireFreshRead: false,
      historyRecords: 42,
    });
  });

  it("warns and keeps the default for junk (never a silent fallback)", () => {
    const { config, warnings } = loadGuardConfig({
      GUARD_MAX_LOSS_RATIO: "many",
      GUARD_MAX_LOSS_CHARS: "-5",
      GUARD_HISTORY_RECORDS: "0.5",
    });
    expect(warnings).toHaveLength(3);
    expect(config.maxLossRatio).toBe(DEFAULT_GUARD_CONFIG.maxLossRatio);
    expect(config.maxLossChars).toBe(DEFAULT_GUARD_CONFIG.maxLossChars);
    expect(config.historyRecords).toBe(DEFAULT_GUARD_CONFIG.historyRecords);
  });

  it("ignores empty values", () => {
    const { config, warnings } = loadGuardConfig({ GUARD_MAX_LOSS_RATIO: "  " });
    expect(warnings).toEqual([]);
    expect(config.maxLossRatio).toBe(DEFAULT_GUARD_CONFIG.maxLossRatio);
  });
});

describe("isValidOverride", () => {
  it("requires confirmed + a real reason", () => {
    expect(isValidOverride({ confirmed: true, reason: "a genuine reason" })).toBe(true);
    expect(isValidOverride({ confirmed: false, reason: "a genuine reason" })).toBe(false);
    expect(isValidOverride({ confirmed: true, reason: "short" })).toBe(false);
    expect(isValidOverride({ confirmed: true })).toBe(false);
    expect(isValidOverride(undefined)).toBe(false);
  });
});

describe("scanFences", () => {
  it("detects unclosed fences", () => {
    expect(scanFences("a\n```\nb").openAtEnd).toBe(true);
    expect(scanFences("a\n```\nb\n```\n").openAtEnd).toBe(false);
  });

  it("respects fence character and length", () => {
    expect(scanFences("````\n```\n````").openAtEnd).toBe(false); // inner ``` doesn't close ````
    expect(scanFences("~~~\n```\n~~~").openAtEnd).toBe(false);
    expect(scanFences("```\n~~~\n```").openAtEnd).toBe(false);
  });

  it("marks fenced lines (headings inside fences are not headings)", () => {
    const { fenced } = scanFences("text\n```js\n# not a heading\n```\nafter");
    expect(fenced).toEqual([false, true, true, true, false]);
  });
});

describe("evaluateBodyGuards (pure)", () => {
  it("reports every violation at once", () => {
    const violations = evaluateBodyGuards({
      existingBody: "x".repeat(3000),
      nextBody: "```js\ny",
      config: DEFAULT_GUARD_CONFIG,
    });
    expect(violations.map((v) => v.code)).toEqual(["CONTENT_LOSS", "UNBALANCED_FENCE"]);
  });

  it("empty result short-circuits further evaluation", () => {
    const violations = evaluateBodyGuards({
      existingBody: "x".repeat(3000),
      nextBody: "  ",
      config: DEFAULT_GUARD_CONFIG,
    });
    expect(violations.map((v) => v.code)).toEqual(["EMPTY_BODY"]);
  });
});
