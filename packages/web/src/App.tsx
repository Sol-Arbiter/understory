import { useCallback, useEffect, useState } from "react";
import { api, ApiError, setAuthToken, type AppConfig, type Concept, type ConformanceReport, type LogEntry, type ProfileInfo, type SearchHit, type TreeNode } from "./api";
import { DesktopLayout } from "./components/DesktopLayout";
import { MobileLayout } from "./components/MobileLayout";
import type { View } from "./components/Content";
import { useIsMobile } from "./useIsMobile";
import type { Workspace } from "./workspace";

export default function App() {
  const [tree, setTree] = useState<TreeNode | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [report, setReport] = useState<ConformanceReport | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [view, setView] = useState<View>({ kind: "empty" });
  const [concept, setConcept] = useState<Concept | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [chatOpen, setChatOpen] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [needsToken, setNeedsToken] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<ProfileInfo["mode"] | null>(null);
  const [profile, setProfile] = useState<ProfileInfo | null>(null);
  const isMobile = useIsMobile();

  const refresh = useCallback(() => {
    api
      .tree()
      .then((t) => {
        setTree(t);
        setNeedsToken(false);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) {
          setAuthMode(e.authMode ?? null);
          setNeedsToken(true);
        } else setError(String(e));
      });
    api.validate().then(setReport).catch(() => {});
    api.log().then(setLog).catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    api.config().then(setConfig).catch(() => {});
    api.profile().then(setProfile).catch(() => {});
  }, [refresh]);

  // Everything on screen belongs to the memory the current key opens, so a
  // key change always starts from a clean page rather than patching state.
  const submitKey = useCallback(async (key: string) => {
    setAuthToken(key);
    try {
      await api.profile();
      window.location.reload();
    } catch (e) {
      setAuthToken("");
      setTokenError(
        e instanceof ApiError && e.status === 401 ? "That key was not accepted." : `Could not reach the server: ${String(e)}`
      );
    }
  }, []);

  const switchProfile = useCallback(() => {
    setAuthToken("");
    window.location.reload();
  }, []);

  useEffect(() => {
    if (view.kind === "concept") {
      api.concept(view.path).then(setConcept).catch((e) => setError(String(e)));
    }
  }, [view]);

  // Re-load the open concept (and graph) after chat mutations.
  const [graphRefreshKey, setGraphRefreshKey] = useState(0);
  const onMutation = useCallback(() => {
    refresh();
    setGraphRefreshKey((k) => k + 1);
    setView((v) => ({ ...v }));
  }, [refresh]);

  useEffect(() => {
    if (!query.trim()) {
      setHits(null);
      return;
    }
    const t = setTimeout(() => api.search(query).then(setHits).catch(() => {}), 200);
    return () => clearTimeout(t);
  }, [query]);

  const openConcept = useCallback((path: string) => {
    if (path === "/log.md") {
      setView({ kind: "log" });
    } else {
      setView({ kind: "concept", path });
    }
    setError(null);
    setQuery("");
  }, []);

  // Chat is a side pane on desktop and a view on mobile; crossing the
  // breakpoint must not leave a blank pane behind.
  useEffect(() => {
    if (!isMobile) setView((v) => (v.kind === "chat" ? { kind: "empty" } : v));
  }, [isMobile]);

  if (needsToken) {
    return (
      <div className="flex h-dvh items-center justify-center p-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setTokenError(null);
            void submitKey(tokenInput.trim());
          }}
          className="w-full max-w-80 rounded-xl border border-zinc-800 bg-zinc-900/60 p-5"
        >
          <h1 className="text-sm font-bold tracking-wide text-cyan-300">understory 🌱</h1>
          <p className="mt-2 text-sm text-zinc-400">
            {authMode === "profiles" ? (
              <>This server hosts several memories. Enter your profile's API key; it decides which memory opens.</>
            ) : authMode === "single" ? (
              <>
                This server requires an access token (its <code className="text-zinc-300">AUTH_TOKEN</code>).
              </>
            ) : (
              <>This server requires an access key.</>
            )}
          </p>
          {tokenError && <p className="mt-2 text-sm text-red-400">{tokenError}</p>}
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder={authMode === "profiles" ? "Profile API key" : "Access token"}
            autoFocus
            className="mt-3 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-base outline-none focus:border-cyan-600"
          />
          <button
            type="submit"
            className="mt-3 w-full rounded-lg bg-cyan-700 px-3 py-2 text-sm font-medium text-white hover:bg-cyan-600"
          >
            Unlock
          </button>
        </form>
      </div>
    );
  }

  const workspace: Workspace = {
    tree,
    config,
    report,
    log,
    view,
    setView,
    concept,
    query,
    setQuery,
    hits,
    chatOpen,
    setChatOpen,
    error,
    profile,
    graphRefreshKey,
    openConcept,
    onMutation,
    switchProfile,
  };

  return isMobile ? <MobileLayout w={workspace} /> : <DesktopLayout w={workspace} />;
}
