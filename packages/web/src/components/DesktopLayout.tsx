import { Tree } from "./Tree";
import { ChatPanel } from "./ChatPanel";
import { Content } from "./Content";
import type { Workspace } from "../workspace";

/**
 * The desktop shell: sidebar (search + tree + bottom bar), content pane and
 * the chat side pane. Unchanged visual identity from the original layout;
 * the gear in the sidebar header opens the shared Settings view.
 */
export function DesktopLayout({ w }: { w: Workspace }) {
  return (
    <div className="flex h-screen">
      {/* Sidebar */}
      <aside className="flex w-72 shrink-0 flex-col border-r border-zinc-800">
        <div className="border-b border-zinc-800 p-3">
          <div className="flex items-center gap-2">
            <h1 className="text-sm font-bold tracking-wide text-cyan-300">understory 🌱</h1>
            {w.report && (
              <span
                title={`${w.report.conceptCount} concepts, ${w.report.issues.length} issues`}
                className={`ml-auto rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  w.report.conformant
                    ? "bg-emerald-900/60 text-emerald-300"
                    : "bg-red-900/60 text-red-300"
                }`}
              >
                {w.report.conformant ? "conformant" : "non-conformant"}
              </span>
            )}
            <button
              onClick={() => w.setView({ kind: "settings" })}
              title="Settings"
              aria-label="Settings"
              className={`rounded px-1 text-sm ${
                w.view.kind === "settings" ? "text-cyan-300" : "text-zinc-500 hover:text-zinc-200"
              }`}
            >
              ⚙
            </button>
          </div>
          {w.profile?.profile && (
            <div className="mt-2 flex items-center gap-2 text-xs">
              <span className="text-zinc-500">profile</span>
              <span className="truncate font-medium text-zinc-200" title={w.profile.profile}>
                {w.profile.profile}
              </span>
              <button
                onClick={w.switchProfile}
                title="Forget this key and open a different profile"
                className="ml-auto rounded px-1.5 py-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              >
                switch
              </button>
            </div>
          )}
          <input
            value={w.query}
            onChange={(e) => w.setQuery(e.target.value)}
            placeholder="Search…"
            className="mt-2 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-sm outline-none focus:border-cyan-600"
          />
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {w.hits ? (
            <div className="space-y-1">
              {w.hits.length === 0 && <p className="px-2 text-xs text-zinc-500">No matches.</p>}
              {w.hits.map((h) => (
                <button
                  key={h.path}
                  onClick={() => w.openConcept(h.path)}
                  className="block w-full rounded px-2 py-1.5 text-left hover:bg-zinc-800"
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
              onSelect={w.openConcept}
            />
          ) : (
            <p className="px-2 text-xs text-zinc-500">Loading…</p>
          )}
        </div>

        <div className="flex border-t border-zinc-800 text-xs">
          <button
            onClick={() => w.setView({ kind: "log" })}
            className={`flex-1 px-2 py-2 hover:bg-zinc-800 ${w.view.kind === "log" ? "text-cyan-300" : "text-zinc-400"}`}
          >
            Log
          </button>
          <button
            onClick={() => w.setView({ kind: "graph" })}
            className={`flex-1 border-l border-zinc-800 px-2 py-2 hover:bg-zinc-800 ${w.view.kind === "graph" ? "text-cyan-300" : "text-zinc-400"}`}
          >
            Graph
          </button>
          <button
            onClick={() => w.setView({ kind: "history" })}
            className={`flex-1 border-l border-zinc-800 px-2 py-2 hover:bg-zinc-800 ${w.view.kind === "history" ? "text-cyan-300" : "text-zinc-400"}`}
          >
            History
          </button>
          <button
            onClick={() => w.setChatOpen(!w.chatOpen)}
            className="flex-1 border-l border-zinc-800 px-2 py-2 text-zinc-400 hover:bg-zinc-800"
          >
            {w.chatOpen ? "Hide chat" : "Chat"}
          </button>
        </div>
      </aside>

      {/* Main */}
      <main className={`min-w-0 flex-1 ${w.view.kind === "graph" ? "overflow-hidden" : "overflow-y-auto"}`}>
        <Content w={w} emptyHint="Select a concept, or ask the agent →" />
      </main>

      {/* Chat */}
      {w.chatOpen && (
        <aside className="w-96 shrink-0 border-l border-zinc-800">
          <ChatPanel config={w.config} onMutation={w.onMutation} onOpenConcept={w.openConcept} />
        </aside>
      )}
    </div>
  );
}
