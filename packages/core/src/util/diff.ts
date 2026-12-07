/**
 * A small, self-contained unified diff — no dependencies, good enough for
 * human-readable markdown documents (the history UI renders this).
 *
 * Line-based LCS with common prefix/suffix trimming. The DP table is capped:
 * beyond the cap the middle is reported as remove-all/add-all rather than
 * burning memory on a pathological pair of documents.
 */

export interface DiffLine {
  type: "context" | "added" | "removed";
  text: string;
  /** 1-based line number in the old document (context/removed). */
  aLine?: number;
  /** 1-based line number in the new document (context/added). */
  bLine?: number;
}

export interface DiffHunk {
  /** 1-based start line in each document. */
  aStart: number;
  bStart: number;
  aCount: number;
  bCount: number;
  lines: DiffLine[];
}

const DP_CELL_CAP = 4_000_000;

/**
 * Unified diff of two texts, as hunks with `context` lines around each
 * change. Identical texts produce no hunks.
 */
export function unifiedDiff(aText: string, bText: string, context = 3): DiffHunk[] {
  const a = aText.length === 0 ? [] : aText.split("\n");
  const b = bText.length === 0 ? [] : bText.split("\n");

  // Edit script over the whole documents, built from the trimmed middle.
  const script: DiffLine[] = buildScript(a, b);
  if (script.every((l) => l.type === "context")) return [];

  // Mark changed positions, then group into hunks with context.
  const changed = script.map((l, i) => ({ line: l, i })).filter((x) => x.line.type !== "context");
  const hunks: DiffHunk[] = [];
  let current: { start: number; end: number } | null = null;
  for (const { i } of changed) {
    const from = Math.max(0, i - context);
    const to = Math.min(script.length - 1, i + context);
    if (current && from <= current.end + 1) {
      current.end = Math.max(current.end, to);
    } else {
      if (current) hunks.push(makeHunk(script, current.start, current.end, a, b));
      current = { start: from, end: to };
    }
  }
  if (current) hunks.push(makeHunk(script, current.start, current.end, a, b));
  return hunks;
}

function makeHunk(
  script: DiffLine[],
  start: number,
  end: number,
  a: string[],
  b: string[]
): DiffHunk {
  const lines = script.slice(start, end + 1);
  let aCursor = 0;
  let bCursor = 0;
  // Position of the first script line before `start` gives the hunk's anchors.
  for (let i = 0; i < start; i++) {
    if (script[i].type !== "added") aCursor++;
    if (script[i].type !== "removed") bCursor++;
  }
  const numbered = lines.map((l) => {
    const out = { ...l };
    if (l.type !== "added") out.aLine = ++aCursor;
    if (l.type !== "removed") out.bLine = ++bCursor;
    return out;
  });
  // Recompute anchors from the numbered lines.
  const firstOld = numbered.find((l) => l.type !== "added");
  const firstNew = numbered.find((l) => l.type !== "removed");
  return {
    aStart: firstOld?.aLine ?? aCursor + 1,
    bStart: firstNew?.bLine ?? bCursor + 1,
    aCount: numbered.filter((l) => l.type !== "added").length,
    bCount: numbered.filter((l) => l.type !== "removed").length,
    lines: numbered,
  };
}

/** Full edit script (context/added/removed, in order) from LCS. */
function buildScript(a: string[], b: string[]): DiffLine[] {
  // Trim the common prefix/suffix — most real edits touch a small middle.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  const script: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) script.push({ type: "context", text: a[i] });

  if (midA.length * midB.length > DP_CELL_CAP) {
    // Pathological pair: report replace-all instead of exhausting memory.
    for (const text of midA) script.push({ type: "removed", text });
    for (const text of midB) script.push({ type: "added", text });
  } else {
    const lcs = lcsTable(midA, midB);
    // Forward backtracking over the suffix-convention table: lcs[i][j] is
    // the LCS of midA[i..] and midB[j..]. On a tie, the removal goes first —
    // a replaced block reads removed-lines-then-added-lines, the
    // unified-diff convention.
    const middle: DiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        middle.push({ type: "context", text: midA[i] });
        i++;
        j++;
      } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
        middle.push({ type: "removed", text: midA[i] });
        i++;
      } else {
        middle.push({ type: "added", text: midB[j] });
        j++;
      }
    }
    while (i < midA.length) {
      middle.push({ type: "removed", text: midA[i++] });
    }
    while (j < midB.length) {
      middle.push({ type: "added", text: midB[j++] });
    }
    script.push(...middle);
  }

  for (let i = 0; i < suffix; i++) script.push({ type: "context", text: a[a.length - suffix + i] });
  return script;
}

/** Classic LCS length table (rows = midA positions, cols = midB positions). */
function lcsTable(a: string[], b: string[]): number[][] {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0)
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  return dp;
}
