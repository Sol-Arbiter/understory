import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeBase } from "../src/okf/index.js";
import { RunContext } from "../src/agent/run-context.js";
import { buildReadTools, buildWriteTools } from "../src/agent/tools.js";

let root: string;
let kb: KnowledgeBase;
let run: RunContext;
let filesChanged: Set<string>;
let readTools: ReturnType<typeof buildReadTools>;
let writeTools: ReturnType<typeof buildWriteTools>;

const callOpts = { toolCallId: "t1", messages: [] } as const;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-toolguards-"));
  kb = new KnowledgeBase(root);
  run = new RunContext(kb, { actor: "web-ui", profile: null });
  filesChanged = new Set<string>();
  readTools = buildReadTools(kb, undefined, run);
  writeTools = buildWriteTools(kb, filesChanged, undefined, run);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** Unwrap a tool result that must be a structured guard rejection. */
async function rejection(result: Promise<unknown>): Promise<{ code: string; message: string; hint: string }> {
  const value = (await result) as { rejected?: { code: string; message: string; hint: string } };
  if (!value || typeof value !== "object" || !("rejected" in value)) {
    throw new Error(`expected a rejection result, got: ${JSON.stringify(value)}`);
  }
  return value.rejected;
}

describe("read_concept", () => {
  it("returns the content revision and records it for the run", async () => {
    await kb.writeConcept("/a.md", { type: "T", title: "A" }, "content", "Created.");
    const result = (await readTools.read_concept.execute({ path: "/a.md" }, callOpts)) as {
      revision: string;
      body: string;
    };
    expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(result.body.trim()).toBe("content");
    // The run now knows the revision: a patch lands without NOT_READ.
    const patched = (await writeTools.patch_concept.execute(
      { path: "/a.md", frontmatter: { title: "A2" }, log_summary: "Retitled." },
      callOpts
    )) as { patched?: string };
    expect(patched.patched).toBe("/a.md");
  });
});

describe("write_concept through the guard layer", () => {
  it("creates a new concept and reports it", async () => {
    const result = (await writeTools.write_concept.execute(
      { path: "/facts/a.md", frontmatter: { type: "Fact" }, body: "alpha", log_summary: "Added A." },
      callOpts
    )) as { written?: string };
    expect(result.written).toBe("/facts/a.md");
    expect(filesChanged.has("/facts/a.md")).toBe(true);
  });

  it("returns a structured rejection for an empty body instead of throwing", async () => {
    const rejected = await rejection(
      writeTools.write_concept.execute(
        { path: "/facts/a.md", frontmatter: { type: "Fact" }, body: "", log_summary: "Empty." },
        callOpts
      )
    );
    expect(rejected.code).toBe("EMPTY_BODY");
    expect(rejected.hint.length).toBeGreaterThan(0);
    await expect(fs.access(path.join(root, "facts/a.md"))).rejects.toThrow();
    expect(filesChanged.size).toBe(0);
  });

  it("rejects an unread existing concept (NOT_READ) with a retry hint", async () => {
    await kb.writeConcept("/facts/a.md", { type: "Fact" }, "existing", "Created.");
    const rejected = await rejection(
      writeTools.write_concept.execute(
        { path: "/facts/a.md", frontmatter: { type: "Fact" }, body: "clobbered", log_summary: "Overwrite." },
        callOpts
      )
    );
    expect(rejected.code).toBe("NOT_READ");
    expect(rejected.hint).toContain("read_concept");
  });

  it("rejects a stale write after a concurrent change (STALE_REVISION)", async () => {
    await kb.writeConcept("/facts/a.md", { type: "Fact" }, "existing", "Created.");
    // The run reads the concept...
    await readTools.read_concept.execute({ path: "/facts/a.md" }, callOpts);
    // ...another writer lands first...
    await kb.writeConcept("/facts/a.md", { type: "Fact" }, "theirs", "Theirs.");
    // ...the run's write is checked against what it read, not what is on disk.
    const rejected = await rejection(
      writeTools.write_concept.execute(
        { path: "/facts/a.md", frontmatter: { type: "Fact" }, body: "mine", log_summary: "Mine." },
        callOpts
      )
    );
    expect(rejected.code).toBe("STALE_REVISION");
    const onDisk = await fs.readFile(path.join(root, "facts/a.md"), "utf-8");
    expect(onDisk).toContain("theirs");
  });

  it("applies an override-backed destructive write and records why", async () => {
    await kb.writeConcept("/facts/a.md", { type: "Fact" }, "x".repeat(2000), "Created.");
    await readTools.read_concept.execute({ path: "/facts/a.md" }, callOpts);
    const result = (await writeTools.write_concept.execute(
      {
        path: "/facts/a.md",
        frontmatter: { type: "Fact" },
        body: "short",
        log_summary: "Condensed.",
        override: { confirmed: true, reason: "Duplicate content removed on purpose." },
      },
      callOpts
    )) as { written?: string };
    expect(result.written).toBe("/facts/a.md");
    const records = await kb.mutationStore.all();
    expect(records.findLast((r) => r.result === "applied")?.override?.reason).toBe(
      "Duplicate content removed on purpose."
    );
  });
});

