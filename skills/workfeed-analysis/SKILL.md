---
name: workfeed-analysis
description: Read pi-workfeed output and explain where a session's time, tokens and failures went. Use when the user asks why a run was slow, where the time went, which tool calls failed or repeated, how long todo items took, asks for workflow tuning advice based on session logs, or asks whether a task was really completed and whether there is checkable evidence for it.
---

# workfeed-analysis

`pi-workfeed` records a session as two files. Read them in this order and never the other
way round: start with the digest, drill into the JSONL only to test a specific claim.

Two layers: `## Analysis criteria` is the judgement framework (what to decide, at what
threshold); everything after it is the data handbook (how to read the numbers). They share
one log and one set of definitions — do not invent metrics in the criteria layer or repeat
the procedure there.

## Where the files are

```text
${PI_WORKFEED_DIR:-~/.pi/agent/logs}/<YYYY-MM-DD>/
├── workfeed-<sid>.digest.md     start here
└── workfeed-<sid>.jsonl         drill down here, filtered
```

`/workfeed` prints both paths for the current session. The digest is derived data and can be
stale: the header states how many lines it covers (`covers events through … (N lines …)`), so if
the JSONL has more lines than N, or `task coverage` shows K/N with K < N, read the JSONL first.
Rebuild it with `/workfeed-digest` inside a session, or offline with `rebuildDigest(path)` (in
`../../extensions/journal/replay.ts`, relative to this skill's own directory) after a restart or
for a session no process is watching. When a number matters, confirm it in the JSONL.

Paths in this skill are relative to the skill directory, not to the session's working
directory: the package root is two levels up. Read `../../docs/schema.md` before interpreting
fields, and resolve any other package path the same way — do not look for these files under
the user's project.

---

## Analysis criteria

Four judgements in order. 01 picks the path; 02 and 04 are shared; 03 forks. Pass the
`data quality` and `completion evidence` gates below before asserting anything.

`01 Completion → 02 Observation → 03 Inference (main) / 03′ Deep review (branch) → 04 Hypothesis`

### 01 — Completion: is the task done?

- Classify as **completed / partially completed / not completed / cannot determine**.
- Never judge completion on the Agent's self-report alone. Every piece of evidence is **partial**:
  passing tests, a commit, exit code 0, or later feedback each show only one narrow fact (tests
  ran / code changed / a command exited / the user reacted) — none alone establishes that all
  requirements are met, that a change is correct, or that the whole task is done. Evidence must
  be tied to a specific requirement; **completion is a composite judgement, not evidence counting**.
- An evidence package is self-reported at completion then locked: a checkable **lead**, not
  verification. No package = **not collected** (neutral — not failure, not incompleteness).
- Route: `completed` → 03; partial / not completed → 03′; cannot determine → try 03′, else say so.

### 02 — Observation: what did the user ask for?

Two input classes, identical schema (`t:"prompt"`), split **by position, never by field**: the
**initial prompt** (task T, before its `settle`) defines the original requirement; **post-
completion prompts** (task T+1…, after that `settle`) signal whether the work landed —
corrections, "wrong / missed". Judge "what was wanted" and omission from the initial prompt
only; use later prompts for true-completion and 03′. Separate explicit requirements, implicit
constraints, and work the Agent added. Content off (`PI_WORKFEED_CONTENT=0`) → only `chars`
for both → content cannot be judged → say "cannot determine".

### 03 — Inference: was the time long for the work? (main line)

Compare task category and workload against the baselines below; cite source and scope.
**Magnitude only.** These external figures are `first edit → push`; the log's `settle.taskMs`,
`turn.end.durMs`, `tool.end.durMs` and `todo.items[].elapsedMs` are **different measures** —
`elapsedMs` even mixes agent and human time. Do not call any log metric "hands-on time", do not
derive "this should have taken N minutes" from an external median, and if no comparable basis
can be established → "cannot determine". Longer time ≠ inefficiency: check maturity and exclude
review wait (see METR anchor).

### 03′ — Deep review: why was it not completed? (branch)

Attribute only with concrete log lines; no guesswork:

- **Misrepresentation** — self-report contradicts the record (failed tests, no commit/exit, a
  later prompt saying "not done / wrong"). A **lead** such as "writes to the same path after
  done" is not sufficient on its own: it may be a follow-up fix, a new requirement, or normal
  iteration. Confirm whether the later work corrected a defect in the original task; if that
  cannot be confirmed → "cannot determine". Say "self-report contradicts the record", not a
  motive claim. No package ≠ misrepresentation.
- **Ambiguous requirement** — the *initial prompt* was vague or lacked acceptance criteria,
  or a later prompt clarifies something never specified. Not "the model misread".
- **Omission** — an explicit item in the *initial prompt* has **no observable evidence of
  completion**. Keep three states distinct: no todo = work was not structurally tracked; todo
  not `completed` = tracked but status unfinished; requirement unmet = the real omission. Todo
  presence is only secondary — a task can satisfy a requirement with no todo at all.
- Boundary: original request met + later prompt only adds a new requirement = **new task**, not
  a prior-task failure. Outside these three, or insufficient evidence → "cannot determine".

### 04 — Hypothesis: what could be improved?

**A finding is not a confirmed hypothesis.** "bash is 70% of tool time" shows where time went,
not that bash calls should be cut — first check whether they are necessary, repeated, or
mergeable. Form hypotheses from observation; run a lightweight sanity check; drop baseless or
illogical ones. Advice by finding: misrepresentation → verification gate / require commit-exit;
ambiguous → clarify acceptance criteria before starting; omission → make todo cover explicit
items, cross-check before completing; slow main line → dominant tool / retry storm / stall.
Return the final decision to the user.

### Temporary external baselines (for 03)

JetBrains IDE-DAT 2026-03: **first edit → push**, excluding review / planning / CI. Edit
events are a size proxy, not LOC. Magnitude only.

| Bucket (edits) | Typical task | Median hands-on |
|---|---|---|
| S · 1–5 | small fix, single file | 10.1–11.0 min |
| M · 6–15 | feature / bug fix | 31.6–38.8 min |
| L · 16–40 | cross-file feature | 1.69–2.27 h |

Global median 34.7 min — long tail. **Counterexample (show with the table):** METR 2025 RCT —
experienced maintainers using AI in mature repos were **19% slower**. These medians are a
magnitude reference only: they do not support a reliable "significantly long" threshold, and
the figures are not comparable to any single log metric (see 03).

---

## Read `## data quality` first — it decides how strong your claims may be

The digest opens with a `## data quality` section: it states what the recording *failed to
capture*, and every conclusion downstream inherits those limits. Read it before the tables,
carry its numbers into your wording, and if a section you need is missing, say what you cannot
separate rather than implying a clean number.

| Line | How it constrains what you may say |
|---|---|
| `item attribution: N/M calls carry an item (P%)` | Share of tool time attributable to work items. Above ~80%, per-item claims are safe. Below ~50%, say "the log attributes only P% of calls to items, so per-item shares are indicative, not exact" — do not rank items as if complete. |
| `task coverage: K/N prompts have a settle` | Prompts without a settle were killed, crashed, or still running: their duration and tokens are **unknown, not zero**. When `K < N`, do not sum tasks to a session total; say the total covers only settled ones. |
| `tool calls: N finished, U started without an end line` | `U` calls were cut off; their time is missing from every tool total. When a tool looks cheap but has cut-off calls, say the evidence is partial. |
| `token totals: K/N tasks report a non-zero total` | Some endpoints report no totals. When `K < N`, report input/output separately; do not present a summed total as complete. |
| `log integrity: N lines, D dropped, X of unknown type` | The digest was built on a damaged log — see the rule below. |

If `log integrity` reports `D > 0` dropped lines (or `corrupt lines` / `rejected line N`),
state the count and line numbers **before** the analysis, mark affected figures as a lower
bound, and call ordering-based conclusions (first failure, retry sequence) near them
approximate. `X of unknown type` is forward-compatibility, not damage — ignore it unless a
conclusion depends on it. Quote every percentage with its own denominator (`2/3`, `67%`);
never recompute one from a different population.

## Completion evidence — read alongside `data quality`

`data quality` = how much the recorder captured; this = how much supports calling work
complete. The digest gives a package count and splits the leads by strength — commit-backed
(checkable against the repo) vs exit-code-only (shows a command ran, not that it checked the
requirement) vs text-only — plus a per-item table. No score, never "verified":

- Packages are self-reported at completion then locked: a lead to check, not a result.
- A bare exit code is a weak lead. `exit 0` says a command ran and exited cleanly; it does not
  say the command asserted the right thing. Prefer commit-backed leads for completion claims.
- No package = not collected (neutral). Never use it alone for a misrepresentation finding.
- Content off → only `textChars`; commit / exit stay — checkability is the point.
- For 01, report "how many completed items left a commit-backed vs an exit-only trace", not a
  confidence score.
- Wire v3 splits one case out of the neutral pool: `## anomalies` reports **completions
  that failed to persist** (`evidence_failed`) — those are attempted-but-lost, a real
  failure of the recording, distinct from "never submitted". Name the difference when
  both appear.

## `## anomalies` — the one-glance section (wire v3)

Read it after `data quality`: it answers "did anything go wrong" in one screen. Every
line is a count from the truth layer — quote it with its source event type:

| Line | Read it as |
|---|---|
| `error turns: E/T (P% of turns) · X wall time [· a error, b aborted]` | Failed model turns with their wall time. An aborted turn counts here too (pi attaches the same `turn.end.error` diagnostic to it), so the split suffix names kills/user aborts versus endpoint errors. The data-quality twin lists every distinct cause with its count (`causes: 1× …, 2× …`) and flags `N without a recorded cause` when a failed row carried no diagnostic — an earlier failure is never overwritten, so the headline cause is not necessarily the only one. |
| `task overlap: task a ↔ task b X` | Two processes wrote one file; `sum(taskMs)` double-counts the overlap. v3 envelope `pid` attributes each line to its writer. |
| `model switches: m1 → m2` | v3 `turn.end.provider` + `turn.start.model` make the switch per-turn attributable. |
| `concurrent writers: pids …` / `writer restarts: pid A→B (gap …)` | v3 `pid` windows: overlapping windows mean two processes wrote one file (`sum(taskMs)` double-counts); a gap between windows is a sequential restart. |
| `unfinished tool calls: N` | Starts without ends; their time is missing from every total. |
| `retry storms: bash ×4` | ≥3 consecutive same-name failures — the fix is usually the command, not the model. |
| `checkpoints: C created, K re-armed, D deactivated; fired F (signal S, turns B, time M), responded R, ignored I` | Checkpoint trigger accounting, from `t:"checkpoint"` rows. A checkpoint is **one-shot**: it fires once per armed period, then pauses until the model re-arms it with a real change to that item. `fired` counts **fire events written to the journal — not reminder deliveries** (`PI_WORKFEED_CHECKPOINT_OFF=1` writes fire rows without injecting anything). The fire split is by trigger: `signal` (the boundary step was reached), `turns` (the turn bound elapsed), `time` (the wall-clock bound elapsed; older logs spell the turn bound `fallback`). `responded` = a todo row landed after the fire; it does not prove the reminded item moved. High `ignored` ⇒ checkpoints fired and were never consumed. High `re-armed` ⇒ fired watches were revived often. A `signal` fire means the declared boundary was **reached**, not that the item is **done**: judge closure from that item's later todo transition and its completion evidence, never from the fire count alone. |
| `completions failed to persist: N` | Recording failures (`evidence_failed`), not unsubmitted evidence — never fold them into the neutral count. |

A clean session prints exactly `- none recorded` — the section is never silently absent.

### Checkpoint metrics — what each number can and cannot say

- `fired` counts **fire events in the journal, not reminder injections**: with
  `PI_WORKFEED_CHECKPOINT_OFF=1` the lifecycle rows are still written but nothing is
  injected. Never read `fired` as "the model was told F times".
- A checkpoint is **one-shot per armed period**: it fires once, then pauses until the model
  re-arms it with a real change to that same item (a status move, a completion, or a
  re-declared checkpoint). So an item's `fired` count is how many times it tripped and was
  re-armed, not a repeating nag.
- `responded` means a todo row landed after the fire — the model consumed the checkpoint event
  (re-armed or moved on); it does not prove the reminded item itself moved. For item-level
  claims, read the JSONL: pair each fire's `itemId` with the todo rows after it.
- A low fire count with clean per-item shares is the healthy state. A high `ignored` share
  (fired, never consumed) is the signal worth reporting — checkpoints tripped and the model
  neither completed nor re-armed them.
- The fire split names the source: a high `signal` share means the model's declared boundary
  steps are firing the checks (design is tracking the real edge); a high `turns`/`time` share
  means the objective bounds are doing the work — the boundary signal may be mismatched to the
  task. `re-armed` counts revived watches (`rearm` rows); a high figure against few completions
  means the model keeps re-setting the watch instead of finishing — the boundary or the task
  estimate is off, so advice goes to the checkpoint design, not to the model.

## Procedure

1. **Read `## data quality`, then the digest.** It decides the strength of every claim. The
   digest already holds the task table, tool rollup, slowest calls, last failures and per-item
   todo timing with shares; most questions are answered here. Items marked `dropped` were
   removed by `clear`, but their timing is still evidence of work — include it.
2. **Run 01–04 above**, noting which path 01 selected. Form a hypothesis with a number attached:
   "bash accounts for 70% of tool time", "item #3 took 40% of the run", "the last three failures
   share exit code 2".
3. **Drill down only to test it.** Filter the JSONL, never page through it:

   ```bash
   grep '"t":"tool"'  workfeed-*.jsonl | grep '"phase":"end"' | grep '"isError":true'
   grep '"t":"tool"'  workfeed-*.jsonl | grep '"name":"bash"' | grep '"durMs"'
   grep '"t":"todo"'  workfeed-*.jsonl | tail -3
   grep '"t":"prompt"' workfeed-*.jsonl        # split the two input classes by task/settle
    grep '"t":"evidence"' workfeed-*.jsonl
     grep '"t":"checkpoint"' workfeed-*.jsonl   # lifecycle rows: create/modify/rearm/deactivate/fire
    grep '"t":"evidence_failed"' workfeed-*.jsonl
    grep '"pid":' workfeed-*.jsonl | grep -o '"pid":[0-9]*' | sort -u   # writer attribution (wire v3)
   ```

   To attribute work, filter by `task` (user instruction) or `item` (work item id — opaque,
   usually a todo id, but any provider may supply it). To split 02's inputs, find the target
   task's `settle`: prompts before it are initial, prompts after it are post-completion.
4. **Report evidence, then advice.** Every claim names its source (`digest`, or the event type
   and count filtered). Do not average, extrapolate or round-trip numbers the log lacks; name
   any quality cap in the same sentence as the claim.

## Measurement definitions (do not improvise)

| Number | Source | Means |
|---|---|---|
| task time | `settle.taskMs` | prompt → `agent_settled` wall clock |
| turn time | `turn.end.durMs` | one model request + its tool execution |
| tool time | `tool.end.durMs` | monotonic `execute()` duration — **the only trustworthy "this was slow" number** |
| tool wall time | `tool.end.wallMs` | call → end, includes scheduling; upper bound only |
| item time | `todo.items[].elapsedMs` | accumulated `in_progress` time; mixes agent and human time |
| tokens | `turn.end.usage` | provider-reported usage |
| cost | `turn.end.usage.cost` | **estimates are not surfaced**: a numeric cost the host reports is summed, a per-turn cost object (`totalFromProvider: false`) is only admitted as present. Price tokens yourself or say "cost unknown" |

If the session has no `settle` yet (still running), say so instead of reporting a partial task
as complete. A prompt without a settle is the same rule per task: absent from the task table
means *unknown*, never *zero*; its tool calls still appear in the rollup, which is why totals
can exceed the sum of listed tasks. Explain that gap rather than smoothing it away.

## Patterns worth naming

Look for these before recommending anything generic:

- **One tool dominates** — check whether it is one slow command or many fast ones
  (rollup `calls` vs `avg`). Both look identical in total time.
- **Retry storms** — same `name` + same `exitCode` + same `item`, clustered in time. The fix
  is usually the command, not the model.
- **Long tool, no artifact** — `durMs` large, but no later `write`/`edit` in the same `item`,
  and the next `read` touches the same path. Often a wasted exploration pass.
- **Item stall** — an item whose `elapsedMs` share is high but whose status never became
  `completed` before the next `write` demoted it.
- **Turn inflation** — high `turns` with low `tools` per turn: the model is thinking in
  circles, or a `prompt` was too vague.
- **Compaction pressure** — many `compact` events in one task means the task is carrying
  more context than the window; suggest splitting it.

## Across sessions

One digest covers one session. To answer "over the week" or "across projects", read the
digest files together — they are small, stable text and each already carries the numbers.
The same rule holds across sessions as within one: the digest is derived, so confirm any
number you will assert in that session's JSONL before stating it.

Session logs live under `${PI_WORKFEED_DIR:-~/.pi/agent/logs}/<YYYY-MM-DD>/` as
`workfeed-<sid>.digest.md` (one screen per session) and `workfeed-<sid>.jsonl` (truth layer).
The directory is the local calendar date, so a range query is a glob over `<YYYY-MM-DD>`, not a
sort on `ts`. Join sessions by `sid` (the file name) and continue with `task` / `item` inside.

- **Which tool fails most across a period** — pull the storm line from each digest:

  ```sh
  grep -h "retry storms:" ~/.pi/agent/logs/*/workfeed-*.digest.md
  ```

  To go from the storm tool to the offending commands, filter that session's truth layer:

  ```sh
  grep -h '"phase":"end"' ~/.pi/agent/logs/<date>/workfeed-<sid>.jsonl | grep '"isError":true'
  ```

- **Attribution trend** — whether list discipline is degrading over time:

  ```sh
  for f in ~/.pi/agent/logs/*/workfeed-*.digest.md; do
    printf "%-40s " "$(basename "$f")"; grep -m1 "item attribution:" "$f"
  done
  ```

   A falling per-session percentage means the model updates the list less often; read it next
   to the same file's checkpoint line before blaming tooling — high `fired` with a high
   `turns`/`time` share means checkpoints are firing on the counters, not on the model's own
   declared boundary (`signal`).

- **Where time concentrates across a period** — the digest shows only one session's item table,
  so aggregate the work items from the truth layer when the question spans sessions:

  ```sh
  grep -h '"t":"todo"' ~/.pi/agent/logs/*/workfeed-*.jsonl   # then sum each item's elapsedMs by item id
  ```

Keep cross-session claims at the resolution the data supports: per-tool and per-work-item
shares are robust; a single item's elapsed across sessions is not comparable (an id means
"the Nth item of *that* session", not a shared label).

## Output shape

1. State the 01 classification first, with the headline number and any damage statement.
2. Evidence bullets: `digest` table or filtered event counts, with the applicable quality
   caveat (attribution share, unsettled tasks, dropped lines).
3. Branch (03′): name the attribution with the concrete lines supporting it, or "cannot
   determine". Main line: magnitude comparison with its baseline.
4. Advice as 2–3 concrete, falsifiable changes, and return the final decision to the user.
5. State what the log does **not** tell you (a priced cost, human idle time, model-side latency,
   whether a lead was actually checked).

Never publish a conclusion that needs data absent from the log without labelling it as a
guess.

## Feedback

If you find a bug or have a suggestion for pi-workfeed itself while reading the logs, raise
it with the user (offer to file an issue at https://github.com/Wren-Xin/pi-workfeed/issues).
If everything worked and there is nothing to report, say nothing about the component — do
not bother the user with praise or small talk about it.
