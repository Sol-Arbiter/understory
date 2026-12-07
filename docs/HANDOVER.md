# Development handover

This fork ([Sol-Arbiter/understory](https://github.com/Sol-Arbiter/understory), upstream
[thecodacus/understory](https://github.com/thecodacus/understory)) adds three things on top
of upstream: a deterministic mutation-safety layer, mutation transparency/recovery, and a
touch-first mobile web UI with an installable PWA shell. This document is the entry point
for whoever deploys or continues development — including the deployment agent responsible
for containers, storage and networking (explicitly out of scope here). The full design
rationale lives in the project workspace's `IMPLEMENTATION-PLAN.md` (decisions D1–D8);
the repo-side docs below carry everything needed to run and extend the fork.

Read first: the three docs below plus `git log` (one commit per milestone).

| Doc | Covers |
| --- | --- |
| [docs/GUARDS.md](GUARDS.md) | guard codes, thresholds, `GUARD_*` env knobs, override semantics |
| [docs/RECOVERY.md](RECOVERY.md) | history store layout, history/restore API, rollback semantics |
| [README.md](../README.md) | quick start, providers, profiles, auth, mobile/PWA section |

## Milestones (git history)

1. `feat(core): deterministic mutation guards, history and per-run rollback`
   — guards in the KB write path (`packages/core/src/knowledge-base/guards.ts`), append-only
   history + content snapshots under `<bundle>/.understory/`, atomic writes, per-run rollback,
   structured tool rejections (`{rejected:{code,message,hint,violations}}`), actor attribution.
2. `feat: mutation transparency and recovery — history API, diffs, version restore`
   — unified-diff engine (`packages/core/src/util/diff.ts`), `/api/guards`, `/api/history*`,
   `/api/restore` with conflict-checked restore (409 on stale hash), web History view.
3. `web: touch-first mobile shell, PWA app shell, guard-aware chat chips`
   — phone shell + desktop shell from one codebase, touch graph gestures, fullscreen chat,
   service worker that caches only the static shell, `Cache-Control: no-store` on `/api` + `/mcp`.

## Runtime requirements for deployment

- **Node** ≥ 20 (developed on 26). `pnpm install --frozen-lockfile`, then
  `pnpm -r build` (core → server → web). The server serves `packages/web/dist` itself,
  including SPA fallback and sub-path prefixes — one process, no separate web server needed.
- **Writable bundle root** (`BUNDLE_ROOT`). The app creates `.understory/` (history +
  snapshots) and `.traces/` next to the OKF markdown; markdown stays authoritative, there is
  no database. With `GIT_AUTOCOMMIT=true` the bundle must also be a git repo (or the app
  initialises one); `.understory/` is excluded from commits.
- **LLM config**: `LLM_API_BASE_URL` + `LLM_API_KEY` + `LLM_API_FORMAT` + `LLM_MODEL`
  (see README). Dreaming is off unless `DREAM_INTERVAL` is set.
- **Auth**: set `AUTH_TOKEN` in anything reachable beyond localhost; `/api` and `/mcp`
  both enforce bearer auth when it is set.
- **Headers/caching**: `/api` and `/mcp` responses carry `Cache-Control: no-store`. Keep
  that if you add a reverse proxy; the service worker also refuses to cache them.
- **docker-compose.yml does not pass `GUARD_*` or `LLM_TIMEOUT` through** (upstream doesn't
  pass `AGENT_MAX_STEPS` either). If you containerise, add the passthrough you need —
  defaults are conservative and documented in docs/GUARDS.md.
- **esbuild postinstall scripts are blocked on purpose** in this environment (`pnpm`
  never-runs build scripts); the build works via platform optionalDependencies. If you
  change dependency versions, re-check that nothing genuinely needs a lifecycle script.

## Tests

```bash
pnpm test                                   # core 183 + server 46, green at commit 26e8028
pnpm --filter @understory/web build         # tsc + vite, green
pnpm --filter @understory/server exec tsx scripts/mcp-smoke.mts   # optional, needs SMOKE_BUNDLE + key
```

UI verification (milestone 3) was done in a real Chromium against a disposable bundle with
a scripted mock LLM: phone shell, drawer browse, internal links, search, graph pan /
tap-to-open / legend / query-path replay, streamed chat with tool chips, history diff +
conflict-checked restore, settings, and the width sweep 320 / 360 / 390 / 768 / 844×390
plus desktop. Service-worker registration, manifest and cache contents were asserted in
the page (cache holds only `/assets/*`, `.png`, the manifest and `sw.js`).

## Known limitations

- **MCP client attribution**: the MCP SDK does not expose per-call client identity; history
  records attribute per transport + run id, not per connected MCP client.
- **PWA install prompt** depends on the browser's install criteria (HTTPS or localhost,
  engagement). The app exposes no fake install button; Settings explains the browser menu.
- **Restore semantics**: restoring writes the old content as a new recorded mutation
  (`action: "Restore"`); git history is never rewritten. Concurrent edits are caught by
  `expectedCurrentHash` (409) and the UI re-confirms.
- **Snapshot pruning**: `GUARD_HISTORY_RECORDS` prunes records *and* their snapshots; a
  version whose snapshot was pruned is listed but not restorable (`restorable: false`).
- Upstream open issues #52, #61 and #59 touch `dream.ts` mutation normalisation and
  `MutationOutcome` shapes — keep those stable when merging upstream changes.

## Upstream merge policy

Keep commits milestone-sized and module-scoped (core / server / web) so upstream changes
merge cleanly. Licence and attribution stay Apache-2.0 as upstream. No proprietary formats:
markdown + OKF remain the source of truth; `.understory/` is derived, rebuildable data.