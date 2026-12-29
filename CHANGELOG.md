# Changelog

## [0.4.3] - 2026-12-29

Two digest additions, both answering questions that previously required parsing the JSONL by hand.
Wire v3 unchanged; every number comes from rows the journal already wrote.

Added:

- **`## context size`** — prompt tokens actually sent per turn (`input + cacheRead + cacheWrite`
  from the usage rows), shown as first → last with the turn count, the peak and where it happened
  (task · turn · time), plus the times compaction ran. This is a measurement, not an estimate: it
  answers "why did it start forgetting" and "how big did the prompt get" without a script.
  **Deliberately absent: any share-of-window figure.** The limit belongs to the model, changes with
  it, and is not in the log — printing "78% used" would put an invented number where a real one ends.
  The section states this itself, and a test asserts the section contains no percentage-of-window.
  Sessions with no usage rows get no section.
- **an honest denominator on the attribution line** — `· after the first list: A/C (P%)`, shown only
  when some calls happened before any todo list existed. Measured on this machine's 126 logs: the
  overall rate is 48.1%, but 66.4% of calls made after a list existed carry an item, and 57 of the
  126 sessions never declared one at all. One session read `17%` overall against `81%` after its
  first list. Without the split, a mixed number reads as "the tool fails to attribute" and invites
  fixing the wrong thing. **The existing percentage is untouched**, so digests already quoted in
  reports stay comparable.

Notes on how the denominator was chosen, since two plausible definitions were wrong:

- grouping by *whether that task declared a list* fails: lists are session-scoped and continue
  across tasks (140 such calls were all `in_progress` when issued — normal continuation, not bleed);
- grouping by *whether an item was in progress at the call* is circular: that is exactly what the
  `item` field records, so it adds no information.

The informative cut is *whether a list existed yet*. Cross-checking it found **no cross-task
bleed**: calls made before any list carry an item 0 times out of 1268.

## [0.4.2] - 2026-12-29

Digest-layer additions and doc fixes on top of 0.4.1. Wire v3 unchanged: every new digest line is
derived from rows the journal already carried. Patch line — no new tool capability, no new wire
field, only claims the log can already support.

Added:

- **`- session file:` in the digest header** — the pi session path was recorded on the `session`
  row but never surfaced, so a reader wanting the truth layer had to guess where it lives. The
  reader collapses the home prefix to `~` (the house style for these paths); the raw value stays in
  the JSONL. Prefix only: an account name can still appear elsewhere, since `cwd` is printed as
  recorded and pi encodes the workspace path into the session directory name.
- **Timestamped model switches** (`switches: [{ts, model, provider}]` in the aggregate).
  `modelsSeen` answered "which models appeared", never "when", so a restart, an aborted turn and a
  `/model` change that were one event could not be joined. The first model is a baseline, not a
  switch.
- **Checkpoint signal feedback loop** — since 0.4 every tracked item must declare a boundary
  signal, yet nothing said whether the declaration worked: a signal naming a tool that never runs
  looked identical to one that simply was not reached. The anomalies line now adds
  `signals N declared (kind counts), M reached · K deactivated without firing`, and only when there
  is something to say.
- **`- providers:` in the header** when more than one endpoint answered — a model chain is not a
  cost chain: two models can share one endpoint, and one session can run half on a self-hosted box
  and half on a billed API. Providers are taken from `session` and `turn.end` rows (`turn.start`
  carries no provider).
- **Restart ↔ switch linkage** — a sequential restart line now names a model change that falls
  inside the restart window (or within a minute after resuming), and the switch line prints its
  clock time.

Fixed:

- **a tab had eaten the first letter of a term in the analysis skill** —
  `skills/workfeed-analysis/SKILL.md` line 25 held a tab at character 132, so the instruction told
  an agent to check a digest line named `ask coverage` instead of `task coverage`. One character.
  Markdown renders a tab as spacing, which is why it survived many versions. A new
  `docs-consistency` check now fails on any literal tab in markdown (verified both ways: clean tree
  passes; an injected tab reports `docs/README.md:17` and exits 1).
