import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const { generateText } = vi.hoisted(() => ({ generateText: vi.fn() }));

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return { ...actual, generateText, streamText: vi.fn(), stepCountIs: vi.fn(() => vi.fn()) };
});

vi.mock("../src/providers/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/providers/index.js")>();
  return { ...actual, createModel: vi.fn(async () => ({ modelId: "test-model" })) };
});

import { runMutation } from "../src/agent/agent.js";
import { KnowledgeBase } from "../src/okf/index.js";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-agentrb-"));
  generateText.mockReset();
  process.env.LLM_API_BASE_URL = "http://localhost:1234/v1";
  process.env.LLM_API_KEY = "test";
  process.env.LLM_API_FORMAT = "openai";
  process.env.LLM_MODEL = "test-model";
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  delete process.env.LLM_API_BASE_URL;
  delete process.env.LLM_API_KEY;
  delete process.env.LLM_API_FORMAT;
  delete process.env.LLM_MODEL;
});

async function exists(rel: string): Promise<boolean> {
  try {
    await fs.access(path.join(root, rel));
    return true;
  } catch {
    return false;
  }
}

const writeA = {
  path: "/facts/a.md",
  frontmatter: { type: "Fact", title: "A" },
  body: "alpha",
  log_summary: "Added A.",
};

describe("runMutation rolls incomplete runs back", () => {
  it("removes files a crashed run created", async () => {
    generateText.mockImplementation(async ({ tools }) => {
      await tools.write_concept.execute(writeA, { toolCallId: "c1", messages: [] });
      throw new Error("provider exploded");
    });

    const outcome = await runMutation(new KnowledgeBase(root), "Record A");

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe("partial");
      expect(outcome.error).toContain("provider exploded");
      expect(outcome.error).toContain("Reverted 1 file(s)");
    }
    expect(await exists("facts/a.md")).toBe(false);
  });

  it("restores the original content of a file a crashed run overwrote", async () => {
    const kb = new KnowledgeBase(root);
    await kb.writeConcept("/facts/a.md", { type: "Fact", title: "A" }, "original body", "Created.");

    generateText.mockImplementation(async ({ tools }) => {
      await tools.read_concept.execute({ path: "/facts/a.md" }, { toolCallId: "r1", messages: [] });
      await tools.write_concept.execute(
        { ...writeA, body: "clobbered by the run" },
        { toolCallId: "c1", messages: [] }
      );
      throw new Error("connection reset");
    });

    const outcome = await runMutation(kb, "Update A");

    expect(outcome.ok).toBe(false);
    const raw = await fs.readFile(path.join(root, "facts/a.md"), "utf-8");
    expect(raw).toContain("original body");
    expect(raw).not.toContain("clobbered");

    // The rollback is visible in the mutation history.
    const records = await kb.mutationStore.all();
    expect(records.some((r) => r.action === "Restore" && r.actor === "rollback")).toBe(true);
    const log = await fs.readFile(path.join(root, "log.md"), "utf-8");
    expect(log).toContain("Reverted incomplete changes");
  });

  it("rolls back a truncated response (finishReason: length)", async () => {
    generateText.mockImplementation(async ({ tools }) => {
      await tools.write_concept.execute(writeA, { toolCallId: "c1", messages: [] });
      return { text: "", steps: [{}], finishReason: "length" };
    });

    const outcome = await runMutation(new KnowledgeBase(root), "Record A");

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("finishReason: length");
    expect(await exists("facts/a.md")).toBe(false);
  });

  it("rolls back an aborted run", async () => {
    const abort = new AbortController();
    generateText.mockImplementation(async ({ tools }) => {
      await tools.write_concept.execute(writeA, { toolCallId: "c1", messages: [] });
      abort.abort();
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });

    const outcome = await runMutation(new KnowledgeBase(root), "Record A", {
      abortSignal: abort.signal,
    });

    expect(outcome.ok).toBe(false);
    expect(await exists("facts/a.md")).toBe(false);
  });

  it("keeps the files of a run that finished cleanly", async () => {
    generateText.mockImplementation(async ({ tools }) => {
      await tools.write_concept.execute(writeA, { toolCallId: "c1", messages: [] });
      return { text: "Recorded A.", steps: [{}], finishReason: "stop" };
    });

    const outcome = await runMutation(new KnowledgeBase(root), "Record A");

    expect(outcome.ok).toBe(true);
    expect(await exists("facts/a.md")).toBe(true);
    if (outcome.ok) expect(outcome.result.runId).toMatch(/^run-/);
  });

  it("a rolled-back run leaves no stray temp files and a clean tree", async () => {
    generateText.mockImplementation(async ({ tools }) => {
      await tools.write_concept.execute(writeA, { toolCallId: "c1", messages: [] });
      throw new Error("boom");
    });

    await runMutation(new KnowledgeBase(root), "Record A");

    const entries = await fs.readdir(path.join(root, "facts"), { withFileTypes: true }).catch(() => []);
    // facts/ held only a.md + its generated index.md; the rollback removed a.md,
    // so the husk dir may or may not remain — but nothing dot-tmp may.
    for (const e of entries) expect(e.name.startsWith(".")).toBe(false);
    const rootEntries = await fs.readdir(root);
    for (const e of rootEntries) expect(e.startsWith(".")).toBe(e.startsWith(".understory") || e.startsWith(".traces"));
  });
});
