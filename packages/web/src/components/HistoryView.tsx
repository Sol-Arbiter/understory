import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  ApiError,
  type DiffHunk,
  type HistoryDetail,
  type MutationRecord,
  type VersionInfo,
} from "../api";
import { useIsMobile } from "../useIsMobile";

const RESULT_STYLES: Record<MutationRecord["result"], string> = {
  applied: "bg-emerald-900/60 text-emerald-300",
  rejected: "bg-red-900/60 text-red-300",
  "rolled-back": "bg-amber-900/60 text-amber-300",
};

const ACTION_STYLES: Record<MutationRecord["action"], string> = {
  Creation: "bg-emerald-950 text-emerald-300 border border-emerald-900",
  Update: "bg-cyan-950 text-cyan-300 border border-cyan-900",
  Deletion: "bg-red-950 text-red-300 border border-red-900",
  Restore: "bg-purple-950 text-purple-300 border border-purple-900",
};

function timeLabel(at: string): string {
  const d = new Date(at);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString()}`;
}

/** Unified-diff rendering: hunks with colored +/- lines, monospace. */
function DiffView({ hunks }: { hunks: DiffHunk[] }) {
  if (hunks.length === 0) {
    return <p className="text-xs text-zinc-500">No content changes (identical documents).</p>;
  }
  return (
    <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 text-xs leading-5">
      {hunks.map((h, hi) => (
        <div key={hi}>
          <div className="sticky left-0 bg-zinc-900/80 px-3 py-1 font-mono text-[11px] text-zinc-500">
            @@ -{h.aStart},{h.aCount} +{h.bStart},{h.bCount} @@
          </div>
          {h.lines.map((l, li) => (
            <div
              key={li}
              className={
                // Phones wrap long diff lines instead of scrolling; desktop
                // keeps them on one line (the container scrolls there).
                (l.type === "added"
                  ? "bg-emerald-950/50 px-3 text-emerald-300"
                  : l.type === "removed"
                    ? "bg-red-950/50 px-3 text-red-300"
                    : "px-3 text-zinc-500") +
                " whitespace-pre-wrap [overflow-wrap:break-word] lg:whitespace-pre"
              }
            >
              <span className="select-none">{l.type === "added" ? "+" : l.type === "removed" ? "-" : " "}</span>
              {l.text || "\u00a0"}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Full raw content of one side of a record ("view full version"). */
function VersionContent({ id, which }: { id: string; which: "before" | "after" }) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setContent(null);
    setError(null);
    api
      .historyContent(id, which)
      .then((r) => live && setContent(r.content))
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [id, which]);
  if (error) return <p className="text-xs text-zinc-500">Not retained (pruned or never stored).</p>;
  if (content === null) return <p className="text-xs text-zinc-600">Loading…</p>;
  return (
    <pre className="max-h-96 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-300">
      {content}
    </pre>
  );
}

export function HistoryView({
  initialPath,
  onNavigate,
  onChanged,
}: {
  /** Pre-select the path filter (e.g. opened from a concept's History button). */
  initialPath?: string;
  onNavigate: (path: string) => void;
  /** Called after a successful restore — the app refreshes tree/log/graph. */
  onChanged: () => void;
}) {
  const [resultFilter, setResultFilter] = useState<"" | "applied" | "rejected">("");
  const [pathInput, setPathInput] = useState(initialPath ?? "");
  const [pathFilter, setPathFilter] = useState(initialPath ?? "");
  const [records, setRecords] = useState<MutationRecord[]>([]);
  const [nextBeforeId, setNextBeforeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<HistoryDetail | null>(null);
  const [showFull, setShowFull] = useState<"before" | "after" | null>(null);

  const [versions, setVersions] = useState<VersionInfo[] | null>(null);
  const [currentHash, setCurrentHash] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<VersionInfo | null>(null);
  const [reason, setReason] = useState("");
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const isMobile = useIsMobile();
  const detailRef = useRef<HTMLDivElement>(null);

  // On phones the detail pane stacks below the list — bring it into view
  // once its content has loaded (scrolling to the empty placeholder at
  // selection time lands in the wrong place, and smooth scrolls here can be
  // interrupted by the async layout shift).
  useEffect(() => {
    if (selectedId && detail && isMobile) {
      detailRef.current?.scrollIntoView({ behavior: "instant", block: "start" });
    }
  }, [selectedId, detail, isMobile]);

  // Path filter applies on Enter / blur, not per keystroke.
  useEffect(() => {
    const t = setTimeout(() => setPathFilter(pathInput.trim()), 400);
    return () => clearTimeout(t);
  }, [pathInput]);

  const load = useCallback(
    async (opts: { append?: boolean; beforeId?: string } = {}) => {
      setLoading(true);
      setError(null);
      try {
        const page = await api.history({
          path: pathFilter || undefined,
          result: resultFilter || undefined,
          beforeId: opts.beforeId,
          limit: 100,
        });
        setRecords((prev) => (opts.append ? [...prev, ...page.records] : page.records));
        setNextBeforeId(page.nextBeforeId);
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
      }
    },
    [pathFilter, resultFilter]
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Filter changes reload the list; only drop the selection once the
  // selected record is actually gone from it (clearing on every reload
  // raced with the filter debounce and wiped fresh clicks).
  useEffect(() => {
    if (selectedId && !loading && !records.some((r) => r.id === selectedId)) {
      setSelectedId(null);
      setDetail(null);
      setVersions(null);
    }
  }, [records, loading, selectedId]);

  // Detail + versions for the selected record.
  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setVersions(null);
      return;
    }
    let live = true;
    setShowFull(null);
    setRestoreTarget(null);
    api
      .historyRecord(selectedId)
      .then((d) => {
        if (!live) return;
        setDetail(d);
        return api.versions(d.record.path).then((v) => {
          if (!live) return;
          setVersions(v.versions);
          setCurrentHash(v.currentHash);
        });
      })
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [selectedId]);

  const doRestore = useCallback(async () => {
    if (!restoreTarget || !detail) return;
    if (reason.trim().length < 8) {
      setRestoreError("A reason of at least 8 characters is required — restores are recorded.");
      return;
    }
    setRestoring(true);
    setRestoreError(null);
    try {
      await api.restore({
        path: detail.record.path,
        snapshotHash: restoreTarget.hash,
        expectedCurrentHash: currentHash ?? undefined,
        reason: reason.trim(),
      });
      setRestoreTarget(null);
      setReason("");
      onChanged();
      await load();
      const [d, v] = await Promise.all([
        api.historyRecord(selectedId!),
        api.versions(detail.record.path),
      ]);
      setDetail(d);
      setVersions(v.versions);
      setCurrentHash(v.currentHash);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setRestoreError(
          "The document changed since this page loaded — versions refreshed. Review and confirm again."
        );
        try {
          const v = await api.versions(detail.record.path);
          setVersions(v.versions);
          setCurrentHash(v.currentHash);
        } catch {
          // keep the current list
        }
      } else {
        setRestoreError(String(e));
      }
    } finally {
      setRestoring(false);
    }
  }, [restoreTarget, detail, reason, currentHash, onChanged, load, selectedId]);

  const record = detail?.record;

  return (
    <div className="mx-auto max-w-6xl p-4 lg:p-6">
      <h1 className="text-2xl font-bold">Mutation History</h1>
      <p className="mt-1 text-sm text-zinc-500">
        Every write the memory made or refused — diffs, rejection reasons and restores.
      </p>

      {/* Filters */}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-zinc-800 text-xs">
          {(["", "applied", "rejected"] as const).map((r) => (
            <button
              key={r || "all"}
              onClick={() => setResultFilter(r)}
              className={`px-3 py-1.5 ${
                resultFilter === r ? "bg-zinc-800 text-cyan-300" : "text-zinc-400 hover:bg-zinc-900"
              } ${r === "applied" ? "rounded-l-lg" : ""} ${r === "rejected" ? "rounded-r-lg" : ""}`}
            >
              {r === "" ? "All" : r === "applied" ? "Applied" : "Rejected"}
            </button>
          ))}
        </div>
        <input
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
          placeholder="Filter by path (e.g. /facts/a.md)"
          className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs outline-none focus:border-cyan-600 sm:w-64"
        />
        {pathFilter && (
          <button
            onClick={() => {
              setPathInput("");
              setPathFilter("");
            }}
            className="text-xs text-zinc-500 hover:text-zinc-300"
          >
            clear
          </button>
        )}
      </div>

      {error && <p className="mt-3 text-sm text-red-400">{error}</p>}

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
        {/* Record list */}
        <div className="min-w-0 space-y-1.5">
          {loading && records.length === 0 && (
            <p className="px-2 text-xs text-zinc-500">Loading…</p>
          )}
          {!loading && records.length === 0 && (
            <p className="px-2 text-xs text-zinc-500">No mutations recorded yet.</p>
          )}
          {records.map((r) => (
            <button
              key={r.id}
              onClick={() => setSelectedId(r.id === selectedId ? null : r.id)}
              className={`block w-full rounded-lg border px-3 py-2 text-left text-xs ${
                r.id === selectedId
                  ? "border-cyan-800 bg-zinc-900"
                  : "border-zinc-800 bg-zinc-900/40 hover:bg-zinc-900"
              }`}
            >
              <div className="flex items-center gap-1.5">
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${RESULT_STYLES[r.result]}`}>
                  {r.result}
                </span>
                <span className={`rounded px-1.5 py-0.5 text-[10px] ${ACTION_STYLES[r.action]}`}>
                  {r.action}
                </span>
                <span className="ml-auto text-[10px] text-zinc-600">{timeLabel(r.at)}</span>
              </div>
              <div className="mt-1 truncate font-mono text-zinc-300">{r.path}</div>
              <div className="mt-0.5 truncate text-zinc-500">{r.summary}</div>
              <div className="mt-0.5 text-[10px] text-zinc-600">
                {r.actor}
                {r.tool ? ` · ${r.tool}` : ""}
                {r.profile ? ` · ${r.profile}` : ""}
              </div>
            </button>
          ))}
          {nextBeforeId && (
            <button
              onClick={() => void load({ append: true, beforeId: nextBeforeId })}
              className="w-full rounded-lg border border-zinc-800 px-3 py-2 text-xs text-zinc-400 hover:bg-zinc-900"
            >
              Load more
            </button>
          )}
        </div>

        {/* Detail */}
        <div ref={detailRef} className="min-w-0 scroll-mt-2">
          {!record && (
            <p className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 text-xs text-zinc-500">
              Select a record to see its diff, violations and versions.
            </p>
          )}
          {record && (
            <div className="space-y-4">
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className={`rounded px-1.5 py-0.5 font-medium ${RESULT_STYLES[record.result]}`}>
                    {record.result}
                  </span>
                  <span className={`rounded px-1.5 py-0.5 ${ACTION_STYLES[record.action]}`}>{record.action}</span>
                  <button
                    onClick={() => onNavigate(record.path)}
                    className="font-mono text-cyan-300 hover:underline"
                  >
                    {record.path}
                  </button>
                  <span className="ml-auto text-zinc-500">{timeLabel(record.at)}</span>
                </div>
                <p className="mt-2 text-sm text-zinc-300">{record.summary}</p>
                <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-zinc-500 sm:grid-cols-4">
                  <div>
                    <dt className="text-zinc-600">actor</dt>
                    <dd className="text-zinc-300">{record.actor}</dd>
                  </div>
                  {record.profile && (
                    <div>
                      <dt className="text-zinc-600">profile</dt>
                      <dd className="text-zinc-300">{record.profile}</dd>
                    </div>
                  )}
                  {record.tool && (
                    <div>
                      <dt className="text-zinc-600">tool</dt>
                      <dd className="text-zinc-300">{record.tool}</dd>
                    </div>
                  )}
                  {record.runId && (
                    <div>
                      <dt className="text-zinc-600">run</dt>
                      <dd className="truncate font-mono text-zinc-300" title={record.runId}>
                        {record.runId}
                      </dd>
                    </div>
                  )}
                  {record.bodyChars && (
                    <div>
                      <dt className="text-zinc-600">body chars</dt>
                      <dd className="text-zinc-300">
                        {record.bodyChars.before} → {record.bodyChars.after}
                      </dd>
                    </div>
                  )}
                  {record.override && (
                    <div className="col-span-2">
                      <dt className="text-zinc-600">override reason</dt>
                      <dd className="text-amber-300">{record.override.reason}</dd>
                    </div>
                  )}
                  {record.rollbackOf && (
                    <div className="col-span-2">
                      <dt className="text-zinc-600">rolled back</dt>
                      <dd className="font-mono text-zinc-400">{record.rollbackOf.join(", ")}</dd>
                    </div>
                  )}
                </dl>
              </div>

              {/* Rejections: the violations tell the story */}
              {record.result === "rejected" && (
                <div className="space-y-2">
                  {(record.violations ?? []).map((v, i) => (
                    <div key={i} className="rounded-lg border border-red-900/60 bg-red-950/30 p-3 text-xs">
                      <span className="rounded bg-red-900/60 px-1.5 py-0.5 font-mono text-[10px] text-red-300">
                        {v.code}
                      </span>
                      <p className="mt-1.5 text-red-200">{v.message}</p>
                      {v.hint && <p className="mt-1 text-zinc-400">Hint: {v.hint}</p>}
                    </div>
                  ))}
                </div>
              )}

              {/* Applied: the diff */}
              {record.result === "applied" && (
                <div className="space-y-2">
                  <div className="flex items-center gap-3 text-xs">
                    <span className="font-medium text-zinc-400">Diff</span>
                    {detail?.hasBefore && (
                      <button
                        onClick={() => setShowFull(showFull === "before" ? null : "before")}
                        className="text-zinc-500 hover:text-cyan-300"
                      >
                        {showFull === "before" ? "hide" : "show"} previous version
                      </button>
                    )}
                    {detail?.hasAfter && (
                      <button
                        onClick={() => setShowFull(showFull === "after" ? null : "after")}
                        className="text-zinc-500 hover:text-cyan-300"
                      >
                        {showFull === "after" ? "hide" : "show"} resulting version
                      </button>
                    )}
                  </div>
                  {showFull ? (
                    <VersionContent id={record.id} which={showFull} />
                  ) : detail?.hunks ? (
                    <DiffView hunks={detail.hunks} />
                  ) : (
                    <p className="text-xs text-zinc-500">
                      Content versions were pruned (history retention limit) — the record stays, the
                      documents it produced may not.
                    </p>
                  )}
                </div>
              )}

              {/* Versions + restore */}
              {record.result === "applied" && versions && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                  <h2 className="text-sm font-semibold text-zinc-300">Versions of {record.path}</h2>
                  <p className="mt-0.5 text-[11px] text-zinc-500">
                    Restoring writes the old content as a new, recorded change — history is never
                    rewritten.
                  </p>
                  <div className="mt-2 space-y-1.5">
                    {versions.map((v) => (
                      <div
                        key={v.hash}
                        className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs"
                      >
                        <span className="font-mono text-[10px] text-zinc-600">{v.hash.slice(0, 8)}</span>
                        <span className="min-w-0 flex-1 truncate text-zinc-400" title={v.label}>
                          {v.label}
                        </span>
                        {v.current && (
                          <span className="rounded bg-emerald-900/60 px-1.5 py-0.5 text-[10px] text-emerald-300">
                            current
                          </span>
                        )}
                        <span className="text-[10px] text-zinc-600">{timeLabel(v.at)}</span>
                        <button
                          disabled={v.current || !v.restorable || restoring}
                          onClick={() => {
                            setRestoreTarget(v);
                            setRestoreError(null);
                          }}
                          className="rounded bg-zinc-800 px-2 py-1 text-[11px] text-zinc-200 hover:bg-cyan-800 disabled:cursor-not-allowed disabled:opacity-40"
                          title={
                            v.current
                              ? "This is the current version"
                              : v.restorable
                                ? "Restore this version"
                                : "Snapshot no longer retained"
                          }
                        >
                          restore
                        </button>
                      </div>
                    ))}
                  </div>

                  {restoreTarget && (
                    <div className="mt-3 rounded-lg border border-amber-900/60 bg-amber-950/20 p-3">
                      <p className="text-xs text-amber-200">
                        Restore <span className="font-mono">{restoreTarget.hash.slice(0, 8)}</span> —{" "}
                        {restoreTarget.label}
                      </p>
                      <textarea
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        placeholder="Why restore this version? (recorded, at least 8 characters)"
                        rows={2}
                        className="mt-2 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs outline-none focus:border-amber-600"
                      />
                      {restoreError && <p className="mt-1 text-xs text-red-400">{restoreError}</p>}
                      <div className="mt-2 flex gap-2">
                        <button
                          onClick={() => void doRestore()}
                          disabled={restoring}
                          className="rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-600 disabled:opacity-50"
                        >
                          {restoring ? "Restoring…" : "Confirm restore"}
                        </button>
                        <button
                          onClick={() => {
                            setRestoreTarget(null);
                            setRestoreError(null);
                            setReason("");
                          }}
                          className="rounded-lg px-3 py-1.5 text-xs text-zinc-400 hover:bg-zinc-800"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
