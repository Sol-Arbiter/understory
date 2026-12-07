import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BundleError,
  KnowledgeBase,
  SnapshotNotFoundError,
  StaleRestoreError,
  MutationStore,
} from "../src/okf/index.js";

let root: string;
let kb: KnowledgeBase;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-rollback-"));
  kb = new KnowledgeBase(root);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function rawOf(rel: string): Promise<string> {
  return fs.readFile(path.join(root, rel), "utf-8");
}

const OVERRIDE = { confirmed: true, reason: "Test-confirmed destructive operation." };

describe("rollbackRun", () => {
  it("restores updated files and removes files the run created", async () => {
    await kb.writeConcept("/a.md", { type: "T", title: "A" }, "original a", "Created a.");

    const runId = "run-test-1";
    const readA = await kb.readConcept("/a.md");
    await kb.writeConcept("/a.md", { type: "T", title: "A" }, "run wrote this", "Updated a.", {
      actor: "test",
      runId,
      tool: "write_concept",
      revision: readA.revision,
    });
    await kb.writeConcept("/b.md", { type: "T", title: "B" }, "run created b", "Created b.", {
      actor: "test",
      runId,
      tool: "write_concept",
    });

    const report = await kb.rollbackRun(runId);

    expect(report.restored.sort()).toEqual(["/a.md", "/b.md"]);
    expect(report.conflicts).toEqual([]);
    expect(await rawOf("a.md")).toContain("original a");
    await expect(fs.access(path.join(root, "b.md"))).rejects.toThrow();

    // The rollback itself is recorded, and the log tells the story.
    const records = await kb.mutationStore.all();
    const restoreRecs = records.filter((r) => r.action === "Restore");
    expect(restoreRecs).toHaveLength(2);
    expect(restoreRecs.every((r) => r.actor === "rollback" && r.rollbackOf?.length === 1)).toBe(true);
    const log = await rawOf("log.md");
    expect(log).toContain("Reverted incomplete changes from run run-test-1");
  });

  it("leaves files that changed after the run untouched (CAS)", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "original", "Created.");
    const runId = "run-test-2";
    const read = await kb.readConcept("/a.md");
    await kb.writeConcept("/a.md", { type: "T" }, "run wrote", "Updated.", {
      runId,
      revision: read.revision,
    });
    // A later, unrelated writer changes the file again.
    await kb.writeConcept("/a.md", { type: "T" }, "someone else's edit", "Later edit.");

    const report = await kb.rollbackRun(runId);

    expect(report.restored).toEqual([]);
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0].path).toBe("/a.md");
    expect(await rawOf("a.md")).toContain("someone else's edit");
  });

  it("is idempotent — a second rollback is a no-op, not a conflict", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "original", "Created.");
    const runId = "run-test-3";
    const read = await kb.readConcept("/a.md");
    await kb.writeConcept("/a.md", { type: "T" }, "run wrote", "Updated.", {
      runId,
      revision: read.revision,
    });

    const first = await kb.rollbackRun(runId);
    const second = await kb.rollbackRun(runId);

    expect(first.restored).toEqual(["/a.md"]);
    expect(second.restored).toEqual(["/a.md"]); // already at pre-run content
    expect(second.conflicts).toEqual([]);
    expect(await rawOf("a.md")).toContain("original");
  });

  it("ignores other runs' changes and its own rollback entries", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "original", "Created.");
    let rev = (await kb.readConcept("/a.md")).revision;
    await kb.writeConcept("/a.md", { type: "T" }, "run one", "Run1.", { runId: "run-one", revision: rev });
    rev = (await kb.readConcept("/a.md")).revision;
    await kb.writeConcept("/a.md", { type: "T" }, "run two", "Run2.", { runId: "run-two", revision: rev });

    const report = await kb.rollbackRun("run-one");

    // run-two wrote after run-one; its content stands, run-one's CAS fails.
    expect(report.restored).toEqual([]);
    expect(report.conflicts).toHaveLength(1);
    expect(await rawOf("a.md")).toContain("run two");

    // Rolling back run-two restores run-one's content (the pre-run state for it).
    const report2 = await kb.rollbackRun("run-two");
    expect(report2.restored).toEqual(["/a.md"]);
    expect(await rawOf("a.md")).toContain("run one");
  });

  it("a rollback of a run that changed nothing is empty", async () => {
    const report = await kb.rollbackRun("run-nothing");
    expect(report).toEqual({ restored: [], conflicts: [] });
  });
});

