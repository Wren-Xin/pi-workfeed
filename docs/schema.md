# Workfeed wire format v3 — protocol specification

**Status:** normative for `schemaVersion = 3` (the producer's write version since the wire v3 bump).
The wire version is its own axis and does not follow the package version (§10), so this
document applies to every release that ships `v: 3` — see `docs/versioning.md`. The frozen
`v: 1` / `v: 2` contracts remain readable and are unchanged; their machine files are
[`../schemas/workfeed-event-v1.schema.json`](../schemas/workfeed-event-v1.schema.json) and
[`../schemas/workfeed-event-v2.schema.json`](../schemas/workfeed-event-v2.schema.json).
**Machine-readable form:** [`../schemas/workfeed-event-v3.schema.json`](../schemas/workfeed-event-v3.schema.json).

This is a protocol, not a feature tour. If you write a consumer (an analyzer, an importer,
another agent), the tables below are what you may rely on; anything not stated here is
implementation detail and may change without a version bump. Terms **MUST / SHOULD / MAY**
are used in their RFC 2119 sense.

A producer that violates an invariant in §5 is buggy, and the correct consumer behaviour is
to detect it (see §11), not to silently average it away.

## Freeze (applies to every release that ships `v: 1`, and to `v: 3` the same way)

`schemaVersion = 1` is **frozen forever**: its machine file
(`workfeed-event-v1.schema.json`) and snapshot (`test/fixtures/schema-freeze-v1.json`) are
untouched, and `test/schema-freeze.test.mjs` still rebuilds that summary field by field.
Since the wire v3 bump the producer writes `v: 3`, and `v: 3` lives under the same discipline with its
own snapshot (`test/fixtures/schema-freeze-v3.json`).

Changing a wire format is allowed, but it is a version decision, not a patch: bump the wire
version per `docs/versioning.md`, ship the new version beside the frozen ones, and update
the snapshot in the same commit. Fields may still be documented better, and the *digest* —
a derived view — may grow new lines without touching this document.

## 1. Transport and file layout

```text
${PI_WORKFEED_DIR:-~/.pi/agent/logs}/<YYYY-MM-DD>/
├── workfeed-<sid>.jsonl         # truth: append-only event stream
└── workfeed-<sid>.digest.md     # derived: a projection of the .jsonl, delete-safe
```

- One session owns **exactly one** `.jsonl` file. `<YYYY-MM-DD>` is the day the session
  first logged; a session resumed after midnight keeps appending to its original file
  instead of starting a second one, so a consumer looking for a session SHOULD search all
  date directories for `workfeed-<sid>.jsonl` rather than assume today's directory.
- Files are created with mode `0600` inside a `0700` directory (POSIX; Windows applies them
  only partially). Treat the directory as sensitive regardless — see §7.
- `workfeed-<sid>.digest.md` is **derived data**. Deleting it MUST be safe (see §9).

## 2. Line grammar

- Encoding UTF-8, no BOM. One JSON object per line, terminated by `\n`. No pretty-printing,
  no comments, no multi-line objects.
- **Append-only.** Existing bytes are never rewritten, reordered or truncated by the producer.
  Ordering is by `ts` (non-decreasing); equal `ts` values are permitted and their relative
  order is meaningful (a `tool` `start` precedes its `end`).
- A **torn final line** is the expected artifact of a killed process. A parser MUST ignore
  a final line that does not parse, and MUST NOT treat it as corruption of earlier lines.
- **Corruption before the tail is not "recovered"; it is damage.** A parser MUST report
  unparsable lines by number, MUST NOT present its aggregates as complete, and MUST NOT
  silently continue as if the file were whole. The producer's own reader reports
  `corrupt`, `badEnvelope` and `unknown` as three distinct classes (`parseLogDetailed`
  in `extensions/journal/replay.ts`); a consumer SHOULD do the same rather than collapsing
  everything into "skipped".
- An **envelope violation** (unexpected `v`, missing or mistyped `ts`/`sid`/`task`/`t`) is
  a producer bug: reject the line, report it with a reason.
- An **unknown `t`** is normal forward compatibility: keep the line, label it, and do not
  let it contribute to any aggregate you do not understand.
- A parser MUST skip lines whose `v` is not `1`, `2` or `3` (or unknown), rather than
  guessing their meaning.
- Unknown keys MUST be tolerated (forward compatibility). Absent keys MUST be treated as
  "not recorded", never as a default value.

## 3. Envelope (every line)

| Field | Type | Req | Constraints |
|---|---|---|---|
| `v` | integer | yes | `3` for this document's producer; frozen `1`/`2` lines remain readable (§13, §14) |
| `ts` | integer | yes | epoch milliseconds, non-decreasing within a file |
| `sid` | string | yes | non-empty session id, constant within a file |
| `task` | integer | yes | ≥ `0`; `0` only before the first user prompt; **non-decreasing**, incremented once per user prompt |
| `item` | integer | no | ≥ `1`; id of the work item that was `in_progress`; absent when none |
| `pid` | integer | v3 | process id of the writing process — required on **v3 lines only** (conditional: `if v=3 then pid`); frozen v1/v2 lines never grow it and are read exactly as their own schemas describe. Lets overlapping writes (restart, re-run) be attributed to their process |
| `t` | string | yes | one of the event types in §4 |

`task` and `item` are the **join keys**. Their guarantees:

- `task` is assigned per session and **survives process restarts**: a producer MUST continue
  from the highest `task` already present in its file (§5, I1). Two lines with the same
  `sid` and `task` and different prompts is a protocol violation.
- `item` ids are **unique within a session**: never reused after `clear` (§5, I2). Two items
  with the same id in one session is a violation.
- **The source of `item` is replaceable.** The wire format says "the work item that was
  in_progress", not "the id of `workfeed_todo`": by default the todo extension supplies it,
  but a planner, an external issue list, or another extension may supply the same ids as
  long as they are unique per session and stable while the item exists. Consumers MUST treat
  `item` as an opaque id and MUST NOT assume the producing tool. `todo` snapshots are then
  just that source's state, which is why the digest treats them as evidence rather than as
  the definition of work.
- A `tool` `end` line **repeats the attribution captured at `start`**, not the state at
  finish (§5, I3). A consumer MUST use each line's own `item`; pairing `start`/`end` by
  timestamp to infer attribution is wrong by design.
- Item identity is **positional, not semantic**: the producer matches items by their `text`.
  Reword an item and it becomes a new id with fresh timing. Do not assume two equal texts
  across sessions are the same work.

### Scope of the join keys: session-local, not business ids

`task` and `item` are counters inside one `sid`. They are sufficient to join everything
inside one session and **insufficient** to compare sessions:

| Key | Scope | Stable across | Not stable across |
|---|---|---|---|
| `sid` | one session | restarts of the same session (same file) | `/new`, fork, compaction into a new session |
| `task` | one `sid` | process restarts (producer resumes the counter) | sessions — `task 3` in two sessions are unrelated |
| `item` | one `sid` | `clear` (ids are never reused) | sessions, and reworded items within a session |

Therefore a cross-session key MUST be built as `(sid, task)` or `(sid, task, item)`; a
consumer MUST NOT compare `task`/`item` values across files and infer that the same work
happened. Aggregating across sessions is allowed only over *dimensions* (tool names,
durations, failure rates), never over these ids directly.

v1 deliberately ships **no** globally unique task or item id: a stable id would have to be
assigned by the model (or a planner) rather than derived from a position, and inventing one
inside the producer would silently change the meaning of `task`. If a future version adds
`tid` / `iid`, those fields are additive and the positional keys above keep their meaning.

## 4. Event catalog

Field tables list **extra** fields only; the envelope of §3 is implied. "Req" = required
(MUST be present); "opt" = MAY be absent. `—` in `phase` means the event has no phase.

### `session`

Emitted on `session_start` (startup, resume, `/new`, fork).

| Field | Type | Req | Notes |
|---|---|---|---|
| `reason` | string | opt | producer-supplied reason (`startup`, `resume`, …) |
| `cwd` | string | opt | working directory; last path segment only when content is off (§7) |
| `sessionFile` | string | opt | pi session file; basename only when content is off |
| `model` | string | opt | model id at that moment |
| `provider` | string | opt | provider id |
| `pid` | integer | opt | process that wrote the line — distinguishes the runs of one file |

A file MAY contain several `session` lines (one per process). Consumers MUST NOT treat a
second `session` line as a new session: `sid` is the session identity.

Its envelope `task` is the writing process's counter at emission time, i.e. the **last
task of the previous process** after a restart (0 on a fresh session). It therefore
differs by one from the `prompt` line that follows it — the counter increments on that
prompt — and consumers MUST NOT join `session` to `prompt` on `task`; join on `sid` and
ordering instead.

### `prompt`

| Field | Type | Req | Notes |
|---|---|---|---|
| `chars` | integer | yes | length of the prompt, always recorded |
| `text` | string | opt | ≤3000 chars, scrubbed; omitted when content is off |
| `model` | string | opt | model that will serve this task |
| `thinking` | string | opt | thinking level |

Written only for **user** prompts. A tool-injected or compaction turn produces no `prompt`
line and no `settle` line.

### `agent_start`

No extra fields. Marks the agent loop beginning after a `prompt`.

### `turn`

| `phase` | Field | Type | Req | Notes |
|---|---|---|---|---|
| `start` | `turn` | integer | yes | 0-based index within the task; pi numbers the first turn `0` |
| `start` | `model` | string | opt | model serving this turn |
| `end` | `turn` | integer | yes | same index as its `start` |
| `end` | `durMs` | integer | opt | `turn_start`→`turn_end` wall clock |
| `end` | `outcome` | string | opt | producer-supplied outcome token |
| `end` | `stopReason` | string | opt | provider stop reason |
| `end` | `usage` | object | opt | raw provider usage, passed through (`input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`…) |
| `end` | `tools` | integer | opt | tool calls executed in this turn |
| `end` | `provider` | string | opt | provider serving this turn (v3) — joins with `turn.start` model for model-switch attribution |
| `end` | `error` | object | opt | failed-turn diagnostic (v3): `{class, message≤200, code?, retryable?, attempt?}`, scrubbed; `code`/`retryable`/`attempt` are reserved slots a producer MUST NOT write until documented; absent when the turn did not fail |

`usage` is the provider's own object and MUST be treated as producer-specific; use
`settle.tokens` for normalized numbers (§8).

### `tool`

| `phase` | Field | Type | Req | Notes |
|---|---|---|---|---|
| `start` | `id` | string | yes | call id; correlates with the `end` line |
| `start` | `name` | string | yes | tool name |
| `start` | `parent` | string | opt | parent call id for nested calls |
| `start` | `args` | object | opt | policy-shaped (§7); may be `{keys,stringBytes}` in `shape` mode |
| `end` | `id` | string | yes | same id as its `start` |
| `end` | `name` | string | yes | tool name |
| `end` | `durMs` | integer | opt | monotonic `execute()` duration — trust this one (§8) |
| `end` | `wallMs` | integer | opt | `start`→`end` wall clock, includes scheduling |
| `end` | `isError` | boolean | yes | whether the call failed |
| `end` | `exitCode` | integer | opt | process exit code when the tool reports one |
| `end` | `truncated` | boolean | opt | producer-side truncation of the output |
| `end` | `outBytes` | integer | opt | true output size in bytes, before excerpting |
| `end` | `out` | string | opt | excerpt (≤`PI_WORKFEED_EXCERPT`), scrubbed; omitted when content is off |

Invariant I4: within a file, each `id` has **at most one** `start` and **at most one** `end`,
and an `end` NEVER precedes its `start`. An `id` with a `start` and no `end` is legal — the
process died (§12).

### `todo`

Full snapshot of the list, written **only when the list changes** (identical snapshots are
deduplicated by the producer, and by the journal as a defence in depth).

| Field | Type | Req | Notes |
|---|---|---|---|
| `rev` | integer | opt | monotonic snapshot counter within the session |
| `items` | array | yes | ordered list, `[]` = emptied |

Each entry:

| Field | Type | Req | Notes |
|---|---|---|---|
| `id` | integer | yes | ≥1, unique within the session |
| `status` | string | yes | `pending` \| `in_progress` \| `completed` |
| `elapsedMs` | integer | yes | accumulated completed in-progress time |
| `text` | string | opt | ≤120 chars, scrubbed; omitted when content is off |
| `textChars` | integer | opt | length of `text`, present **instead of** `text` when content is off |

**Snapshots replace, ids accumulate.** Each `todo` line is the full current list, so the
*last* line is the current state — but ids are unique per session (§3, I2), which means a
consumer SHOULD accumulate items by id instead of keeping only the last snapshot. Taking
only the last one loses the timing of items that no longer exist but that `tool` lines still
reference: after a `clear`, the item table would read "none" while slowest-calls still
cites `item 1`. The digest therefore merges snapshots and marks vanished items as dropped,
keeping their `elapsedMs` (§8, I8: absence is not zero).

`rev` MUST be non-decreasing. A consumer reading the last `todo` line gets the current list;
a consumer reconstructing item timing SHOULD process snapshots in order and treat
`elapsedMs` as authoritative (it is the producer's accumulated number, not a reconstruction).

### `user_bash`

A command run by the user outside the agent loop.

| Field | Type | Req | Notes |
|---|---|---|---|
| `chars` | integer | yes | always recorded |
| `command` | string | opt | ≤4000 chars, scrubbed; omitted when content is off |

### `provider`

Only written for HTTP status ≥ 400.

| Field | Type | Req | Notes |
|---|---|---|---|
| `status` | integer | yes | HTTP status |
| `requestId` | string | opt | provider request id, when exposed |

### `compact` / `compact_failed`

Both are written from pi's `session_compact` / `session_compact_failed` events, so the
fields below are exactly what pi reports. There is no "tokens after" count: pi records the
context size *before* compaction and rebuilds the context afterwards, and it does not hand
the post-compaction size back to extensions. Do not expect a symmetric pair.

| `t` | Field | Type | Req | Notes |
|---|---|---|---|---|
| `compact` | `reason` | string | opt | what triggered it: `manual`, `threshold` or `overflow` |
| `compact` | `before` | integer | opt | tokens in context before compaction (`CompactionEntry.tokensBefore`) |
| `compact` | `willRetry` | boolean | opt | the aborted turn is retried after this compaction (overflow recovery) |
| `compact_failed` | `reason` | string | opt | what triggered it |
| `compact_failed` | `error` | string | opt | pi's `errorMessage`; absent when it was aborted rather than broken |
| `compact_failed` | `aborted` | boolean | opt | cancelled or aborted — a no-op, not a failure |
| `compact_failed` | `willRetry` | boolean | opt | the aborted turn would have been retried |

A compaction that fails changes no task or tool row, so the digest reports it in
`## data quality` instead of leaving a clean-looking summary. The digest separates three
outcomes: `completed`, `failed`, and `skipped`. A `skipped` entry is an empty answer, not a
breakage — either the turn was aborted, or pi replied "Nothing to compact (session too small)"
because a manual `/compact` ran before the context reached the keep-recent threshold. That is
the normal answer to a premature `/compact`, it is not counted as a failure, and its reason
is kept so the reader can tell why nothing happened.

### `settle`

Closes one task. Written **only** when a user prompt opened a task (no prompt ⇒ no settle;
this is what keeps "duration 0 with the previous task's counters" from existing).

| Field | Type | Req | Notes |
|---|---|---|---|
| `taskMs` | integer | yes | `prompt`→`agent_settled` wall clock |
| `aborted` | boolean | yes | whether the turn was aborted |
| `abortedReason` | string | opt | why the task did not run to completion (v3): `restart` \| `timeout` \| `user_interrupt` \| …; present only alongside `aborted: true`, absent (not null) when the producer cannot say. **Current producers cannot say**: real pi reports only `aborted: boolean` on `agent_settled`, so the slot is reserved and unwritten until a pi release carries a reason |
| `turns` | integer | yes | turns in this task |
| `tools` | integer | yes | tool calls in this task |
| `tokens` | object | yes | normalized buckets, next table |

`tokens`:

| Field | Type | Req | Notes |
|---|---|---|---|
| `input` | integer | yes | prompt tokens |
| `output` | integer | yes | completion tokens |
| `cacheRead` | integer | yes | cache-hit tokens (0 when unreported) |
| `cacheWrite` | integer | yes | cache-write tokens (0 when unreported) |
| `total` | integer | yes | reported total **when positive**, otherwise `input+output+cacheRead+cacheWrite`; self-hosted endpoints that omit or send `0` are normalized here |

### `shutdown`

| Field | Type | Req | Notes |
|---|---|---|---|
| `reason` | string | opt | why the process ended |
| `turns` | integer | opt | counters of **that process** |
| `tools` | integer | opt | counters of that process |
| `tasks` | integer | opt | settled tasks seen by that process |
| `lastTaskMs` | integer | opt | last task duration seen by that process |

These are process-local counters and MUST NOT be used as session aggregates (§9).

### `evidence_failed`

New in wire v3 (§14). Written by `action=complete` when the atomic todo+evidence append
FAILS: the todo row was not written, the item stays open, and this row is the only trace
that a completion was even attempted.

| Field | Type | Req | Notes |
|---|---|---|---|
| `item` | integer | opt | work item whose completion could not be persisted |
| `reason` | string | yes | scrubbed failure reason, ≤300 chars |

### `checkpoint`

New in wire v3 (§14). One row per lifecycle step of a todo item's mandatory checkpoint. A
checkpoint carries two types — a boundary **signal** and at least one **count bound** (`fallback`
turns and/or `afterMs`) — and a write that omits either type is refused, so on current writes
`signal` and one bound are always present. `create`/`modify` land when a write introduces or
changes a checkpoint; `rearm` when a fired (paused) watch is revived by a real change to its own
item; `deactivate` when the item completes, is cleared or is dropped from a write; `fire` when a
reminder actually fires. Digest checkpoint metrics read only these rows.

| Field | Type | Req | Notes |
|---|---|---|---|
| `op` | string | yes | `create` \| `modify` \| `rearm` \| `deactivate` \| `fire` |
| `itemId` | integer | opt | work item the checkpoint belongs to |
| `signal` | object | opt | boundary type as declared: `{kind: tool\|command\|pattern, value≤120}`; absent only on pre-redesign reconstructed rows |
| `fallback` | integer | opt | count type: turn bound without a real change (1–20) |
| `afterMs` | integer | opt | count type: wall-clock bound (ms) without a real change |
| `trigger` | string | opt | fire rows only: `signal` \| `turns` \| `time` (older logs may spell the turn bound `fallback`) |
| `rounds` | integer | opt | fire rows only: turns without a real change at fire time |
| `elapsedMs` | integer | opt | fire rows only: wall-clock ms since the last real response at fire time |

## 5. Invariants

1. **I1 — task continues.** `task` is non-decreasing per file and continues from the
   maximum already present. A resumed process MUST replay the existing log before assigning
   the next task index.
2. **I2 — item ids unique per session.** Never reused, including after `clear`.
3. **I3 — attribution frozen.** `tool` `end` carries the `task`/`item` of its `start`.
4. **I4 — one start, one end per call id**, in that order; a `start` may have no `end`.
5. **I5 — todo only on change**, `rev` non-decreasing.
6. **I6 — single writer.** One process appends to a file at a time.
7. **I7 — digest is a pure projection.** `parse → aggregate → buildDigest`, no process
   memory, no retention cap, deterministic bytes.
8. **I8 — absence is not zero.** A missing field means "not recorded"; `0` means measured
   zero. Consumers MUST NOT conflate them.

## 6. Nullability and absence

- Optional fields are **omitted** when unrecorded; the producer does not emit `null`.
- Numbers are integers in milliseconds, tokens or bytes; they are never floats, never
  strings. A consumer MUST tolerate an unexpected `null` defensively (and treat it as
  "not recorded"), but a producer MUST NOT send one.
- Booleans are JSON booleans (`true` / `false`), not `0` / `1`.
- `item` absent means "no item was in progress". `item: 0` is not a valid value.

## 7. Privacy channels

Collection is a policy with an owner per channel. A metadata-only log contains no free text.

| Channel | Default | `PI_WORKFEED_CONTENT=0` | Owner |
|---|---|---|---|
| `t`, `ts`, `sid`, `task`, `item` | kept | kept | fixed |
| tool `name`, `durMs`, `wallMs`, `isError`, `exitCode`, `outBytes` | kept | kept | fixed |
| `usage` / `tokens` / `turn` counters | kept | kept | fixed |
| `todo` `id`, `status`, `elapsedMs`, `rev` | kept | kept | fixed |
| `tool` `args` for built-in tools (`command`, `pattern`, `path`) | kept, clipped 2000, scrubbed | omitted (`args` = shape) | `PI_WORKFEED_ARGS` |
| `tool` `args` for unknown tools (MCP, other extensions) | JSON, clipped 1200, **every string scrubbed** | omitted (`args` = shape) | `PI_WORKFEED_ARGS` |
| `prompt` `text` | kept ≤3000, scrubbed | omitted (`chars` only) | `PI_WORKFEED_CONTENT` |
| `tool` `out` | kept ≤`PI_WORKFEED_EXCERPT`, scrubbed | omitted (`outBytes` only) | `PI_WORKFEED_CONTENT` / `PI_WORKFEED_EXCERPT` |
| `write` / `edit` body | never — byte counts only | never | fixed |
| `cwd`, `sessionFile`, `args.path` | full | last path segment, `<…>/name` | `PI_WORKFEED_CONTENT` |
| `todo` `items[].text` | kept ≤120, scrubbed | omitted (`textChars` only) | `PI_WORKFEED_CONTENT` |
| `user_bash` `command` | kept ≤4000, scrubbed | omitted (`chars` only) | `PI_WORKFEED_CONTENT` |

`PI_WORKFEED_ARGS` ∈ {`full`, `redacted`, `shape`, `off`}; default `shape` when
`PI_WORKFEED_CONTENT=0`, else `redacted`. `shape` records `{keys, stringBytes}` — which
arguments existed and how large, never values. `off` omits `args` entirely.

Argument values are scrubbed in **every** mode, including `full` and the fallback branch for
unrecognized tools. Recognized shapes: `--token …`, `Authorization:` / `Bearer`,
`API_KEY=` / `PASSWORD=` / `DATABASE_URL=` style assignments, `sk-…` / `ghp_…` / `AKIA…`,
JWTs, inline PEM private keys, `curl -u u:p`, `scheme://user:password@host`.

**Best effort, not a guarantee.** A secret shaped like an ordinary word survives. Do not
treat a log as credential-free because it went through the scrubber.

Files `0600`, directories `0700` (POSIX; Windows honour them partially). Even metadata tells
which tools ran on which files for how long.

## 8. Measurement definitions

Definitions are normative: a consumer computing a different number MUST name it differently.

| Measurement | Definition | Source |
|---|---|---|
| **Task duration** | wall clock, user prompt → `agent_settled`; includes model latency, tool time and queueing | `settle.taskMs` |
| **Turn duration** | `turn_start` → `turn_end`: one model request plus its tool execution | `turn.end.durMs` |
| **Tool duration** | monotonic `execute()` duration reported by pi; the number to trust for "this command was slow" | `tool.end.durMs` |
| **Tool wall time** | `start`→`end` including scheduling and streaming; an upper bound only | `tool.end.wallMs` |
| **Item duration** | accumulated `in_progress` time; counts model and tool time alike; cannot separate agent work from a human leaving the terminal | `todo.items[].elapsedMs` |
| **Tokens** | normalized bucket from `usage`; `total` falls back to the sum of parts when the provider omits it or sends `0` | `settle.tokens` |
| **Digest wall clock** | sum of `settle.taskMs`, so concurrent/serialised tasks are not double-counted as one span | digest `## tasks` header |
| **Cost** | **estimates are not surfaced.** A self-hosted endpoint reports `cost: 0`, and many report a per-turn cost object tagged `totalFromProvider: false` — a local figure, not a bill — so no amount is derived from either. Only a numeric cost the host reports is summed. `usage` itself passes through to the log untouched; the digest line states which case the log was in. | `turn.end.usage.cost` |

## 9. Digest contract

The digest is a projection of the log: `parse → aggregate → buildDigest`
(`extensions/journal/replay.ts`, no pi API, no I/O beyond the read).

- **No dependence on the collector.** Every line on disk is rendered, not just the part the
  current process witnessed.
- **No retention cap on the counters, caps on the rendered lists.** 250 tasks and 2 100 calls
  are counted exactly; what the digest *shows* is capped — `## tools` lists the eight names
  with the highest total, `slowest calls` the top five by `durMs`, `last failures` the last
  five failing calls. A row missing from a list means "outside the cap", never "absent from
  the log"; a consumer that needs completeness MUST read the JSONL.
- **Deterministic.** Header timestamp is the last event's `ts`, so the same file yields
  byte-identical bytes; digests can be diffed or checksummed.
- **Deletable.** `rebuildDigest(path)` restores it offline, with no pi process involved.
- **States its own coverage.** `## data quality` reports finished calls, `start` lines with
  no matching `end`, item-attribution ratio, tasks with a non-zero token total, and a
  **log integrity** line: lines read, lines dropped (unparsable / envelope violations with
  the line number), a torn tail when there was one, and unknown event types. A low
  attribution ratio or a damaged file is a fact about the data, not something to hide.
- **Section sources.** `settle` → task table; `tool` `phase:"end"` → tool rollup and
  slowest/last-failure lists; the last `todo` → item table; `session` / `prompt` → model,
  provider, cwd. Counters inside `shutdown` lines are **not** digest sources. `## anomalies`
  (0.3 line) derives from the same truth layer: `turn.end` outcome, settle intervals,
  distinct envelope pids, consecutive same-name failed calls (retry storms, ≥3), and
  `checkpoint` rows (fire→update response accounting counts todo rows between fires).
  A clean session prints exactly one line (`- none recorded`).
- The digest is Markdown for a model to read, not a data format. Consumers wanting numbers
  MUST read the JSONL; the digest may be stale by one task.

## 10. Versioning and compatibility

- `v` is the **wire** version. It changes only for a breaking change: removing or renaming a
  field, changing a field's type or meaning, changing an invariant's guarantee.
- **Additive** fields do not bump `v`: consumers tolerate unknown keys.
- A producer MUST NOT reuse a field name for a different meaning within `v = 1`.
- Consumers MUST reject unknown `v` values (§2) rather than best-effort parse them. As of
  wire v3 the reader accepts exactly `v ∈ {1, 2, 3}`; everything else is still rejected. See §13–§14.
- The wire version is only **one of three independent axes**. It does not follow the npm
  package version, and neither follows a git tag: see `docs/versioning.md` for how the three
  relate, when each moves, and the release checklist that keeps them from drifting apart.

## 11. Consumer checklist

If you build a parser or an analyzer, verify these in this order — each one is a real
failure mode, not a hypothetical:

1. Skip the torn last line; do not abort the file.
2. **Report any other unparsable line by number**, and say your aggregates cover only the
   readable part. Distinguish unparsable, envelope-violating and unknown-type lines —
   three different failures, three different responses.
3. Reject lines with unknown `v`; label unknown `t`; ignore unknown keys.
4. Use each line's own `task`/`item`; never reconstruct attribution from timestamps.
5. Treat a missing field as "not recorded"; do not substitute `0`.
6. Count `start` lines without `end` and report them; do not average them into tool time.
7. Use `durMs` for tool latency; `wallMs` only as an upper bound.
8. Confirm `task` is non-decreasing; a duplicate `task` after a `prompt` means the producer
   lost its counter — report it.
9. Confirm `item` ids are unique; a reused id means two lists were conflated — report it.
10. Use `settle.tokens.total` as-is (already normalized); do not re-derive a "better" total.
11. Never use `shutdown` counters as session totals.
12. Never compare `task`/`item` values across sessions; see the scope table in §3.
13. Accept `v ∈ {1,2,3}`: a `v:2` line is the `t:"evidence"` event added in §13; a `v:3`
    line is a wire-v3 producer line (§14). Do not reject them as unknown versions, and do
    not fold an evidence line into the `t:"todo"` row beside it — the two are separate
    events sharing one append and one `ts`.
14. Attribute overlapping writes with `pid` (v3): a restart lets two processes append to
    one file; since v3 every **v3 line** names its writer — and a v3 line without a valid
    pid (`integer ≥ 1`) is an envelope violation: reject it and report the reason. Frozen
    v1/v2 lines carry no envelope pid and are accepted as-is; the rule is per line
    version, not per file.
15. Treat evidence as a **self-reported lead**, not verification: a completed todo with no
    paired evidence line is *not collected*, a neutral state — not a failure, an incomplete
    task, or a protocol violation. Coverage counts only the evidence lines actually present;
    never render a confidence score or a "verified" verdict.

Logs may mix v1 and v2 lines; a reader that drops v2 loses completion evidence without any
integrity error to warn it.

## 12. Known gaps

- **No `end` line ⇒ not in the tool table.** A crashed or killed call has a `start` and
  nothing else. The digest reports the count in `## data quality`; a consumer doing its own
  analysis must count `phase:"start"` versus `phase:"end"`.
- **Filename vs directory.** A session that spans midnight lives in the day it *started*;
  tools that only glob today's directory will miss it.
- **No schema-level validation in the producer.** Fields are written by hand in TypeScript;
  `schemas/workfeed-event-v1.schema.json` is normative for consumers, and the test suite
  validates shipped fixtures against it, but a producer-side regression is caught by tests
  only.
- **`usage` is passthrough.** Its keys are provider-specific; only `settle.tokens` is normalized.
- **No cross-session identity.** `task`/`item` are counters, not business ids (§3). Cross-session
  analysis is limited to dimensions until a future version adds explicit ids.
- **Integrity is reported, not repaired.** A damaged line is named in the digest and
  `hasDamage(integrity)` returns true for a caller (`replayLog`); nothing rewrites the log.
  Repairing truth is out of scope on purpose.

## 13. Wire v2 — completion evidence (additive, v1 stays frozen)

Wire v2 adds **one** event type and changes nothing else. The 11 original types stay `v = 1`
and their schema (`workfeed-event-v1.schema.json`) plus frozen snapshot are untouched; a
single log file legitimately mixes v1 and v2 lines (and, since wire v3, v3 lines as well —
see §14).

**`t:"evidence"`** (always `v = 2`) is a completion evidence package. It is written by
`action=complete` in the **same single append** as the completed `todo` row, so there is no
state where a task is recorded complete but its evidence was lost. A write failure is
surfaced to the model and the item is left open.

| Field | Req | Meaning |
|---|---|---|
| `v` | yes | const `2` |
| `ts` | yes | epoch ms; identical to the paired todo row |
| `sid` | yes | session id |
| `task` | yes | user-instruction index, same join key as v1 |
| `item` | opt | work item the evidence belongs to (the just-completed item) |
| `t` | yes | const `evidence` |
| `textChars` | yes | body length in characters; recorded even when the body is suppressed |
| `text` | opt | free-text evidence body, redacted; omitted when `PI_WORKFEED_CONTENT=0` |
| `commit` | opt | example checkable field: commit hash; kept even in metadata-only mode |
| `exitCode` | opt | example checkable field: test exit code; kept even in metadata-only mode |

Machine contract: `schemas/workfeed-event-v2.schema.json`.

**Consumer rules for v2 (in addition to §11):**

13. **Accept `v ∈ {1, 2, 3}`.** Compatibility reading spans parse → replay → aggregate → digest;
    rejecting v2 lines would drop evidence and misstate every downstream digest.
14. **Absence is neutral.** An item with no evidence line was simply *not collected*. It is
    not a failed task, not an incomplete task, and not a compliance breach. Never put it in
    a denominator.
15. **Evidence is self-reported at completion and locked; it is a lead for verification, not
    verification itself.** Do not emit a confidence score or the word "verified" from it —
    the model that wrote the evidence is the same model whose work it describes. The digest
    derives only coverage and externally-checkable leads (`commit`/`exitCode`); the consumer
    decides what to trust.

The body text is optional and is deliberately absent from the digest: it stays in the JSONL
truth layer, where a consumer that wants it can read it (subject to the privacy mode in §3).

## 14. Wire v3 — attribution & diagnostics (v1/v2 stay frozen)

Wire v3 is the producer's write version since the wire v3 bump. It changes five things and freezes
them the way v1 was frozen (snapshot `test/fixtures/schema-freeze-v3.json`). The 11
original types (v1) and `evidence` (v2) remain readable; a single log legitimately mixes
v1, v2 and v3 lines. Machine contract: `schemas/workfeed-event-v3.schema.json`.

1. **Envelope `pid` on v3 lines.** Since v3 every v3 line names the process that wrote
   it; the rule is **per line version, not per file**: a v3 line MUST carry a valid pid,
   while frozen v1/v2 lines never grow one and stay byte-shaped as their own schemas
   describe. A restart lets an old process and a new one append to the same file side by
   side; with `pid` a consumer can attribute the v3 lines' overlapping writes instead of
   guessing. The `session` event carried `pid` since v1 — that field is unchanged.

2. **`turn.end` gains `provider` and `error`.** `provider` joins with `turn.start`'s
   `model` so a mid-task model/provider switch is attributable per turn without replay
   guesswork. `error` is a failed-turn diagnostic: `{class, message, code?, retryable?,
   attempt?}` where `message` is clipped to 200 chars and scrubbed. `code`, `retryable`
   and `attempt` are **reserved slots**: the schema declares them so a v3 patch may fill
   them, but the producer writes only `class` and `message` until they are documented
   here first. `error` is absent when the turn did not fail — absence is not zero (§6).

3. **`settle.abortedReason`.** When `aborted` is true and the producer knows why, the
   reason travels as a short token (`restart` | `timeout` | `user_interrupt` | …).
   Producer-specific tokens are allowed; the boolean `aborted` keeps its v1 meaning and
   is unchanged. **Reserved in practice**: real pi (verified on 1.10.0) reports only
   `aborted: boolean` on `agent_settled`, so current producers write no reason — the
   slot exists so the reason can be wired in without another wire bump.

4. **New event `t:"evidence_failed"`** (always `v = 3`). Written by `action=complete`
   when the atomic todo+evidence append FAILS: the todo row was not written and the item
   stays open, and this row is the only trace that a completion was even attempted.
   Before v3 such a failure vanished — the model said "retry" with no evidence at all.

 5. **New event `t:"checkpoint"`** (always `v = 3`). Every tracked todo item carries a mandatory
    checkpoint: a boundary **signal** `{kind, value}` plus at least one **count bound**
    (`fallback` turns and/or `afterMs` ms). The model declares it — the tool does not default it
    away: an item that omits either type makes `action=write` **refuse the whole write** (nothing
    is applied). The producer watches the in_progress item across pi's own tool events and fires a
    reminder **once** — when the boundary signal is reached (`trigger: "signal"`), the turn bound
    elapses with no real change (`"turns"`), or the wall-clock bound elapses (`"time"`). **A
    checkpoint is one-shot: after firing it disarms and stays silent until the model responds.** A
    real response to that same item — a status move, a completion, or a re-declared checkpoint —
    re-arms it with fresh counters (an `rearm` row); silence does not accumulate reminders. It is
    a "check whether this work is done" prompt, not a repeated nag. Changing the checkpoint's
    signature lands as a `modify` row. Every lifecycle step — create, modify, rearm, deactivate,
    fire — is a `checkpoint` row, which is what the digest's checkpoint metrics count (its
    `re-armed` figure is the `rearm` count: how often fired watches were revived).


| Field | Req | Meaning |
|---|---|---|
| `v` | yes | const `3` |
| `ts` | yes | epoch ms |
| `sid` | yes | session id |
| `task` | yes | user-instruction index |
| `pid` | yes | writing process (envelope, v3) |
| `item` | opt | work item whose completion failed |
| `t` | yes | const `evidence_failed` |
| `reason` | yes | scrubbed failure reason, ≤300 chars |

**Consumer rules for v3 (in addition to §11):** read `v ∈ {1,2,3}`; use `pid` to
attribute overlaps (rule 14); treat `error`/`abortedReason` as diagnostics, never as
aggregates; count `evidence_failed` lines as failed completions, distinct from "no
evidence" (absence) — the digest keeps the two apart.