describe("patch_concept through the guard layer", () => {
  beforeEach(async () => {
    await kb.writeConcept(
      "/facts/a.md",
      { type: "Fact", title: "A" },
      "# Schema\n\ncol: int\n\n# Notes\n\nn\n",
      "Created."
    );
  });

  it("patches an existing section after a read", async () => {
    await readTools.read_concept.execute({ path: "/facts/a.md" }, callOpts);
    const result = (await writeTools.patch_concept.execute(
      {
        path: "/facts/a.md",
        replace_section: { heading: "Schema", content: "col: text" },
        log_summary: "Fixed schema.",
      },
      callOpts
    )) as { patched?: string };
    expect(result.patched).toBe("/facts/a.md");
    const c = await kb.readConcept("/facts/a.md");
    expect(c.body).toContain("col: text");
    expect(c.body).toContain("# Notes");
  });

  it("rejects a missing heading, and accepts it with when_absent: append", async () => {
    await readTools.read_concept.execute({ path: "/facts/a.md" }, callOpts);
    const rejected = await rejection(
      writeTools.patch_concept.execute(
        {
          path: "/facts/a.md",
          replace_section: { heading: "Examples", content: "none yet" },
          log_summary: "Add examples.",
        },
        callOpts
      )
    );
    expect(rejected.code).toBe("SECTION_NOT_FOUND");
    expect(rejected.hint).toContain("when_absent");

    const result = (await writeTools.patch_concept.execute(
      {
        path: "/facts/a.md",
        replace_section: { heading: "Examples", content: "none yet", when_absent: "append" },
        log_summary: "Add examples.",
      },
      callOpts
    )) as { patched?: string };
    expect(result.patched).toBe("/facts/a.md");
    const c = await kb.readConcept("/facts/a.md");
    expect(c.body).toContain("# Examples");
    expect(c.body).toContain("none yet");
  });
});

describe("delete_concept through the guard layer", () => {
  beforeEach(async () => {
    await kb.writeConcept("/facts/a.md", { type: "Fact" }, "content", "Created.");
  });

  it("rejects an unconfirmed delete with guidance", async () => {
    const rejected = await rejection(
      writeTools.delete_concept.execute({ path: "/facts/a.md", log_summary: "Delete." }, callOpts)
    );
    expect(rejected.code).toBe("DELETE_UNCONFIRMED");
    expect(rejected.hint).toContain("deprecated");
    await expect(fs.access(path.join(root, "facts/a.md"))).resolves.toBeUndefined();
  });

  it("deletes with a valid override", async () => {
    const result = (await writeTools.delete_concept.execute(
      {
        path: "/facts/a.md",
        log_summary: "Delete.",
        override: { confirmed: true, reason: "Concept was pure garbage data." },
      },
      callOpts
    )) as { deleted?: string };
    expect(result.deleted).toBe("/facts/a.md");
    await expect(fs.access(path.join(root, "facts/a.md"))).rejects.toThrow();
  });
});

describe("RunContext", () => {
  it("correlates history records with actor/profile/runId/tool", async () => {
    run = new RunContext(kb, { actor: "mcp-http", profile: "work", runId: "run-xyz" });
    writeTools = buildWriteTools(kb, filesChanged, undefined, run);
    await writeTools.write_concept.execute(
      { path: "/facts/a.md", frontmatter: { type: "Fact" }, body: "alpha", log_summary: "Added A." },
      callOpts
    );
    const records = await kb.mutationStore.all();
    expect(records[0]).toMatchObject({
      actor: "mcp-http",
      profile: "work",
      runId: "run-xyz",
      tool: "write_concept",
      result: "applied",
    });
  });

  it("normalizes paths so reads and writes key on the same revision entry", async () => {
    await kb.writeConcept("/facts/a.md", { type: "Fact" }, "content", "Created.");
    // Read with a relative-ish path, write with the canonical one.
    await readTools.read_concept.execute({ path: "facts/a.md" }, callOpts);
    const patched = (await writeTools.patch_concept.execute(
      { path: "/facts/a.md", frontmatter: { title: "B" }, log_summary: "Retitled." },
      callOpts
    )) as { patched?: string; rejected?: unknown };
    expect(patched.patched).toBe("/facts/a.md");
  });
});
