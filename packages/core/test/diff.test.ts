import { describe, expect, it } from "vitest";
import { unifiedDiff } from "../src/util/diff.js";

/** Flatten hunks to prefixed lines for readable assertions. */
function flat(hunks: ReturnType<typeof unifiedDiff>): string[] {
  return hunks.flatMap((h) =>
    h.lines.map((l) => `${l.type === "added" ? "+" : l.type === "removed" ? "-" : " "}${l.text}`)
  );
}

describe("unifiedDiff", () => {
  it("identical texts produce no hunks", () => {
    expect(unifiedDiff("a\nb\n", "a\nb\n")).toEqual([]);
    expect(unifiedDiff("", "")).toEqual([]);
  });

  it("reports a changed line with correct 1-based positions", () => {
    const hunks = unifiedDiff("one\ntwo\nthree", "one\nTWO\nthree");
    expect(hunks).toHaveLength(1);
    const h = hunks[0];
    expect(h.aStart).toBe(1); // context starts at line 1
    expect(h.bStart).toBe(1);
    expect(flat(hunks)).toEqual([" one", "-two", "+TWO", " three"]);
    const changed = h.lines.find((l) => l.type === "removed")!;
    expect(changed.aLine).toBe(2);
    expect(h.lines.find((l) => l.type === "added")!.bLine).toBe(2);
  });

  it("counts hunk spans", () => {
    const hunks = unifiedDiff("a\nb\nc", "a\nx\nc");
    expect(hunks[0]).toMatchObject({ aCount: 3, bCount: 3 });
  });

  it("handles insertion at the very start (no old lines in hunk)", () => {
    const hunks = unifiedDiff("b", "a\nb");
    expect(flat(hunks)).toEqual(["+a", " b"]);
    expect(hunks[0].aStart).toBe(1);
    expect(hunks[0].bStart).toBe(1);
  });

  it("handles deletion at the very end (hunk anchors into the short doc)", () => {
    const hunks = unifiedDiff("a\nb", "a");
    expect(flat(hunks)).toEqual([" a", "-b"]);
    expect(hunks[0].aStart).toBe(1);
    expect(hunks[0].bStart).toBe(1); // the context line "a" is line 1 of the new doc
  });

  it("treats empty→text as pure creation and text→empty as pure deletion", () => {
    expect(flat(unifiedDiff("", "hello"))).toEqual(["+hello"]);
    expect(flat(unifiedDiff("hello", ""))).toEqual(["-hello"]);
  });

  it("merges changes closer than 2*context into one hunk", () => {
    const a = Array.from({ length: 20 }, (_, i) => `line${i}`);
    const b = [...a];
    b[2] = "LINE2";
    b[5] = "LINE5"; // within 3 lines of the first change → same hunk
    const hunks = unifiedDiff(a.join("\n"), b.join("\n"));
    expect(hunks).toHaveLength(1);
  });

  it("splits changes farther than 2*context into separate hunks", () => {
    const a = Array.from({ length: 40 }, (_, i) => `line${i}`);
    const b = [...a];
    b[2] = "LINE2";
    b[30] = "LINE30";
    const hunks = unifiedDiff(a.join("\n"), b.join("\n"));
    expect(hunks).toHaveLength(2);
    expect(hunks[0].aStart).toBeLessThan(hunks[1].aStart);
  });

  it("keeps untouched middle lines out of the diff", () => {
    const a = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n");
    const b = a.replace("line50", "LINE50");
    const hunks = unifiedDiff(a, b);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].lines.filter((l) => l.type === "context")).toHaveLength(6);
  });

  it("respects a custom context width", () => {
    const a = Array.from({ length: 30 }, (_, i) => `line${i}`);
    const b = [...a];
    b[15] = "LINE15";
    // context lines + the replaced block (1 removed + 1 added) + context lines
    expect(unifiedDiff(a.join("\n"), b.join("\n"), 1)[0].lines).toHaveLength(4);
    expect(unifiedDiff(a.join("\n"), b.join("\n"), 5)[0].lines).toHaveLength(12);
  });

  it("handles fully disjoint documents (LCS under the DP cap)", () => {
    // 1200x1200 = 1.44M cells — under the 4M cap, so this exercises the real
    // LCS backtracking end to end.
    const a = Array.from({ length: 1200 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 1200 }, (_, i) => `b${i}`);
    const hunks = unifiedDiff(a.join("\n"), b.join("\n"));
    const removed = hunks.flatMap((h) => h.lines).filter((l) => l.type === "removed");
    expect(removed).toHaveLength(1200);
  });
});
