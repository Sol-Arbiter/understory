import { ConceptView } from "./ConceptView";
import { LogView } from "./LogView";
import { GraphView } from "./GraphView";
import { HistoryView } from "./HistoryView";
import { SettingsView } from "./SettingsView";
import type { Workspace } from "../workspace";

export type View =
  | { kind: "concept"; path: string }
  | { kind: "log" }
  | { kind: "graph" }
  | { kind: "history"; path?: string }
  | { kind: "settings" }
  | { kind: "chat" } // fullscreen chat on mobile; desktop keeps chat as a pane
  | { kind: "empty" };

/**
 * Renders the active view — shared by the desktop and mobile shells so both
 * show identical content components. Chat is excluded: each shell wraps it in
 * its own chrome (side pane vs fullscreen view).
 */
export function Content({ w, emptyHint }: { w: Workspace; emptyHint: string }) {
  const { view, setView, concept, log, config, profile, graphRefreshKey, error, openConcept, onMutation, switchProfile } = w;

  if (error) return <p className="p-6 text-sm text-red-400">{error}</p>;
  switch (view.kind) {
    case "empty":
      return (
        <div className="flex h-full items-center justify-center p-6 text-center text-zinc-600">
          <p>{emptyHint}</p>
        </div>
      );
    case "concept":
      return concept ? (
        <ConceptView
          concept={concept}
          onNavigate={openConcept}
          onShowHistory={(path) => setView({ kind: "history", path })}
        />
      ) : null;
    case "log":
      return <LogView entries={log} onNavigate={openConcept} />;
    case "graph":
      return <GraphView refreshKey={graphRefreshKey} onNavigate={openConcept} />;
    case "history":
      return (
        <HistoryView
          key={view.path ?? "all"}
          initialPath={view.path}
          onNavigate={openConcept}
          onChanged={onMutation}
        />
      );
    case "settings":
      return <SettingsView config={config} profile={profile} onSwitchProfile={switchProfile} />;
    case "chat":
      return null;
  }
}
