import { useRef, useState } from "react";
import { ChatPanel } from "./ChatPanel";
import { Content } from "./Content";
import { Tree } from "./Tree";
import { usePwaInstall } from "../pwa";
import type { View } from "./Content";
import type { Workspace } from "../workspace";

/**
 * The mobile shell: sticky header, content view and a bottom tab bar
 * (Browse · Graph · Chat · More). The tree becomes a slide-over drawer, chat
 * a fullscreen view, and Log / History / Settings / install live in the More
 * sheet. Touch-first: 44px targets, safe-area insets, no shrunk desktop.
 */
export function MobileLayout({ w }: { w: Workspace }) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const pwa = usePwaInstall();

  const closeOverlays = () => {
    setDrawerOpen(false);
    setMoreOpen(false);
  };
  const navigate = (path: string) => {
    closeOverlays();
    w.openConcept(path);
  };
  const go = (view: View) => {
    closeOverlays();
    w.setView(view);
  };

  const isChat = w.view.kind === "chat";

  return (
    <div className="flex h-dvh flex-col bg-zinc-950">
      {/* Header */}
      <header className="safe-top flex shrink-0 items-center gap-1 border-b border-zinc-800 pr-1">
        <button
          onClick={() => setDrawerOpen(true)}
          aria-label="Browse the bundle"
          className="flex h-11 w-11 items-center justify-center text-lg text-zinc-300 active:bg-zinc-800"
        >
          ☰
        </button>
        <h1 className="text-sm font-bold tracking-wide text-cyan-300">understory 🌱</h1>
        {w.report && (
          <span
            title={`${w.report.conceptCount} concepts, ${w.report.issues.length} issues`}
            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
              w.report.conformant
                ? "bg-emerald-900/60 text-emerald-300"
                : "bg-red-900/60 text-red-300"
            }`}
          >
            {w.report.conformant ? "okf ✓" : "okf ✗"}
          </span>
        )}
        <button
          onClick={() => {
            setDrawerOpen(true);
            window.setTimeout(() => searchRef.current?.focus(), 60);
          }}
          aria-label="Search"
          className="ml-auto flex h-11 w-11 items-center justify-center text-zinc-300 active:bg-zinc-800"
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <line x1="16.5" y1="16.5" x2="21" y2="21" />
          </svg>
        </button>
      </header>

      {/* Content */}
      <main
        className={`min-h-0 flex-1 ${w.view.kind === "graph" ? "overflow-hidden" : "overflow-y-auto"}`}
      >
        {isChat ? (
          <ChatPanel
            variant="fullscreen"
            config={w.config}
            onMutation={w.onMutation}
            onOpenConcept={navigate}
          />
        ) : (
          <Content w={w} emptyHint="Browse the bundle, or ask the agent in the Chat tab →" />
        )}
      </main>

      {/* Bottom tabs */}
      <nav className="safe-bottom flex shrink-0 divide-x divide-zinc-800 border-t border-zinc-800">
        <Tab label="Browse" active={drawerOpen} onClick={() => setDrawerOpen(!drawerOpen)} />
        <Tab label="Graph" active={w.view.kind === "graph"} onClick={() => go({ kind: "graph" })} />
        <Tab label="Chat" active={isChat} onClick={() => go({ kind: "chat" })} />
        <Tab label="More" active={moreOpen} onClick={() => setMoreOpen(!moreOpen)} />
      </nav>

      {/* Browse drawer: search + tree */}
      {drawerOpen && (
        <div className="fixed inset-0 z-40">
          <div className="absolute inset-0 bg-black/60" onClick={closeOverlays} />
          <div className="absolute inset-y-0 left-0 flex w-[85%] max-w-xs flex-col border-r border-zinc-800 bg-zinc-950 shadow-2xl">
            <div className="safe-top border-b border-zinc-800 p-3">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold tracking-wide text-cyan-300">understory 🌱</h2>
                {w.profile?.profile && (
                  <span className="ml-auto truncate text-xs text-zinc-400" title={w.profile.profile}>
                    {w.profile.profile}
                  </span>
                )}
                <button
                  onClick={closeOverlays}
                  aria-label="Close"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-zinc-800"
                >
                  ✕
                </button>
              </div>
              <input
                ref={searchRef}
                value={w.query}
                onChange={(e) => w.setQuery(e.target.value)}
                placeholder="Search…"
                aria-label="Search the knowledge base"
                className="mt-2 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-base outline-none focus:border-cyan-600"
              />
              {w.profile?.profile && (
                <button
                  onClick={() => {
                    closeOverlays();
                    w.switchProfile();
                  }}
                  className="mt-2 text-xs text-zinc-500 hover:text-zinc-300"
                >
                  switch profile / key
                </button>
              )}
            </div>
            <div className="flex-1 overflow-y-auto p-2">
              {w.hits ? (
                <div className="space-y-1">
                  {w.hits.length === 0 && <p className="px-2 text-xs text-zinc-500">No matches.</p>}
                  {w.hits.map((h) => (
                    <button
                      key={h.path}
                      onClick={() => navigate(h.path)}
                      className="block w-full rounded px-2 py-2 text-left hover:bg-zinc-800"
                    >
                      <div className="text-sm text-zinc-200">{h.title ?? h.path}</div>
                      {h.snippet && <div className="truncate text-xs text-zinc-500">{h.snippet}</div>}
                    </button>
                  ))}
                </div>
              ) : w.tree ? (
                <Tree
                  node={w.tree}
                  selected={w.view.kind === "concept" ? w.view.path : null}
                  onSelect={navigate}
                  touch
                />
              ) : (
                <p className="px-2 text-xs text-zinc-500">Loading…</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* More sheet */}
      {moreOpen && (
        <div className="fixed inset-0 z-40" onClick={closeOverlays}>
          <div className="absolute inset-0 bg-black/60" />
          <div
            className="absolute inset-x-0 bottom-0 rounded-t-2xl border-t border-zinc-800 bg-zinc-900 pb-[env(safe-area-inset-bottom)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 pb-1 pt-3 text-[11px] uppercase tracking-wide text-zinc-500">
              more
            </div>
            <SheetRow label="Update log" onClick={() => go({ kind: "log" })} />
            <SheetRow label="Mutation history" onClick={() => go({ kind: "history" })} />
            <SheetRow label="Settings" onClick={() => go({ kind: "settings" })} />
            {pwa.canInstall && <SheetRow label="Install app" onClick={() => void pwa.install()} />}
            {w.profile?.profile && (
              <SheetRow
                label="Switch profile / key"
                onClick={() => {
                  closeOverlays();
                  w.switchProfile();
                }}
              />
            )}
            <div className="h-2" />
          </div>
        </div>
      )}
    </div>
  );
}

function Tab({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={`h-12 flex-1 text-xs font-medium ${active ? "text-cyan-300" : "text-zinc-400"} active:bg-zinc-800`}
    >
      {label}
    </button>
  );
}

function SheetRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="block w-full border-t border-zinc-800/60 px-4 py-3 text-left text-sm text-zinc-200 hover:bg-zinc-800/60"
    >
      {label}
    </button>
  );
}