- the same skill paragraph was one 289-character run-on that stated the rebuild rule twice; it is
  now three sentences, and `signal` fires are described as reaching a boundary rather than as
  completion — judge closure from the item's later transition and its evidence.

CI:

- the post-publish verification retried for ~2 minutes and then fell through to `npm install`, so a
  registry propagation delay (0.4.1 took ~28 minutes) surfaced as a bare `ETARGET` and read like a
  broken publication. It now polls up to ~35 minutes, exits early on success, and reports an
  explicit `::error::` telling the reader to re-run the verification rather than re-publish.

## [0.4.1] - 2026-12-29

Digest-layer truth fixes: six places where the derived summary asserted something the log
contradicted, or stayed silent about a gap. Wire v3 is unchanged — no new event type, no new wire
field — and every change is in the read-only projection or in the tool's own wording. This is a
patch line because it adds no capability: it removes claims the data cannot support.

Fixed:

- **cost** — the line claimed `the endpoints seen reported no usage cost` while the log carried a
  per-turn cost object (`{total, totalFromProvider:false}`): the aggregator accepted only a numeric
  `cost`, so the estimate was skipped and the denial was false. Three states now: a host-reported
  number is summed, an estimate object is admitted as present **without surfacing any amount**, and
  only a log with no cost rows says `not recorded`. The writer's `usage` annotation no longer
  asserts `Record<string, number>`.
- **tools vs tasks** — `## tools` counts calls from tasks that never settled, while `## tasks`
  omits those tasks; the two disagreed with no stated reason. The tools section now names the gap
  (`N of these calls sit in M tasks with no settle … unknown, not zero`).
- **aborted turns are failed turns** — pi attaches the same `turn.end.error` diagnostic to an abort
  as to an endpoint failure (schema §14: the field is absent only when the turn did not fail), yet
  only `outcome=error` was counted, so a session whose only failure was a kill printed
  `- none recorded`. The line splits `(a error, b aborted)` and the tasks table `(a err, b abort)`;
  with no aborts the wording is byte-identical to before.
- **failure causes are no longer overwritten** — a single slot held the last cause, so an earlier
  distinct failure vanished (observed on a real session: `terminated: read ECONNRESET` lost behind
  `ECONNREFUSED`). Distinct causes are listed with counts (`causes: 1× …, 2× …`), capped at three
  with `+N more`, and turns that failed without a diagnostic are stated as
  `N without a recorded cause` so the counts close. One distinct cause keeps the old `cause:` wording.
- **session idle no longer asserts "not working"** across a gap that contains activity of a task
  with no settle. The measured duration is deliberately unchanged (digests already read stay
  comparable); the line adds how much of that window was occupied (`≈Xs`) and concludes
  *not proven idle*.
- **failed writes are no longer counted as changes** — a path exists only on a tool's START row
  while the outcome exists only on its END row, so the fold was outcome-blind by construction. A
  write reported failed is demoted to `!path`; a call with no END row stays listed, because its
  outcome is unproven rather than failed.
- docs — the four cost statements (`README.md`, `docs/schema.md` §8, `docs/verification.md`, the
  analysis skill) match the new policy, and the skill's `error turns` row documents the split and
  the cause list.

## [0.4.0] - 2026-12-25

Wire v3, extended **additively** (`SCHEMA_VERSION` stays 3, no new event type): a checkpoint
`rearm` op, `afterMs` / `elapsedMs` fields, and `trigger` gains `turns` / `time` (the legacy
`fallback` spelling is still read). This is a new-capability line, so it is a minor bump.

Changed — checkpoints are redefined (boundary + count, blocking, one-shot):

- **Every tracked todo item must now carry a checkpoint of two types** — a boundary `signal`
  (tool name / command substring / output regex) plus at least one count bound (`fallback`
  turns and/or `afterMs` wall-clock). A `write` where any tracked (pending / in_progress) item
  omits either type is **refused in full** — nothing is applied (a born-completed item is
  exempt). The tool no longer defaults a checkpoint away: the model owns the finish condition.