describe("restoreVersion", () => {
  it("restores a previous version as a new recorded mutation", async () => {
    await kb.writeConcept("/a.md", { type: "T", title: "A" }, "version one", "Created.");
    await kb.writeConcept("/a.md", { type: "T", title: "A" }, "version two", "Updated.");

    const records = await kb.mutationStore.all();
    const update = records.find((r) => r.summary === "Updated.");
    expect(update?.beforeHash).toMatch(/^[a-f0-9]{64}$/);

    const current = await kb.readConcept("/a.md");
    const restored = await kb.restoreVersion("/a.md", update!.beforeHash!, {
      reason: "Version two was wrong.",
      expectedCurrentHash: current.revision,
      actor: "web-ui",
    });

    expect(restored.body.trim()).toBe("version one");
    expect(await rawOf("a.md")).toContain("version one");

    // A restore is a NEW record — history is append-only, never rewritten.
    const after = await kb.mutationStore.all();
    expect(after.length).toBeGreaterThan(records.length);
    const restoreRec = after[after.length - 1];
    expect(restoreRec.action).toBe("Restore");
    expect(restoreRec.tool).toBe("restore");
    expect(restoreRec.actor).toBe("web-ui");
    expect(restoreRec.override?.reason).toBe("Version two was wrong.");
    expect(restoreRec.afterHash).toMatch(/^[a-f0-9]{64}$/);
    // The pre-restore content was snapshotted too (restores are reversible).
    expect(await kb.mutationStore.hasSnapshot(restoreRec.beforeHash!)).toBe(true);
    expect(await rawOf("log.md")).toContain("Restored");
  });

  it("refuses when the document changed since the caller read it", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "v1", "Created.");
    const readV1 = await kb.readConcept("/a.md");
    await kb.writeConcept("/a.md", { type: "T" }, "v2", "Updated.");
    const records = await kb.mutationStore.all();
    const v1Hash = records.find((r) => r.summary === "Updated.")!.beforeHash!;

    // The caller read v1; meanwhile someone else wrote v2.
    await expect(
      kb.restoreVersion("/a.md", v1Hash, {
        reason: "Back to v1.",
        expectedCurrentHash: readV1.revision, // stale: the file is v2 now
      })
    ).rejects.toThrow(StaleRestoreError);
    expect(await rawOf("a.md")).toContain("v2");
  });

  it("re-creates a deleted document from its snapshot", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "v1 body", "Created.");
    const records = await kb.mutationStore.all();
    // Delete records the pre-delete content (v1) as beforeHash.
    await kb.deleteConcept("/a.md", "Deleted.", { override: OVERRIDE });
    const del = (await kb.mutationStore.all()).find((r) => r.action === "Deletion")!;

    const restored = await kb.restoreVersion("/a.md", del.beforeHash!, {
      reason: "Deletion was a mistake.",
    });
    expect(restored.body.trim()).toBe("v1 body");
    expect(restored.frontmatter.type).toBe("T");
  });

  it("throws SnapshotNotFoundError for unknown hashes", async () => {
    await expect(
      kb.restoreVersion("/a.md", "f".repeat(64), { reason: "Nope." })
    ).rejects.toThrow(SnapshotNotFoundError);
  });

  it("refuses a snapshot without valid concept frontmatter", async () => {
    const hash = await kb.mutationStore.writeSnapshot("---\nnoType: yes\n---\nbody\n");
    await expect(kb.restoreVersion("/a.md", hash, { reason: "Bad snapshot." })).rejects.toThrow(
      BundleError
    );
  });
});

describe("MutationStore", () => {
  it("deduplicates snapshots by content hash", async () => {
    const store = new MutationStore(root);
    const h1 = await store.writeSnapshot("same content");
    const h2 = await store.writeSnapshot("same content");
    expect(h1).toBe(h2);
    const files = await fs.readdir(path.join(root, ".understory", "snapshots"));
    expect(files).toHaveLength(1);
  });

  it("lists records newest-first with path filter and pagination", async () => {
    const store = new MutationStore(root);
    for (const p of ["/a.md", "/b.md", "/a.md"]) {
      await store.append({
        action: "Update",
        result: "applied",
        path: p,
        actor: "test",
        summary: `touched ${p}`,
      });
    }
    const all = await store.list();
    expect(all.map((r) => r.path)).toEqual(["/a.md", "/b.md", "/a.md"]);
    const onlyA = await store.list({ path: "/a.md" });
    expect(onlyA).toHaveLength(2);
    const page = await store.list({ limit: 1, beforeId: all[1].id });
    expect(page).toHaveLength(1);
    expect(page[0].path).toBe("/a.md");
  });

  it("prunes old records and unreferenced snapshots", async () => {
    const store = new MutationStore(root, 3);
    const hashes: string[] = [];
    for (let i = 0; i < 5; i++) {
      const h = await store.writeSnapshot(`content-${i}`);
      hashes.push(h);
      await store.append({
        action: "Update",
        result: "applied",
        path: `/${i}.md`,
        actor: "test",
        summary: `write ${i}`,
        beforeHash: h, // every record references the snapshot made before it
      });
    }
    const records = await store.all();
    expect(records).toHaveLength(3);
    expect(records.map((r) => r.path)).toEqual(["/2.md", "/3.md", "/4.md"]);
    // Only the surviving records' beforeHash snapshots remain.
    const files = (await fs.readdir(path.join(root, ".understory", "snapshots"))).sort();
    expect(files).toEqual([hashes[2], hashes[3], hashes[4]].sort());
  });

  it("skips corrupt history lines instead of losing the record set", async () => {
    const store = new MutationStore(root);
    await store.append({ action: "Update", result: "applied", path: "/a.md", actor: "t", summary: "ok" });
    await fs.appendFile(path.join(root, ".understory", "history.jsonl"), "{corrupt\n", "utf-8");
    await store.append({ action: "Update", result: "applied", path: "/b.md", actor: "t", summary: "ok2" });
    const records = await store.all();
    expect(records.map((r) => r.path)).toEqual(["/a.md", "/b.md"]);
  });

  it("history lives under .understory and is invisible to the OKF tree", async () => {
    await kb.writeConcept("/a.md", { type: "T" }, "content", "Created.");
    await expect(fs.access(path.join(root, ".understory", "history.jsonl"))).resolves.toBeUndefined();
    const tree = await kb.listTree();
    const names = JSON.stringify(tree);
    expect(names).not.toContain(".understory");
    // Conformance does not know about — and does not mind — the dot-dir.
    const report = await kb.validate();
    expect(report.conformant).toBe(true);
  });
});
