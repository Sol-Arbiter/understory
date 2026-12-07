import { useEffect, useState } from "react";
import { api, type AppConfig, type ProfileInfo } from "../api";
import { usePwaInstall } from "../pwa";

/**
 * Application settings in one place: server/model info, the effective guard
 * thresholds, profile switching, PWA install and attribution. Reachable from
 * the desktop sidebar gear and the mobile More sheet.
 */
export function SettingsView({
  config,
  profile,
  onSwitchProfile,
}: {
  config: AppConfig | null;
  profile: ProfileInfo | null;
  onSwitchProfile: () => void;
}) {
  const [guards, setGuards] = useState<Record<string, number | boolean> | null>(null);
  const pwa = usePwaInstall();

  useEffect(() => {
    api.guards().then((g) => setGuards(g.config)).catch(() => {});
  }, []);

  return (
    <div className="mx-auto max-w-2xl space-y-4 p-4 pb-10 lg:p-6">
      <h1 className="text-2xl font-bold">Settings</h1>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
        <h2 className="text-sm font-semibold text-zinc-300">Server &amp; model</h2>
        {config ? (
          <dl className="mt-2 grid grid-cols-[8rem_minmax(0,1fr)] gap-y-1 text-xs">
            <dt className="text-zinc-500">model</dt>
            <dd className="truncate font-mono text-zinc-200">{config.model}</dd>
            <dt className="text-zinc-500">api format</dt>
            <dd className="font-mono text-zinc-200">{config.format}</dd>
            <dt className="text-zinc-500">fallback model</dt>
            <dd className="text-zinc-200">
              {config.fallbackConfigured ? (
                <span className="text-emerald-300">configured</span>
              ) : (
                <span className="text-zinc-500">not set</span>
              )}
            </dd>
          </dl>
        ) : (
          <p className="mt-2 text-xs text-zinc-500">Loading…</p>
        )}
        <p className="mt-2 text-[11px] text-zinc-600">
          Configured server-side via environment (LLM_MODEL, LLM_API_BASE_URL, …); read-only here.
        </p>
      </section>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
        <h2 className="text-sm font-semibold text-zinc-300">Mutation guards</h2>
        <p className="mt-1 text-xs text-zinc-500">
          Deterministic protections every write passes through, independent of the model.
        </p>
        {guards ? (
          <div className="mt-2 space-y-1">
            {Object.entries(guards).map(([k, v]) => (
              <div key={k} className="flex justify-between gap-4 font-mono text-xs">
                <span className="text-zinc-500">{k}</span>
                <span className="text-zinc-200">{String(v)}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-xs text-zinc-500">Loading…</p>
        )}
        <p className="mt-2 text-[11px] text-zinc-600">
          Tune with the GUARD_* environment variables; see docs/GUARDS.md.
        </p>
      </section>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
        <h2 className="text-sm font-semibold text-zinc-300">Memory profile</h2>
        <dl className="mt-2 grid grid-cols-[8rem_minmax(0,1fr)] gap-y-1 text-xs">
          <dt className="text-zinc-500">mode</dt>
          <dd className="text-zinc-200">{profile?.mode ?? "…"}</dd>
          {profile?.profile && (
            <>
              <dt className="text-zinc-500">profile</dt>
              <dd className="truncate font-medium text-zinc-200">{profile.profile}</dd>
            </>
          )}
        </dl>
        <button
          onClick={onSwitchProfile}
          className="mt-3 rounded-lg border border-zinc-700 px-3 py-2 text-xs text-zinc-200 hover:bg-zinc-800"
        >
          Switch profile / key
        </button>
        <p className="mt-2 text-[11px] text-zinc-600">
          Forgets the stored key and asks for another — every screen belongs to the memory the key
          opens.
        </p>
      </section>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
        <h2 className="text-sm font-semibold text-zinc-300">App</h2>
        {pwa.standalone ? (
          <p className="mt-2 text-xs text-emerald-300">Running as an installed app.</p>
        ) : pwa.canInstall ? (
          <button
            onClick={() => void pwa.install()}
            className="mt-2 rounded-lg bg-cyan-700 px-3 py-2 text-xs font-medium text-white hover:bg-cyan-600"
          >
            Install understory
          </button>
        ) : (
          <p className="mt-2 text-xs text-zinc-500">
            Install via your browser's menu (“Add to Home Screen” / install icon) when offered.
          </p>
        )}
        <p className="mt-2 text-[11px] text-zinc-600">
          The installable app shell caches only static assets — knowledge-base content is never
          stored offline by the browser.
        </p>
      </section>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 text-xs text-zinc-500">
        <h2 className="text-sm font-semibold text-zinc-300">About</h2>
        <p className="mt-2">
          understory — an OKF knowledge base with an agent librarian. Fork with deterministic
          mutation guards, history and recovery.
        </p>
        <p className="mt-1">
          Apache-2.0 · upstream{" "}
          <a
            href="https://github.com/thecodacus/understory"
            className="text-cyan-400 hover:underline"
            rel="noreferrer"
          >
            github.com/thecodacus/understory
          </a>
        </p>
      </section>
    </div>
  );
}