- **A checkpoint is one-shot.** When its signal is reached, its turn bound elapses, or its time
  bound elapses with no real change, it fires once (`trigger: signal | turns | time`) then
  disarms and stays silent until the model responds. A real change to that same item re-arms it
  and writes a `rearm` row (the digest's `re-armed` figure). Re-arming is per item — touching
  one item no longer revives another item's paused watch (Narrow A).
- `PI_WORKFEED_CHECKPOINT_ROUNDS` is now only the reconstruction fallback for pre-redesign
  entries, never a silent default stamped onto a new write.

Added:

- **Completion evidence leads surface read-only in `action=list`** — a completed item shows
  `[evidence: <commit7> exit <n> <textChars>c]` or `[no evidence]`. The leads are locked at
  completion (a re-complete is a no-op): evidence stays append-only and has no editing entry
  point, because a revisionable lead is a forgeable one.
- **`## item transitions` and `## files by item`** in the digest — both read-only folds of rows
  already in the JSONL. Transitions list each work item's observed status moves (an item enters
  at `pending`; clearing an unfinished item folds once as `→ dropped`, clearing a completed one
  stays silent). Files list each item's footprint from recorded tool args, cwd-relative, with
  repeated calls folded to `×N`, and a session recorded with `PI_WORKFEED_ARGS=off|shape` or
  `PI_WORKFEED_CONTENT=0` shows the calls as **not collected** rather than as zero. Neither adds
  a wire field, a reconstructed path, or a way to edit what was captured.
- **Cross-session querying** in the bundled analysis skill — an `## Across sessions` section for
  globbing date folders to compare retry storms, attribution trend, and time concentration across
  many digests, keeping digest-first / confirm-in-JSONL discipline.
- **Matrix invariants** for the recording layer (envelope completeness, per-line `pid` on v3, one
  evidence row per completion, torn-tail reported) and a row binding the "evidence is locked at
  completion" promise so any future revision path turns red.

## [0.3.3] - 2026-12-24

Changed (evidence lead-strength split; wire v3 unchanged, digest layer only):

- **A bare test exit code is no longer counted as a strong lead.** The
  `## completion evidence` section previously reported a single number — "externally
  checkable: N/M carry a commit hash **or** test exit code" — which let `exit 0` stand as
  evidence of completion even though it only shows a command ran, not that it checked the
  requirement. The digest now splits leads into **commit-backed** (checkable against the
  repo), **exit-code-only** (a weak lead), and **text-only**, and the bundled analysis skill
  tells the reader to prefer commit-backed leads for completion claims.

Added:

- **An invariants matrix test** (`test/invariants-matrix.test.mjs`). Each documented
  guarantee the `workfeed_todo` tool makes is paired with an assertion that the API
  actually enforces it (update cannot finish an item; completed is terminal and not
  reopenable; completion is idempotent; ids never reused across a clear; empty list
  rejected; arg errors name the field; auto-advance and its `auto_next:false` opt-out;
  pending→complete flagged; checkpoint create/deactivate rows reach the journal). It does
  not add enforcement — it turns "prose says X is forbidden" into a red test if X ever
  becomes reachable again, the drift the 12-19 reports kept hitting.

## [0.3.2] - 2026-12-24

Fixed (digest truth and tool-error clarity — cluster-three defects from the 12-19 session reports; wire v3 unchanged, all changes are in the derived digest layer or the tool's own runtime messages):

- **The digest claimed a failed turn's cause was not recorded.** The data-quality
  `error turns` line printed "cause not recorded by the wire (see the JSONL turn rows)",
  but the v3 `turn.end` rows carry an `error {class, message}` object. The digest now
  surfaces the last failed turn's cause (`cause: <class>: <message>`) and only falls back
  to pointing at the turn rows when no cause was captured.
- **Multiple writers conflated a sequential restart with concurrency.** The anomaly read
  "multiple writers: pids A, B appended to this file (restart or re-run overlap)" and made
  the reader guess. The replay now records each writer's first/last timestamp, and the
  digest says either "writer restarts: pid A→B at <time> (gap <dur>)" when the windows are
  sequential, or "concurrent writers: pids A, B wrote overlapping windows (do not sum
  durations)" when they overlap.
