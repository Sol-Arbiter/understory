import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KnowledgeBase } from "@understory/core";
import { buildApp } from "../src/app.js";
import { singleMemoryHost } from "../src/host.js";

let root: string;
let kb: KnowledgeBase;
let app: http.Server;

const port = (server: http.Server) => (server.address() as AddressInfo).port;
const url = (p: string) => `http://127.0.0.1:${port(app)}${p}`;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-history-"));
  kb = new KnowledgeBase(root);
  app = buildApp(singleMemoryHost(kb, undefined)).listen(0);
});

afterEach(async () => {
  app.closeAllConnections();
  await new Promise((r) => app.close(r));
  await fs.rm(root, { recursive: true, force: true });
});

/** An agent-run style mutation (revision-checked, attributed). */
async function agentWrite(p: string, body: string, runId: string) {
  const read = await kb.readConcept(p);
  return kb.writeConcept(p, { type: "Fact", title: p }, body, `Wrote ${p}.`, {
    actor: "web-ui",
    runId,
    tool: "write_concept",
    revision: read.revision,
  });
}

describe("cache policy", () => {
  it("marks KB routes no-store so neither browsers nor the PWA shell cache them", async () => {
    const res = await fetch(url("/api/guards"));
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("GET /api/guards", () => {
  it("reports the effective guard configuration", async () => {
    const res = await fetch(url("/api/guards"));
    const body = (await res.json()) as { config: Record<string, unknown> };
    expect(res.status).toBe(200);
    expect(body.config).toMatchObject({ maxLossRatio: 0.5, maxLossChars: 1000, sectionStrict: true });
  });
});

describe("GET /api/history", () => {
  it("lists records newest-first with filters and pagination", async () => {
    await kb.writeConcept("/a.md", { type: "Fact" }, "a1", "Created a.");
    await agentWrite("/a.md", "a2", "run-1");
    await kb.writeConcept("/b.md", { type: "Fact" }, "b1", "Created b.");

    const all = (await (await fetch(url("/api/history"))).json()) as {
      records: { path: string; at: string }[];
      nextBeforeId: string | null;
    };
    expect(all.records.map((r) => r.path)).toEqual(["/b.md", "/a.md", "/a.md"]);
    expect(all.nextBeforeId).toBeNull();

    const onlyA = (await (await fetch(url("/api/history?path=/a.md"))).json()) as {
      records: { path: string }[];
    };
    expect(onlyA.records).toHaveLength(2);
    expect(onlyA.records.every((r) => r.path === "/a.md")).toBe(true);

    const applied = (await (
      await fetch(url("/api/history?result=applied&actor=web-ui"))
    ).json()) as { records: { actor: string }[] };
    expect(applied.records.every((r) => r.actor === "web-ui")).toBe(true);

    const page = (await (await fetch(url("/api/history?limit=1"))).json()) as {
      records: { id: string }[];
      nextBeforeId: string | null;
    };
    expect(page.records).toHaveLength(1);
    expect(page.nextBeforeId).toBe(page.records[0].id);
    const nextPage = (await (
      await fetch(url(`/api/history?limit=1&beforeId=${page.nextBeforeId}`))
    ).json()) as { records: { id: string }[] };
    expect(nextPage.records).toHaveLength(1);
    expect(nextPage.records[0].id).not.toBe(page.records[0].id);
  });

  it("records rejected mutations with their violations", async () => {
    await kb.writeConcept("/a.md", { type: "Fact" }, "x".repeat(2000), "Created.");
    await expect(
      kb.writeConcept("/a.md", { type: "Fact" }, "tiny", "Shrink.")
    ).rejects.toMatchObject({ code: "CONTENT_LOSS" });

    const rejected = (await (
      await fetch(url("/api/history?result=rejected"))
    ).json()) as { records: { result: string; violations?: { code: string }[] }[] };
    expect(rejected.records).toHaveLength(1);
    expect(rejected.records[0].result).toBe("rejected");
    expect(rejected.records[0].violations?.[0].code).toBe("CONTENT_LOSS");
  });
});

describe("GET /api/history/:id", () => {
  it("returns the record with a rendered diff", async () => {
    await kb.writeConcept("/a.md", { type: "Fact" }, "line one\nline two\n", "Created.");
    await agentWrite("/a.md", "line one\nLINE TWO\n", "run-1");

    const list = (await (await fetch(url("/api/history?path=/a.md"))).json()) as {
      records: { id: string; result: string }[];
    };
    const id = list.records[0].id;
    const detail = (await (await fetch(url(`/api/history/${id}`))).json()) as {
      record: { id: string };
      hasBefore: boolean;
      hasAfter: boolean;
      hunks: { lines: { type: string; text: string }[] }[] | null;
    };
    expect(detail.record.id).toBe(id);
    expect(detail.hasBefore).toBe(true);
    expect(detail.hasAfter).toBe(true);
    const symbol: Record<string, string> = { context: " ", added: "+", removed: "-" };
    const flat = detail.hunks!.flatMap((h) => h.lines.map((l) => `${symbol[l.type]}${l.text}`));
    expect(flat).toContain("-line two");
    expect(flat).toContain("+LINE TWO");
  });

  it("rejected records carry no diff — violations tell the story", async () => {
    await kb.writeConcept("/a.md", { type: "Fact" }, "content", "Created.");
    await expect(kb.deleteConcept("/a.md", "Delete.")).rejects.toMatchObject({
      code: "DELETE_UNCONFIRMED",
    });
    const list = (await (await fetch(url("/api/history?result=rejected"))).json()) as {
      records: { id: string }[];
    };
    const detail = (await (await fetch(url(`/api/history/${list.records[0].id}`))).json()) as {
      hunks: unknown;
      record: { violations?: { code: string }[] };
    };
    expect(detail.hunks).toBeNull();
    expect(detail.record.violations?.[0].code).toBe("DELETE_UNCONFIRMED");
  });

  it("404s for unknown ids", async () => {
    const res = await fetch(url("/api/history/nope123"));
    expect(res.status).toBe(404);
  });
});

describe("GET /api/history/:id/content", () => {
  it("serves the retained before/after content and 404s when absent", async () => {
    await kb.writeConcept("/a.md", { type: "Fact" }, "v1", "Created.");
    await agentWrite("/a.md", "v2", "run-1");
    const list = (await (await fetch(url("/api/history?path=/a.md"))).json()) as {
      records: { id: string }[];
    };
    const id = list.records[0].id;

    const before = (await (await fetch(url(`/api/history/${id}/content?which=before`))).json()) as {
      content: string;
      hash: string;
    };
    expect(before.content).toContain("v1");
    expect(before.hash).toMatch(/^[a-f0-9]{64}$/);

    const after = (await (await fetch(url(`/api/history/${id}/content?which=after`))).json()) as {
      content: string;
    };
    expect(after.content).toContain("v2");

    // The creation record has no before content.
    const creationId = list.records[1].id;
    const res = await fetch(url(`/api/history/${creationId}/content?which=before`));
    expect(res.status).toBe(404);
  });
});

describe("GET /api/history/versions", () => {
  it("lists distinct versions newest-first with the current one marked", async () => {
    await kb.writeConcept("/a.md", { type: "Fact" }, "v1", "Created.");
    await agentWrite("/a.md", "v2", "run-1");
    await agentWrite("/a.md", "v3", "run-2");

    const res = await fetch(url("/api/history/versions?path=/a.md"));
    const body = (await res.json()) as {
      currentHash: string | null;
      versions: { hash: string; label: string; current: boolean; restorable: boolean }[];
    };
    expect(res.status).toBe(200);
    expect(body.versions.length).toBeGreaterThanOrEqual(3);
    expect(body.versions.filter((v) => v.current)).toHaveLength(1);
    expect(body.versions.every((v) => v.restorable)).toBe(true);
    const hashes = body.versions.map((v) => v.hash);
    expect(new Set(hashes).size).toBe(hashes.length); // deduped
    // Newest first: v3's content leads.
    expect(body.versions[0].current).toBe(true);
  });

  it("400s without a path", async () => {
    const res = await fetch(url("/api/history/versions"));
    expect(res.status).toBe(400);
  });
});

describe("POST /api/restore", () => {
  it("restores a previous version as a recorded mutation", async () => {
    await kb.writeConcept("/a.md", { type: "Fact", title: "A" }, "v1 body", "Created.");
    await agentWrite("/a.md", "v2 body", "run-1");
    const versions = (await (
      await fetch(url("/api/history/versions?path=/a.md"))
    ).json()) as { versions: { hash: string; current: boolean }[] };
    // Oldest version = the original creation; never the current one.
    const target = versions.versions[versions.versions.length - 1];
    const currentHash = (await kb.readConcept("/a.md")).revision;

    const res = await fetch(url("/api/restore"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "/a.md", snapshotHash: target.hash, expectedCurrentHash: currentHash, reason: "v2 was wrong." }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string; revision: string };
    expect(body.path).toBe("/a.md");

    const concept = await kb.readConcept("/a.md");
    expect(concept.body).toContain("v1 body");
    expect(concept.revision).toBe(body.revision);

    // The restore is itself in the history.
    const history = (await (await fetch(url("/api/history?path=/a.md"))).json()) as {
      records: { action: string; actor: string; tool: string }[];
    };
    expect(history.records[0]).toMatchObject({ action: "Restore", actor: "web-ui", tool: "restore" });
  });

  it("409s when the document changed since the caller read it", async () => {
    await kb.writeConcept("/a.md", { type: "Fact" }, "v1", "Created.");
    await agentWrite("/a.md", "v2", "run-1");
    const versions = (await (
      await fetch(url("/api/history/versions?path=/a.md"))
    ).json()) as { versions: { hash: string; current: boolean }[] };
    const target = versions.versions.find((v) => !v.current)!;

    // Caller holds a stale revision (simulating a page left open across a change).
    const res = await fetch(url("/api/restore"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "/a.md",
        snapshotHash: target.hash,
        expectedCurrentHash: "0".repeat(64),
        reason: "Restore v1 please.",
      }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; currentHash: string | null };
    expect(body.error).toContain("changed since");
    expect(body.currentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("validates input", async () => {
    const post = (body: unknown) =>
      fetch(url("/api/restore"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post({ path: "/a.md", snapshotHash: "nope", reason: "valid reason here" })).status).toBe(400);
    expect(
      (await post({ path: "/a.md", snapshotHash: "f".repeat(64), reason: "short" })).status
    ).toBe(400);
    expect((await post({ snapshotHash: "f".repeat(64), reason: "valid reason here" })).status).toBe(400);
    expect(
      (await post({ path: "/a.md", snapshotHash: "f".repeat(64), reason: "valid reason here" })).status
    ).toBe(404); // snapshot not retained
  });
});
