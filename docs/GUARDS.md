# Mutation safety: guards, history, rollback

Every write into a bundle — from the web UI, the MCP server, the dream
scheduler, the CLI, or a direct API call — goes through one write path
(`KnowledgeBase`) with deterministic, application-level guards. They do not
trust prompt instructions, model behavior, or caller intent: each rule is a
pure check on the critical path, so a confused, truncated or adversarial tool
call cannot destroy document content.

A rejected mutation **leaves the original bytes intact**, changes nothing
derived (indexes, log), and returns a descriptive, retryable error
(`code` + `message` + `hint`). Legitimate destructive changes stay possible
through one explicit, recorded mechanism: an `override`.

## The guards

| Code | Fires when | Overridable? |
| --- | --- | --- |
| `EMPTY_BODY` | The resulting body is empty/whitespace (includes frontmatter-only writes) | No — the fix is to write real content or use a confirmed deletion |
| `CONTENT_LOSS` | A write removes ≥ `GUARD_MAX_LOSS_CHARS` body characters **and** ≥ `GUARD_MAX_LOSS_RATIO` of the existing body | Yes — `override` with a reason |
| `UNBALANCED_FENCE` | The new body ends with an unclosed code fence (the deterministic signature of a truncated model response) | Yes — `override` with a reason |
| `SECTION_NOT_FOUND` | `patch_concept` targets a heading that does not exist (no more silent appends) | Yes — pass `replace_section.when_absent: "append"` to genuinely add a section |
| `SECTION_AMBIGUOUS` | The target heading matches more than one section | No — resolve the duplicates first (e.g. `replace_body`) |
| `NOT_READ` | An agent run mutates an existing concept it never read during the run | No — `read_concept` first |
| `STALE_REVISION` | The concept changed since the run read it (another writer landed first) | No — re-read and re-apply; never force over a concurrent change |
| `DELETE_UNCONFIRMED` | Any `delete_concept` without a valid `override` | The override **is** the mechanism |
| `INVALID_FRONTMATTER` etc. | Conformance errors from the OKF layer | No — fix the input |

Guarantees that make the above meaningful:

- **Revisions.** Every concept read carries a `revision` (SHA-256 of the raw
  file). Agent-run writes are checked against the revision the run actually
  read, so two agents can never silently overwrite each other.
- **Atomic writes.** Documents are written tmp-file → fsync → rename. A crash
  mid-write leaves the old or the new complete file, never a truncated one.
  Stranded temp files are dot-prefixed and invisible to the OKF walkers.
- **All-or-nothing runs.** If an agent run ends abnormally — step limit,
  truncation (`finishReason: length`/`content-filter`/`error`), abort, or
  provider error — everything it wrote in that run is rolled back
  (see [Recovery](./RECOVERY.md)). A run that finished cleanly is never
  touched.
- **Recorded refusals.** Rejections land in the mutation history too, so a
  misbehaving client is visible, not silent.

## The override

Destructive intent stays possible, but only explicitly and on the record:

```json
{ "override": { "confirmed": true, "reason": "Duplicated a whole book by mistake." } }
```

An override counts only when `confirmed === true` and `reason` is a real
sentence (≥ 8 characters). Valid overrides are recorded verbatim in the
mutation history (`override.reason`) and show up in the history UI.

## Mutation history

Every applied **and** rejected mutation is appended to
`<bundle>/.understory/history.jsonl`, with content snapshots of what it
replaced under `<bundle>/.understory/snapshots/<sha256>`. Records carry:
timestamp, action, result, path, actor (`web-ui`, `mcp-http`, `stdio`,
`dream`, `cli`, `rollback`, `restore`, …), profile, run id, tool, summary,
violations (for rejections), override reason, before/after content hashes and
body sizes.

`.understory/` is a dot-directory: invisible to OKF conformance, indexes,
graph and search; excluded from git autocommit (git versions the authoritative
markdown — the guard metadata would only duplicate it). Markdown stays the
single source of truth; the history store is best-effort transparency and
recovery data, and a history failure never blocks a mutation (it is logged
loudly instead).

Retention: the newest `GUARD_HISTORY_RECORDS` records (default 5000). Pruning
also drops snapshots no surviving record references.

## Configuration

All knobs are optional; unusable values warn at startup and keep the default
(never a silent fallback, never a crash). See [.env.example](../.env.example).

| Env var | Default | Meaning |
| --- | --- | --- |
| `GUARD_MAX_LOSS_CHARS` | `1000` | Absolute body-character loss that counts as substantial |
| `GUARD_MAX_LOSS_RATIO` | `0.5` | Body shrink ratio that counts as substantial |
| `GUARD_SECTION_STRICT` | `true` | Reject `replace_section` on missing headings (instead of appending) |
| `GUARD_REQUIRE_FRESH_READ` | `true` | Agent runs must read a concept before mutating it |
| `GUARD_HISTORY_RECORDS` | `5000` | History records retained before pruning |

`CONTENT_LOSS` requires **both** thresholds to be exceeded, so legitimate
small edits to large documents (and legitimate large trims of small ones) are
never blocked. Per-instance overrides are possible in code:
`new KnowledgeBase(root, { guards: { maxLossChars: 500 } })`.

## Known limitations

- **Per-call client identity is not available over MCP.** The MCP SDK does not
  expose which client/tool-call within a session produced a mutation, so
  attribution is per transport (`mcp-http`, `stdio`) plus the agent run id.
  HTTP MCP session ids would close this gap if the SDK surfaces them.
- **Rollback is hash-checked, not locked.** If a file changed *after* an
  incomplete run wrote it, rollback leaves the newer content alone and reports
  a conflict — it never clobbers a later writer.
- **Direct API/script callers bypass revision guards** (they are trusted
  code); content guards and deletion confirmation still apply. Pass a
  `MutationContext` with a `runId` to opt into the full agent contract.