- **"last failures" showed a misleading first line.** For a chained command or a test
  runner the reason is at the tail, yet the digest printed `out`'s first line, so a run
  could read `exit 1 · All checks passed!`. It now shows the last non-empty output line.
- **The todo tool's runtime arg errors now echo what was received.** `action=update` with
  an empty `updates`, and `action=complete` with no `id`/`ids`, report the offending field
  and a preview of the received value. (Host-level JSON/schema rejection still happens
  before the tool runs and is out of the extension's reach — reported separately.)
- **The digest now estimates session idle.** A new data-quality line, "session idle: …
  across N gap(s) between settled tasks (max …)", sums the wall time between one settled
  task and the next instruction — waiting for the user, not working. Estimated from the
  ordered settled intervals only; an unfinished tail is not counted.

Test suites: `test/anomalies.test.mjs` extended to pin the cause line, the sequential-restart
gap, the concurrent-writer split, the tail-line failure, and the session-idle estimate; the
`resume-and-gaps` golden regenerated (it now carries the idle line).

## [0.3.1] - 2026-12-24

Fixed (todo state machine — the defects the 12-19 session reports converged on; wire v3 unchanged):

- **`action=update` silently finished items, bypassing the evidence lock.** The tool
  description has always said completion goes through `action=complete` and "never via
  update", but the code accepted `update → completed` with no warning, so the audit chain
  broke (reports P0-1). It is now refused: the item is left untouched,
  `details.refusedCompletedIds` names it, and the result points at `action=complete`.
  Re-sending `completed` on an already-completed item stays a no-op, and a whole-list `write`
  that closes an item still retires its checkpoint as before.
- **Completing the last active item dropped attribution to zero.** Once nothing was
  `in_progress`, every later tool call was recorded with no item and its time fell to `—`
  (the reports' 4–28% attribution / 5-of-6-items-0s cliff). `action=complete` now
  auto-advances the lowest-id pending item to `in_progress`, so timing and attribution keep
  running; `auto_next:false` opts out. The advance is reported in the result and in
  `details.advancedTo`.
- **A `pending → complete` was a silent 0s.** Completing an item that never entered
  `in_progress` now flags `details.unattributedIds` and prints why its elapsed is not
  attributed, instead of hiding the gap.

Added (backward-compatible; existing calls are unaffected):

- **`action=complete` accepts an `ids` array** to finish several items in one call (shared
  optional evidence), so a model that lands multiple steps in one turn no longer round-trips
  per item or reaches for the now-refused `update` side door.

Test suites: `test/todo-cluster1.test.mjs` (auto-advance, pending→complete warning, batch
complete, `auto_next:false`, update refusal); `test/todo-update.test.mjs` and
`test/checkpoint.test.mjs` updated to the new contract. `docs/verification.md` step 5 and the
README todo description and roadmap updated to match.

## [0.3.0] - 2026-12-18

Added:

- **Wire v3** (deliberate bump; v1/v2 stay frozen and readable — `docs/schema.md` §14):
  every line carries the envelope `pid` (overlapping restart writes stay attributable);
  `turn.end` gains `provider` and an `error` diagnostic `{class, message≤200}` (scrubbed;
  `code`/`retryable`/`attempt` are documented reserved slots the producer does not write
  yet); `settle` gains `abortedReason`; new events `t:"evidence_failed"` (a completion
  that failed to persist — the todo row was not written, the item stays open) and
  `t:"checkpoint"` (lifecycle: create/modify/deactivate/fire). Machine contract:
  `schemas/workfeed-event-v3.schema.json`, frozen snapshot
  `test/fixtures/schema-freeze-v3.json`.
- **Mandatory checkpoints.** Every todo item carries one (omitted ⇒ default
  fallback-only, `PI_WORKFEED_CHECKPOINT_ROUNDS`, default 3). A checkpoint fires a
  context-only reminder when the item's todo state goes N turns without an update, or a
  declared signal (tool name / command substring / output regex) was seen without an
  update; after firing it re-arms. `PI_WORKFEED_CHECKPOINT_OFF=1` keeps the lifecycle
  rows but never injects. Invalid declarations degrade honestly (bad regex or
  `PI_WORKFEED_CONTENT=0` ⇒ fallback-only, reported in the tool result).
- **`## anomalies` digest section** (wire v3 sources): error turns with wall time, task
  overlap, model switches, multiple writer pids, unfinished tool calls, retry storms
  (≥3 consecutive same-name failures), checkpoint fire→respond accounting, failed
  completions. A clean session prints exactly `- none recorded`.
- **`workfeed-experience` skill** + `experience.template.md`: cross-session experience
  accumulation — the repo ships only the template and the criteria; the real file lives
  on the user side, is written only in user-driven reviews, is read selectively by
  boundary tags, and carries a verification status (`待验证 / 已验证(改善) / 无实效 /
  有害`). Skill creation/update is a review suggestion, never an action.
- **`workfeed-analysis` skill** updated: how to read `## anomalies`, the checkpoint
  metrics (what each number can and cannot say), and the v3 fields.

Test suites: `test/checkpoint.test.mjs` (mechanism), `test/anomalies.test.mjs`
(section). Golden digest regenerated. Verified on real pi 1.10.0 (RC smoke: error-turn
diagnostics, checkpoint reminders reaching the model, OFF mode, restart-path reset, mixed
v1/v2/v3 log readability) and by a clean install from the tarball (both extensions and
both skills visible end to end — see docs/verification.md).

## [0.2.3] - 2026-12-17

Fixed:

- **Bash exit codes were never recorded.** pi's bash tool returns `exit_code` and
  `truncated` in `result.structuredContent` (its outputSchema fields); the journal read
  `result.details`, which only carries truncation info — so every bash row in the 12-17
  batch logged `exitCode: null`, and the retry-storm pattern in the bundled skill (same
  tool + same exit code) could never match. Both fields now read structuredContent first,
  `details` as fallback. Regression suite `test/tool-end-structured.test.mjs` pins the
  real result shapes (success, failure, truncated, non-shell tool).
- `docs/schema.md` now states what the envelope `task` on a `session` line means: the
  writing process's counter at emission, i.e. the previous process's last task after a
  restart — one behind the `prompt` line that follows. Consumers must join on `sid` and
  ordering, not `task`.
- The bundled analysis skill ends with a feedback rule: report bugs or suggestions about
  pi-workfeed to the user (offer to file an issue) when reading the logs surfaces them;
  say nothing about the component when everything worked.

## [0.2.2] - 2026-12-17

**Digest reading fixes — the signals that decided a real analysis batch are now on the page.**
Six consumer reports on one day of M2 sessions found the same pattern: the JSONL held the
answer, the digest hid it, and every analysis agent rewrote the same aggregation scripts.
Nothing here changes the wire; every number was already in the log.

Changed:

- **Per-task model and turn time.** `turn.start` rows name the model, `turn.end` rows carry
  duration; the task table now shows both plus an `err` count beside turns, so "slow model
  or slow tools" is answerable without leaving the digest. The header lists `models: a → b`
  when the session switched, instead of naming only the last model and attributing the slow
  early task to the fast one.
- **Cache hits are no longer folded into `in`.** `145k input + 4.1M cacheRead` and `2M of
  re-prefill` used to render identically; `in` is now fresh input and cache volume appears
  as `(+4.1M cached)`.
- **Restart overlap is stated where the sum is shown.** The tasks heading says
  `task time sum …; first prompt → last settle …`, and an `- overlap: task 2 ↔ task 3 5m30s`
  line follows the table when settled intervals cross — the batch saw the overlap in 7 of 7
  sessions and summing taskMs double-counted it every time.
- **Staleness is self-declared.** The header now reads `covers events through <ts> (N lines;
  if the JSONL has more, this digest is stale — rebuild it)`. The bundled skill's "may be
  stale by one task" hedge now has a checkable criterion.
- **Error turns are counted.** `outcome:error` turns (3–8 per session in the batch, ~305s
  each, cause not recorded by the wire) get a data-quality line instead of vanishing behind
  a task status of `ok`.
- **Todo elapsed is scoped.** Zero-elapsed rows render as `—` (unmeasured, typically a batch
  status flip — never "no work"), and the table carries the caveat that in_progress wall
  clock includes model, tool and human wait.
- Small: `last failures` carry the first line of the output and a `Z` on times; `cost` is
  stated as not-recorded when endpoints reported none; `completion evidence: 0 packages` is
  written explicitly instead of silently omitting the section.

## [0.2.1] - 2026-12-17

**Fix: `action=complete` actually works now.** Every `workfeed_todo` complete call in a
real pi run failed with `no log bound` (18/18 in the 12-17 batch, zero `evidence` rows).
The shared sink held its binding in module-level variables, but pi's extension loader
instantiates `sink.ts` once per extension (each extension gets its own jiti instance with
`moduleCache: false`), so journal bound one instance and todo read the other. The suite
never caught it because a plain `import()` shares one module graph — a deployment shape
pi never produces.

- The sink's mutable state (bound context, event counter, todo de-dup signature, notify
  hook) now hangs off `globalThis[Symbol.for("pi-workfeed.sink")]`: one process-wide
  singleton, whatever the module-graph topology.
- New regression suite `test/sink-isolated-graphs.test.mjs` reproduces the loader shape
  two ways — the same file imported twice via distinct query strings, and two jiti
  instances with the cache disabled — and asserts the binding and counters are shared.
- Tools that report failure through `details.error` (workfeed's own convention: an error
  *text* instead of a throw, which pi records with `isError=false`) are now logged as
  failed, so digest's failed statistics and `last failures` see them.

## [0.2.0] - 2026-12-17

Breaking (wire v2, v1 stays frozen and coexists):

- **Completion evidence.** `workfeed_todo` gains `action=complete` with an optional evidence
  package (free text plus example `commit` / `exitCode` fields). Evidence is written in the
  SAME single append as the completed todo row, so a task can never be recorded complete
  with its evidence lost. A write failure is surfaced and the item stays open for retry.
- **Completed is terminal.** A finished item can no longer be reopened via `update` or
  re-sending the list. Finish work through `action=complete`, not a status edit.
- **New wire event `t:"evidence"` (`v=2`)**, described by the new
  `schemas/workfeed-event-v2.schema.json`. All 11 original event types remain `v=1`;
  the v1 schema and its frozen snapshot are untouched. Logs mix v1 and v2 lines.
- **Readers accept `v∈{1,2}`** across parse → replay → aggregate → digest.

Added:

- Digest section `## completion evidence`: coverage and externally-checkable leads
  (`commit` / `exitCode`) only — no confidence score, no "verified" verdict. An item with
  no evidence is reported as *not collected*, never as failed or non-compliant.
- Shared sink (`extensions/journal/sink.ts`) owns the atomic append path used by both
  extensions; metadata-only mode (`PI_WORKFEED_CONTENT=0`) keeps `textChars` and the
  checkable fields but omits the evidence body.
- **Reorganized the bundled skill** (`skills/workfeed-analysis/SKILL.md`) into two layers:
  an `## Analysis criteria` framework of four judgements (Completion, Observation, Inference
  with a Deep-review branch for unfinished work, Hypothesis) over the existing data handbook.
  It separates the two classes of user input (initial prompt vs post-completion prompts),
  grades evidence against specific requirements, and adds temporary external baselines for
  magnitude-only comparison. The skill description now also triggers on "was this really
  completed / is there checkable evidence" questions; README's "Ask the agent" examples and
  roadmap entry follow suit.
- Tests: `test/evidence-flow.test.mjs`, `test/evidence-write.test.mjs`,
  `test/todo-complete.test.mjs`, `test/digest-evidence.test.mjs`.

Changed:

- **Facade wording.** README's intro (English and 中文) and the `package.json` description now lead
  with "an evidence layer for the pi coding agent": attributed, model-readable evidence of what the
  agent did. This reverses the deliberate observability-first wording of 0.1.4, because this release's
  completion evidence and task/item attribution make "evidence" the accurate category. Mentions of
  telemetry and observability kept for contrast (the OpenTelemetry comparison, pi 1.7.0's
  telemetry removal) are left as-is.

## [0.1.4] - 2026-12-13

**A lighter install.** A fresh `pi install` is now tens of kilobytes instead of 1.5 MB. The
package was carrying a gallery screenshot that nothing inside it ever opened; that image is
gone from the install and stays in the repository, where its web address still shows it.

- `assets/` dropped from the published files. `preview.png` remains in the repo, shown through
  its GitHub raw URL by the `pi.image` manifest field — no code, doc, schema or skill inside
  the package referenced it.
- The package description now leads with what it is — observability over an append-only JSONL
  journal — so it is findable by those terms in the npm index (which searches the description
  and author, not the keyword list).
- Nothing functional changed: wire stays `1`, every shipped file is the same code and text.

## [0.1.3] - 2026-12-13

**Scheduled compatibility probe.** Wire stays `1`; no shipped file changed, and no event
field or type changed. This release only adds the recurring real run the docs promised.

- A headless probe (`scripts/compat-probe.mjs`) installs the current published pi, installs
  this package into a throwaway home, starts one session, and asserts the journal's `session`
  line is written — extension loading plus the event path, the same surface the manual
  1.6.1 / 1.7.0 re-checks covered.
- It runs weekly and on demand (`.github/workflows/compat.yml`), on Linux and Windows, so the
  verification matrix cannot lag a host release without someone being emailed. A previous gap
  left this file's host line stuck an older pi for several releases before a real run caught up.
- The probe states its own limit: it covers load, events and journal writing only. Tool
  attribution, `/compact`, fork and restart stay the manual re-checks in
  [`docs/verification.md`](docs/verification.md); a green probe never closes them.
- Documentation-only otherwise: `docs/versioning.md` now names the probe as the "real run" it
  previously left to memory.

## [0.1.2] - 2026-12-05

**Task-tracking fixes.** Wire stays `1`; no event field or type changed.

- `workfeed_todo` gains `action=update`: `{id, status}` changes one item's status by
  id, preserving its text and accumulated time. `write` and `update` now share one
  `applyStatus()` helper, so opening and closing a timing stretch cannot drift into
  two meanings. Unknown ids are reported in `details.unresolvedIds` only; they never
  enter the JSONL wire.
- A partial `write` is no longer silent. When the incoming list omits old items,
  the result warns and reports `details.dropped` with each item's id, text and
  elapsed time. The write is still applied — this release does not change the
  existing full-replace semantics or add an `allowDrop` gate. Removing silence is
  enough to fix the reported defect without breaking callers.
- The digest's `data quality` block now says "item attribution is unavailable"
  when a session has several tool calls but recorded no task list. The digest is a
  derived view: nothing was added to the event schema or the frozen snapshot.
- A post-compaction re-injection was implemented and then **removed after a live
  test disproved it**. Handlers for `session_compact` and `before_agent_start` did
  fire, and returning `systemPrompt` / mutating `systemPromptOptions.sections` and
  `promptGuidelines` were all accepted by pi 1.7.0, but the injected text never
  reached the model on the turn after compaction. Shipping a hook that appears to
  work in unit tests but not on a real host would be worse than leaving the
  limitation unchanged.

## [0.1.1] - 2026-12-04

**Docs only.** The README was rewritten; the package, schema and shipped files are
unchanged, and the wire version stays `1`.

- Sixteen headings merged into eleven. Three sections that each described the output
  were consolidated, and the "Honest notes" list was split into Privacy, What you get,
  How it works and Limitations, where each item belongs.
- Rhetoric trimmed: em dashes down from 57 to 0 in new prose, antithetical constructions
  cut, mechanical boldface removed. All numbers, samples and tables are kept as they were.
- A four-line Chinese introduction now sits under the badges, linking to the existing
  中文速用 section.
- One factual fix the old text already carried: `PI_WORKFEED_CONTENT=0` is described as
  disabling content recording and keeping metadata, which matches the privacy channel
  table. The old wording, "keeps timing", understates what the mode keeps.

## [0.1.0] - 2026-11-10

**First public release.**

Numbering note: this package was built in the open, and iteration was tagged as it happened —
`0.1.0` through `0.4.6` are development milestones, none of them published. The published
line starts here, so a reader of the package metadata sees a first release rather than the
tail of an internal counter. That iteration log lives in `HISTORY.md` in the repository and
is deliberately not shipped, because a 30 kB pre-release diary beside a first version tells
a stranger more about how the sausage was made than about the sausage. The development milestones are
tagged `dev/<version>` (`dev/0.3.1` … `dev/0.4.6`) for the same reason: a `v0.4.6` tag sitting
next to an npm `0.1.0` reads as "the latest version is 0.4.6" on GitHub, and a tag list that
contradicts the installable package is worse than no tag list.

What ships in this release:

- **Todo tracking with per-item timing** — `workfeed_todo` (`write` / `list` / `clear`),
  ids that are never reused, and a cleared item that keeps the time it already spent
  (`dropped`, with its elapsed time, instead of disappearing). The tool's own prompt
  guidelines now ask for the list to be written in a turn of its own, before the tools it
  tracks: attribution is captured only while an item is `in_progress`, so a list bundled with
  a `bash` call leaves that call without an item and shows up as a lower attribution rate.
- **One append-only event log per session** (`workfeed-<sid>.jsonl`) whose lines share the
  four join keys the docs promise: `v`, `ts`, `sid`, `task`, plus `item` when work is
  attributed. Task numbering continues when the same session file is reopened.
- **A digest derived from the log, never authoritative** — tasks, tool rollup, slowest
  calls, last failures, per-item todo timing, and a `## data quality` block that states
  coverage (attribution ratio, prompts without a settle, dropped log lines, compaction
  outcomes) so a reader can tell a hedged conclusion from a solid one.
- **Wire format `schemaVersion = 1`, frozen for this release** — no new fields, no new event
  types; a snapshot test fails on any addition. `docs/schema.md` is the normative protocol,
  `schemas/workfeed-event-v1.schema.json` its machine-readable companion.
- **Verified on real hosts, not only against stubs** — Windows (pi 1.5.0) end to end
  including restart, `clear`, compaction and a killed session; Linux (Ubuntu 24.04,
  pi 1.5.1) by a second-environment rerun of the same flow. macOS is declared unverified
  (no hardware) with a request to report problems. Details in
  [`docs/verification.md`](docs/verification.md).
- **No CLI, by decision.** The replay/aggregate/digest layer is a library so the data has
  one consumer surface, the agent's own session. The README lists only what exists — pi
  slash commands and the `rebuildDigest(path)` library call.
- **Durations keep their resolution.** The digest used to floor every duration to whole
  seconds, which printed a column of `0s` for fast tool calls — in a digest whose stated job
  is answering "which call was slow". One decimal below ten seconds, milliseconds below one.
- **Recording announces itself once.** The first log file a session creates triggers a single
  `ui.notify` naming the path and the off switch (`PI_WORKFEED_CONTENT=0`), instead of the
  privacy policy living only in a README nobody re-reads after install. The README also states
  that logs are never rotated, and how to reclaim the space.
- **The bundled skill resolves its own paths.** `SKILL.md` referred to `docs/schema.md` and
  `extensions/journal/replay.ts` as if the reader stood at the package root; an agent holding
  the skill file stands in the skill directory. Both are now relative to it (`../../docs/…`).
