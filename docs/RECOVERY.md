# Recovery: history, diffs, rollback and version restore

Markdown stays the single source of truth. On top of it, understory keeps a
best-effort **transparency and recovery layer** under `<bundle>/.understory/`
(a dot-directory — invisible to OKF conformance, indexes, graph and search,
and excluded from git autocommit):

- `history.jsonl` — append-only records of every **applied and rejected**
  mutation: timestamp, action, result, path, actor (`web-ui`, `mcp-http`,
  `stdio`, `dream`, `cli`, `rollback`, `restore`, …), profile, run id, tool,
  summary, guard violations (for rejections), override reason, before/after
  content hashes and body sizes.
- `snapshots/<sha256>` — content-addressed document versions. Every applied
  mutation stores the content it replaced *and* the content it produced, so
  any recorded version can be diffed or restored — with or without git.

The guard layer that fills these records is documented in
[GUARDS.md](./GUARDS.md).

## Automatic rollback of incomplete runs

A mutation run (agent add/update, dream, chat turn) that does not finish
cleanly — step limit reached, truncated response (`finishReason`
`length`/`content-filter`/`error`), client abort or provider error — is
treated as unreliable: **everything it wrote in that run is reverted**.

Rollback restores pre-run content in reverse order, but never clobbers a
later writer: each file is only reverted while it still holds exactly what
the run wrote (hash-checked). Files that changed since are left untouched and
reported as conflicts. Rollback is idempotent, records its own `Restore`
entries in the history, appends a compensating `log.md` line, regenerates the
index chain and commits like any mutation (when autocommit is on). Hot memory
is cleared afterwards, since the rolled-back writes poisoned the working set.

## Restoring a version

A restore brings a document back to a retained version. It is itself a
recorded, logged, committed mutation — **git history is never rewritten** —
and the pre-restore content is snapshotted, so restores are reversible too.

Restores are conflict-checked: the caller passes the revision it saw
(`expectedCurrentHash`); if the document changed or vanished since, the
restore is refused (`409`) instead of clobbering. A reason (≥ 8 characters)
is required and stored with the record.

### In the web UI

**History** (sidebar bottom bar, or the `history` button on any concept):

- Filter by result (applied/rejected) and by path; paginated, newest first.
- Select a record for its metadata (actor, profile, run, tool, body-size
  delta, override reason) and a **unified diff** of the change — or, for
  rejections, the guard violations with messages and retry hints.
- *Show previous / resulting version* renders the full raw content.
- **Versions of \<path\>** lists every retained version of the document
  (newest first, current marked). `restore` asks for a reason, then applies
  the conflict-checked restore; on a conflict the version list refreshes so
  you can confirm against the current state.

### HTTP API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/history?path=&result=&limit=&beforeId=` | Records, newest first (cursor pagination) |
| `GET /api/history/:id` | One record + rendered diff hunks (`hasBefore`/`hasAfter`/`hunks`) |
| `GET /api/history/:id/content?which=before\|after` | Raw retained content of one side |
| `GET /api/history/versions?path=` | Distinct versions of a document, `current` marked, `restorable` flagged |
| `POST /api/restore` `{path, snapshotHash, expectedCurrentHash?, reason}` | Conflict-checked restore — `409` with `currentHash` on conflict, `404` when the snapshot was pruned, `400` on invalid input |
| `GET /api/guards` | The effective guard configuration |

All endpoints sit behind the same auth as the rest of `/api` (single
`AUTH_TOKEN` or per-profile key) and are served per resolved memory.

## Retention

The history keeps the newest `GUARD_HISTORY_RECORDS` records (default
5000); pruning drops snapshots no surviving record references. Pruned
versions stay *listed* (the record survives) but are marked not restorable —
the audit trail outlives the content it describes. History writes are
best-effort: a failure to record is logged loudly and never blocks a
mutation, because transparency must not become a single point of failure for
the write path.

## Limitations

- **Per-call MCP client identity is not available.** The MCP SDK does not
  expose which client produced a call within a session, so attribution is
  per transport plus the agent run id.
- **Rollback covers agent runs, not human edits.** A restore/reject by the
  web UI is deliberate; rollback only undoes *incomplete runs*.
- **`.understory/` is not git-versioned.** Git tracks the authoritative
  markdown; the guard metadata would only duplicate it in every clone. The
  snapshots are the recovery source when git is off or unavailable.
