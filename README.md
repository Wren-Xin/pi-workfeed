# pi-workfeed

[![test](https://github.com/Wren-Xin/pi-workfeed/actions/workflows/test.yml/badge.svg)](https://github.com/Wren-Xin/pi-workfeed/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/pi-workfeed.svg)](https://www.npmjs.com/package/pi-workfeed)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/Wren-Xin/pi-workfeed/blob/main/LICENSE)

An evidence and feedback layer for the [pi](https://pi.dev) coding agent. pi-workfeed attributes tool calls, token use and todo timing to tasks and work items in an append-only JSONL journal, then derives a model-readable digest and anomaly summary. Checkpoints remind the agent when todo progress goes stale. Cross-session experience is deposited and verified through user-driven reviews; skill changes remain suggestions.

中文简介：pi-workfeed 是 pi 编码 agent 的工作流证据与反馈层。它把任务、工具调用、token 和待办耗时归因到本地追加式 JSONL，派生模型可读的 digest 与异常摘要，并在声明信号出现或回合阈值到达而待办仍未更新时注入检查点提醒。跨会话经验只在用户主导的复盘中沉淀和验证，技能变更只作为建议，不自动落地。安装与用法见文末[中文速用](#中文速用)。

The package has four pieces:

1. A todo tool, `workfeed_todo`, with per-item timing. `action=complete` (a single `id`, or an `ids` batch) finishes an item and can carry an optional **evidence package** (free text plus example `commit` / `exitCode` fields), written in the same append as the completion and locked thereafter. `action=update` moves an item between `pending` and `in_progress` but cannot finish one — completion goes through `action=complete` only. Completing the last active item auto-advances the next pending one so later tool calls stay attributed (`auto_next:false` to opt out), and a `pending → complete` is flagged rather than silently timed at 0s. Completed items are terminal. The prefixed name avoids a load-time name conflict, so it can coexist with other todo extensions.
2. An event journal: tasks, turns, tool calls, tokens and todo changes in one JSONL stream. Readers accept wire v1, v2 and v3 lines side by side (v3 adds the writer pid, turn diagnostics and checkpoint rows — see the protocol's §14); old logs stay readable.
3. A digest, a small summary derived from that stream, so the model reads 200 lines, not 20 000. Its `## completion evidence` section reports coverage and checkable leads only — an item without evidence is *not collected*, never a failure, and the digest never invents a confidence score. Its `## anomalies` section is the one-glance feedback surface: error turns, task overlap, multiple writers, retry storms and checkpoint trigger/response accounting.
4. Cross-session experience, outside the repository: the `workfeed-experience` skill ships the rules and a template; the real experience file lives in the user's agent dir, is deposited only in user-driven reviews, and skill changes stay suggestions.

**Contents:** [How it works](#how-it-works) · [Install](#install) · [Privacy](#privacy) ·
[What you get](#what-you-get) · [Ask the agent](#ask-the-agent) ·
[How this relates to other tooling](#how-this-relates-to-other-tooling) ·
[Reference](#reference) · [Limitations](#limitations) · [Verification](#verification) ·
[Roadmap](#roadmap) · [中文速用](#中文速用) · [Discussions](https://github.com/Wren-Xin/pi-workfeed/discussions) · [Contributing](https://github.com/Wren-Xin/pi-workfeed/blob/main/CONTRIBUTING.md) · [Security](https://github.com/Wren-Xin/pi-workfeed/blob/main/SECURITY.md)

## How it works

A session is a workflow: tasks, work items, turns, tool calls, outcomes. Recording it as correlated events is what makes "where did the time go" answerable.

```text
pi session  ──  tasks · turns · tool calls · tokens
  │
  ├─ todo extension ─────────► per-item timing   (in_progress elapsed, ids never reused)
  │
  └─ journal extension ──────► JSONL journal      (truth: append-only, one event per line)
                               workfeed-<sid>.jsonl
  every line shares  v · sid · task · item
         │
         ▼  replay.ts: parse → aggregate
       digest                                     (derived: rebuilt, never authoritative)
       workfeed-<sid>.digest.md
         │
         ▼  read by the model, with the bundled skill
       "where did this task's time go, and which call was slow"
```

The arrows only go one way. The extensions write the log, and the digest is computed from the log by `replay.ts` (parse → aggregate), never accumulated in memory. Nothing feeds the digest back into the log. That is why `rebuildDigest(path)` can rebuild it for a session this process never saw, and why 2 000 calls still count 2 000.

Every line carries four join keys: `v`, `sid`, `task`, `item`. Here is the same call at `start` and at `end`, verbatim from a real session (only the session id is shortened):

```json
{"v":3,"ts":1794306999849,"sid":"<sid>","task":1,"item":1,"pid":4242,"t":"tool","phase":"start","id":"call_00_ET_8lw2J5KaRKaxvp6nfIEi3067","name":"edit","args":{"path":"note.txt"}}
{"v":3,"ts":1794306999854,"sid":"<sid>","task":1,"item":1,"pid":4242,"t":"tool","phase":"end","id":"call_00_ET_8lw2J5KaRKaxvp6nfIEi3067","name":"edit","durMs":4,"wallMs":5,"isError":false,"outBytes":45,"out":"Successfully replaced 1 block(s) in note.txt."}
```

- `t` is the event type, `ts` is epoch milliseconds, and `id` is what joins the two lines.
- `task` and `item` are identical on both because attribution is frozen when the call starts. If the todo list moves mid-call, the start and the end still belong together. Read each line's own `item`; do not pair lines by timestamp.
- `durMs` is monotonic execution time. `wallMs` includes scheduling, so it is an upper bound.
- This producer writes `args` only on `start` and `out` only on `end`. The schema allows either as optional, and a digest must not assume otherwise.

Todo state is stored twice on purpose: in tool result `details` (correct after `/fork` and `/tree`) and in a `pi.appendEntry` custom entry (survives compaction, which drops old messages). Losing the list on `/compact` is the bug this design avoids.

The field tables, per-`phase` required keys, envelope rules and the consumer checklist live in the package's docs bundle; [`docs/README.md`](https://github.com/Wren-Xin/pi-workfeed/blob/main/docs/README.md) is the index and the protocol is its first entry. The machine-checkable twin for the current wire version is [`schemas/workfeed-event-v3.schema.json`](https://github.com/Wren-Xin/pi-workfeed/blob/main/schemas/workfeed-event-v3.schema.json); the frozen v1 and v2 companions ([`v1`](https://github.com/Wren-Xin/pi-workfeed/blob/main/schemas/workfeed-event-v1.schema.json), [`v2`](https://github.com/Wren-Xin/pi-workfeed/blob/main/schemas/workfeed-event-v2.schema.json)) stay untouched for old logs, and `test/schema-docs.test.mjs` parses the two lines above and fails if they use a field the schema does not declare.

## Install

This records what you and the agent typed: prompt text and tool output go to a JSONL log under `~/.pi/agent/logs/<date>/`. Redaction is best effort. Set `PI_WORKFEED_CONTENT=0` to disable content recording and keep metadata only. Read [Privacy](#privacy) before enabling it in a repository you would not want logged.

Requirements:

| Requirement | Support statement |
|---|---|
| Node.js | 22.19.0 or newer (pi's own floor; details in [Verification](#verification)) |
| pi coding agent | 1.5.0, 1.5.1, 1.6.1, 1.7.0, 1.10.0. These are tested versions, not a compatibility range; coverage differs per version, see [Verification](#verification) |
| OS | Windows 11 and Ubuntu 24.04. macOS is untested (no Apple hardware here) |

The extensions import four packages they do not ship: `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` and `typebox`. The running pi host supplies all four, so they are declared as `peerDependencies` with `*`; the copy that actually loads is pi's. Install through `pi install`, because a bare `npm i pi-workfeed` makes npm resolve those peers on its own, which is not how this package is meant to be loaded.

### 1. Install the package

```bash
pi install npm:pi-workfeed      # personal: written to ~/.pi/agent/settings.json
pi install ./pi-workfeed        # from a checkout
pi install ./pi-workfeed -l     # project-local: .pi/settings.json, loads after project trust
```

`pi list` prints the declaration back if you want to confirm it landed.

### 2. Enable it

```
/reload
```

A new session picks the package up at startup; an already-open session needs `/reload`. Two extensions (`todo`, `journal`) and two skills (`workfeed-analysis`, `workfeed-experience`) load together.

### 3. Verify that all three arrived

| Check | What it proves |
|---|---|
| `pi config` (Tab switches personal / project scope) | the package is listed; two extensions and both skills are present and enabled |
| `/wf-todos` in a session | the todo extension loaded; it prints the current list (empty at first) |
| `/workfeed` | the journal loaded and is already writing; it prints the session id and both file paths |
| the first prompt after `/reload` | one line appears naming the log file: the journal announcing itself once, not a second install |

If `/wf-todos` and `/workfeed` work but the skill never appears in `pi config`, the skill directory was filtered out: check that `pi.skills` in the installed `package.json` still points at `./skills`.

What gets created: one entry in the pi settings file at install time, nothing else. After the first session there are two files under `~/.pi/agent/logs/<date>/` (see [What you get](#what-you-get)). The digest appears once the first task settles, and is refreshed at session start, at session end and on `/workfeed-digest`. Nothing is written outside that directory.

To uninstall: `pi remove pi-workfeed`, or delete the entry from `~/.pi/agent/settings.json`. That removes the code and stops all recording. The logs stay until you delete `~/.pi/agent/logs/`; they are yours.

To stop recording content before the first prompt, set `PI_WORKFEED_CONTENT=0`. Timing, tool names and todo structure are still recorded; prompt text and tool output are never written. The per-channel detail is in [Privacy](#privacy).

## Privacy

The first session after install prints one line: where the log is, that prompt text and tool output are recorded, and the switch that stops it.

What each channel records is a fixed policy. A log is expected to be shared, attached to a bug report, or read by a colleague:

| Data | Default | `PI_WORKFEED_CONTENT=0` |
|---|---|---|
| tool name, duration, exit code, error flag | kept | kept |
| token counts, turn and task counters | kept | kept |
| todo id / status / elapsed | kept | kept |
| command text | kept, clipped, credential patterns redacted | **never** |
| prompt text | kept ≤3000 chars, redacted | **never** |
| tool output | kept ≤`PI_WORKFEED_EXCERPT` bytes (head + tail), redacted | **never** |
| file content (`write` / `edit` bodies) | never — byte counts only | never |
| paths (cwd, session file, read/write targets) | full | last segment only, `<…>/name` |
| other tool arguments | per-tool summary (`redacted`) | key names + byte counts (`shape`) |
| todo text | kept ≤120 chars | omitted, length only |
| evidence body | kept ≤3000 chars, redacted | omitted, `textChars` only |
| evidence commit / exit code | kept | **kept** (checkable leads survive metadata-only mode) |

`PI_WORKFEED_ARGS` overrides the argument channel alone: `full` (debugging), `redacted`, `shape`, `off`. Argument values are scrubbed in every mode, including `full` and the fallback branch used for tools this package does not know (MCP servers, other extensions).

Redaction is best effort, not a guarantee. It matches common shapes: `--token …`, `Authorization: …`, `API_KEY=…`, `sk-…`, `AKIA…`, JWTs, inline PEM keys, `curl -u u:p`, `DATABASE_URL=…`, and `scheme://user:password@host` DSNs. A secret that reads like an ordinary word will survive; no pattern list can fix that. The log is written `0600` in a `0700` directory (best effort on Windows, which has no POSIX modes). Even a metadata-only log reveals which tools ran, on which files, and for how long, so treat the directory as sensitive either way.

## What you get

```text
~/.pi/agent/logs/<YYYY-MM-DD>/
├── workfeed-<sid>.jsonl         # truth: one event per line, append-only
└── workfeed-<sid>.digest.md     # derived: rebuilt from the .jsonl above, not from memory
```

The status line shows `elapsed · tool · #item · tN · calls`, in the same faint style as pi's own footer.

Two surfaces:

| Surface | What it is | How you reach it |
|---|---|---|
| `/wf-todos`, `/workfeed`, `/workfeed-digest` | pi slash commands, handled in-process by the extension | type them inside a pi session; they are not shell commands |
| `rebuildDigest(path)` | library API (`extensions/journal/replay.ts`), returns `{ text, integrity }` | import it from your own script; `hasDamage(integrity)` gives the same verdict |

`wf-` is the short form for the command you type while working; `wf-todos` names the noun it touches because another todo extension may be loaded beside this one. `workfeed` stays whole on the two commands that report on the record itself.

`/workfeed-digest` rebuilds the digest inside a session (after a restart, or when a digest looks stale). Rebuilding offline is the library call. There is no shell command and no `npx` entry; the reasoning is in the CHANGELOG.

File names are prefixed `workfeed-` so this logger never collides with another extension that writes `session-*.jsonl` into the same directory. Two loggers in one folder would interleave foreign lines into each other's files.

### What the digest looks like

One real session: three prompts, seven tool calls, one failed bash, one todo list that was partly cleared. Rebuilt offline from the JSONL; session id and paths shortened, and the sample has been updated to the current digest format:

```text
# workfeed digest

> derived from workfeed-<sid>.jsonl — covers events through 2026-11-10T10:36:44.368Z (43 lines; if the JSONL has more, this digest is stale — rebuild it). Regenerate, do not hand-edit.

- session: <sid>
- date: 2026-11-10
- model: deepseek-flash (deepseek)
- cwd: <…>/proj
- events: 43
- cost: not recorded — the endpoints seen reported no usage cost

## data quality

- tool calls: 7 finished
- item attribution: 4/7 calls carry an item (57%)
- token totals: 3/3 tasks report a non-zero total
- completion evidence: 0 packages (nothing was submitted; absence is neutral, not a failure)
- task coverage: 3/3 prompts have a settle
- compaction: 0 completed, 0 failed, 1 skipped — skipped: Compaction failed: Nothing to compact (session too small)

## tasks (3, task time sum 6.9s; first prompt → last settle 7.4s)

| # | time | model | turns | turn time | tool time (calls) | tokens | out tok/s | status |
|---|---|---|---|---|---|---|---|---|
| 1 | 3.1s | deepseek-flash | 3 | 2.9s | 1.4s (4) | 9.8k in / 286 out / 10.1k total | 98.6 | ok |
| 2 | 2.5s | deepseek-flash | 2 | 2.3s | 0.8s (2) | 7.3k in / 249 out / 7.5k total | 108.3 | ok |
| 3 | 1.3s | deepseek-flash | 2 | 1.2s | 0.3s (1) | 7.8k in / 44 out / 7.8k total | 36.7 | ok |

## tools (7 calls, 1 failed)

| tool | calls | total | avg | max | failed |
|---|---|---|---|---|---|
| bash | 2 | 192ms | 96ms | 108ms | 1 |
| read | 1 | 40ms | 40ms | 40ms | 0 |
| workfeed_todo | 3 | 6ms | 2ms | 4ms | 0 |
| edit | 1 | 4ms | 4ms | 4ms | 0 |

slowest calls

- 108ms · bash · task 2 · item 1 · FAILED
- 84ms · bash · task 1
- 40ms · read · task 1
- 4ms · workfeed_todo · task 1
- 4ms · edit · task 1 · item 1

last failures

- bash · task 2 · 10:36:41Z

## todo items (3)

1/3 completed · accumulated in-progress time 2.5s · 3 dropped from the list (timing kept)

| id | status | elapsed | share | text |
|---|---|---|---|---|
| 1 | completed · dropped | 2.5s | 100% | probe todo timing |
| 2 | in_progress · dropped | — | 0% | run a command |
| 3 | pending · dropped | — | 0% | edit a file |

_elapsed is wall-clock time while the item was in_progress — model, tool and human wait all count, and it may span several tasks. A "—" row had no measured in_progress interval (typically a batch status flip), not zero work._
```

How to read each block, in order:

- `## data quality` comes first on purpose. `4/7 calls carry an item (57%)` says the item column is a lower bound. `1 skipped` is pi answering "nothing to compact" on a small session; calling that an error would make a healthy install look broken.
- `## tasks`: one row per prompt. `ok` means a `settle` arrived; a killed prompt shows up as started-without-settle instead of vanishing.
- `## tools` keeps a slow tool and a broken tool apart (separate `failed` count) and keeps sub-second detail (`108ms`, `1.4s`). A floored column of `0s` cannot answer "which call was slow", which is the question this digest exists for.
- `slowest calls` / `last failures`: ranked evidence with `task` and `item` attached. Only two of these five carry an `item`; the ratio above is what tells you that.
- `## todo items`: an item that left the list keeps the time it already spent (`dropped`, timing kept), so 2.5s does not collapse into "0 items".
- `## item transitions` (A4-a): a read-only fold of the todo snapshots — when each work item's status actually moved. An item enters at `pending`, so a direct list-as-`in_progress` still shows the move; clearing an unfinished item folds once as `→ dropped`, while clearing a completed one stays silent (that is bookkeeping, not a transition). Derived from rows the log already holds; no new wire field.
- `## files by item` (A4-b): a read-only fold of `args.path` on tool START rows, grouped by work item, with writes (`+`) listed before reads (`~`) so the item's footprint is on the same attribution axis as its evidence. Compressed: paths are made relative to the session cwd when they fall under it, a repeated call folds to `×N`, the first 5 write and 5 read paths per item are shown (overflow folds to `(+N w)` / `(+N r)`), and items beyond 8 collapse. When a call carried no path because `PI_WORKFEED_ARGS=off|shape` or `PI_WORKFEED_CONTENT=0`, the item is still listed with `(w not collected N)` / `(r not collected N)` — the absence of a path is a recording policy, not "no file was touched". No path is reconstructed and there is no editing entry point.
- Ranked lists are capped, and a missing row means "outside the cap", not "did not happen". `## tools` keeps the eight tool names with the highest total, `slowest calls` the top five by `durMs`, `last failures` the last five failing calls. The counters still cover every call; the caps are on rendering only.

### Log size and cleanup

This package never rotates or deletes logs, and their size is predictable: a three-prompt, seven-call session wrote 11.7 KB of JSONL and a 1.7 KB digest (43 events, about 270 bytes per event), so a 2 000-call day is roughly half a megabyte. Every session appends to `~/.pi/agent/logs/<date>/`; delete the date folders you no longer need. A digest is derived, so removing it costs nothing; removing a day removes that day's evidence. Each session prints its log path on startup, so a cleanup never has to guess.

## Ask the agent

There is no report generator, no HTML page, no metrics daemon. The entry point is the files; the consumer is the model. Typical prompts that work out of the box:

- "read today's workfeed digest and tell me where this session's time went"
- "which tool calls were slow, and were they slow because of the tool or the model?"
- "which todo item ate the most time, and did it actually finish?"
- "look at the last failures and tell me whether they are one root cause"
- "was this task really completed, and is there any evidence I can check?"
- "the result isn't what I asked for — work out why the task fell short"

The bundled skill is organized in two layers: an **analysis criteria** framework that walks
four judgements in order (Completion, Observation, Inference or a Deep-review branch for
unfinished work, Hypothesis), and the **data handbook** beneath it holding the measurement
definitions and drill-down procedure. So the agent does not guess what `durationMs` means,
confuse wall clock with monotonic tool time, or treat the presence of a commit as proof that a
requirement was met. Completion is a composite judgement, and a finding is not a confirmed
optimization hypothesis.

## How this relates to other tooling

SQLite tool-call audit extensions are forensic logs for humans: what ran, in what order, after the fact. Workfeed records the layer above the command, which task and which work item the call belonged to, so "where did this task's time go" is already in the data rather than reconstructed by hand.

OpenTelemetry's GenAI semantic conventions describe model and tool activity as spans for exporters and backends. This is not an OTLP exporter and does not replace tracing: it writes a local JSONL plus a digest the agent reads in-session. Fleet-level latency and cost live there; "what happened during this task, and why was it slow" lives here.

## Reference

### Environment variables

| Variable | Default | Effect |
|---|---|---|
| `PI_WORKFEED_DIR` | `~/.pi/agent/logs` | log root |
| `PI_WORKFEED_EXCERPT` | `2048` | bytes of tool output kept per call, `0` keeps none |
| `PI_WORKFEED_CONTENT` | `1` | `0` = metadata only: no prompt text, no tool output, no command text, no todo text, paths reduced to basenames |
| `PI_WORKFEED_ARGS` | `redacted` (`shape` when `PI_WORKFEED_CONTENT=0`) | tool arguments: `full` \| `redacted` \| `shape` \| `off` |
| `PI_WORKFEED_OFF` | — | `1` disables the journal |
| `PI_WORKFEED_TODO_OFF` | — | `1` disables the todo extension |
| `PI_WORKFEED_CHECKPOINT_ROUNDS` | `3` | turn bound used only when reconstructing a pre-redesign entry that had no bound (new writes must declare their own; 1–20) |
| `PI_WORKFEED_CHECKPOINT_OFF` | — | `1` keeps checkpoints mandatory (and their lifecycle rows) but never injects reminders |

### Versioning

Wire, package and source versions are independent, and only the wire one is a contract. The current producer writes `v: 3` (writer pid on v3 lines, turn diagnostics, checkpoint lifecycle rows); v1 and v2 stay frozen and readable, each under its own snapshot test. Bump criteria, the release checklist and the rules that keep the three numbers apart are one click in: [`docs/README.md`](https://github.com/Wren-Xin/pi-workfeed/blob/main/docs/README.md) (second entry). The protocol itself and its machine-readable schemas are linked from [How it works](#how-it-works).

## Limitations

- Cost is not surfaced as an estimate. A self-hosted OpenAI-compatible endpoint reports `cost: 0`, and many endpoints attach a per-turn cost **object** tagged `totalFromProvider: false` — a local figure, not a bill — so the digest never prices it; only a numeric cost the host actually reports is summed. Either way the raw `usage` object is written to the JSONL untouched, and the digest line states which case the log was in. Tokens are recorded; price them yourself.
- Item timing cannot separate agent time from human time. It measures how long an item stayed `in_progress`.

## Verification

Reproduce the suite yourself from a git checkout. The suite is not shipped in the tarball, so this cannot be run from an npm install; no build step or dev install beyond Node:

```bash
node --experimental-strip-types test/run.mjs     # exactly what `npm test` calls
```

The run ends with `ALL SUITES PASS`. `--experimental-strip-types` needs Node 22.6+ (the suites import the TypeScript sources directly); Node 22.19+ is the version this release states support against.

Test suites run against stubs, and a stub can only prove the code matches our description of pi's interface. A real session was therefore run end to end: real extension loading, real `bash`/`read`/`edit`, real compaction, real fork, real restart. It found two field names the stubs had got wrong. The record (what the run covered, what the stubs could not prove, and the platform matrix) is the third entry in the [`docs/` index](https://github.com/Wren-Xin/pi-workfeed/blob/main/docs/README.md).

The matrix in full. This is the only place the exact versions are written down:

- Windows 11 (pi 1.5.0, Node 22.23.2): verified.
- Ubuntu 24.04 (pi 1.5.1, Node 24.22.1): verified by a second-environment rerun of the same flow (the maintainer's own run on another machine, not a third party). All suites pass, the nine-step scenario completed with a real compaction, 11 JSONL↔digest cross-checks matched, and `0600`/`0700` file modes held.
- Windows 11 (pi 1.6.1, Node 24.22.1): session lifecycle only. Both extensions load, events arrive, log and digest are written, `workfeed_todo` is registered; tool calls, compaction, fork and restart were not re-run on this version.
- Windows 11 (pi 1.7.0, Node 24.22.1): session lifecycle + event path only. Both extensions load, events arrive, the journal is written and `pi` exits 0; 1.7.0's only breaking change (telemetry removal) does not touch this package. The retry-inflates-turns behaviour reproduced live and the 0-based `turn` fix was confirmed in a real log; tool calls, todo attribution, compaction, fork and restart were not re-run on this version.
- Windows 11 (pi 1.10.0, Node 24.22.1): session lifecycle + event path only. Both extensions load, events arrive, the journal and digest are written, `workfeed_todo` is registered and called, one real `bash` call lands with task attribution, and a non-interactive `pi -p` run exits 0. pi 1.8.0–1.9.1 were reviewed from their changelogs, not run: none of their breaking changes (`getShellConfig()` command transport on Windows, `SessionManager.open()` session-dir semantics) touch this package, which does not spawn shells or open sessions itself. Compaction, fork and restart were not re-run on this version.
- macOS: not verified. This project is limited by resources and has no Apple hardware available, so it was never exercised on macOS. If you run it there and hit a problem, [file an issue](https://github.com/Wren-Xin/pi-workfeed/issues/new/choose); the form asks for pi version, Node version and the `## data quality` block, which is exactly what a report needs to be diagnosable.

On the Node floor: 22.19.0 is pi's own floor (`@earendil-works/pi-coding-agent` declares the same in its `engines`). The suites have also come back green on Node 22.12.0; below 22.19 you are outside stated support, though the code should still run. The first thing that would break on an older 22.x is the `--experimental-strip-types` flag itself.

Path handling is portable (`os.homedir()` + `path.join`, no separators assumed); the platforms actually checked are listed in the matrix above.

## Roadmap

- v0.4.3 (this) — two numbers you used to have to script for, wire v3 unchanged: a `## context size` section (prompt tokens actually sent per turn — first → last, the peak with its task/turn/time, and when compaction ran; never a share of the window, because the limit is not in the log), and an honest denominator on the attribution line (`· after the first list: A/C (P%)`, only when calls predate any list — measured here: 48.1% overall vs 66.4% after a list existed, with 57 of 126 sessions never declaring one). Existing percentages are untouched.
- v0.4.2 — the digest starts answering "so what happened", wire v3 unchanged: the header names the session file (home collapsed to `~`) and lists providers when more than one endpoint answered; model switches carry timestamps so a restart, an aborted turn and a `/model` change can be recognised as one event, and the restart line names the switch that followed it; the checkpoint line finally says whether the mandatory boundary signals actually worked (`N declared, M reached · K deactivated without firing`). Plus two fixes: a tab in the analysis skill had eaten the first letter of `task coverage`, and the release pipeline no longer mistakes npm propagation delay for a broken publication.
- v0.4.1 — digest truth fixes, wire v3 unchanged: the `cost` line no longer denies an estimate the log actually carries (three states, and no amount is ever surfaced); `## tools` states why its counts exceed the tasks table; aborted turns count as failed turns with an `(a error, b aborted)` split; distinct failure causes are listed with counts instead of the last one overwriting the rest; `session idle` stops asserting it was idle across a gap that holds unsettled activity (the measured number stays put, so old digests remain comparable); a failed write is demoted to `!path` in `## files by item`.
- v0.4.0 — checkpoints redefined and two read-only digest projections: every tracked item must declare a boundary signal plus at least one count bound (turns and/or wall-clock) or the whole `write` is refused; a checkpoint fires once then pauses until a real change to that item re-arms it (per item). Completion evidence leads surface read-only in `action=list` and are locked at completion, and the digest gains `## item transitions` and `## files by item` (both folded from rows already in the log — cwd-relative, `×N`-folded, redacted args shown as not collected). Wire v3 extended additively (`rearm` op, `afterMs`/`elapsedMs`, `trigger` turns/time); `SCHEMA_VERSION` stays 3.
- v0.3.3 — evidence lead-strength split and an invariants matrix: the `## completion evidence` section separates commit-backed leads (checkable against the repo) from exit-code-only leads (a command ran, not that it checked the requirement) and text-only packages, so a bare exit code is no longer counted as a strong lead; a new test binds each documented guarantee to the API that enforces it. Wire v3 unchanged.
- v0.3.2 — digest truth fixes: error-turns line names the recorded cause instead of claiming the wire lost it; multiple writers is split into a sequential restart (pid A→B with the gap) vs concurrent overlapping writers; "last failures" shows the tail line (where chained commands put the reason) instead of a passing-looking first line; a new session-idle line estimates time spent waiting between settled tasks; the todo tool's own arg errors echo the received value. Wire v3 unchanged.
- v0.3.1 — todo state machine: `action=update` can no longer finish an item (refused, points at `action=complete`); `action=complete` auto-advances the next pending item so tool calls stay attributed (`auto_next:false` to opt out); a `pending → complete` is warned instead of a silent 0s; `action=complete` accepts an `ids` batch. Wire v3 unchanged.
- v0.3.0 — wire v3 (writer pid on v3 lines, turn error diagnostics, `settle.abortedReason` slot, `evidence_failed`), mandatory todo checkpoints with signal/fallback reminders, `## anomalies` in the digest, and the `workfeed-experience` skill (repo ships the template and the rules only)
- v0.2.3 — bug fix: bash exit codes and truncation now reach the log (they live in `result.structuredContent`, not `details`); docs clarify `session.task` semantics after a restart; the bundled skill gains a feedback rule
- v0.2.2 — digest reading fixes: per-task model and turn time, error turns counted, cache hits split out of fresh input, restart overlap flagged, staleness stated in the header, todo elapsed scoped
- v0.2.1 — bug fix: `workfeed_todo action=complete` works in real pi runs (the shared sink is now a process-wide singleton) and tool failures reported via `details.error` are counted as failures
- v0.2.0 — completion evidence (wire v2), evidence-aware todo, terminal completion state, and the four-criteria analysis framework in the bundled skill
- v0.1.4
- v0.1.3

Next, in no promised order:

- per-task token attribution to work items
- cross-session query examples in the bundled skill

Release history (the pre-release iteration from `0.1.0-dev` to `0.4.6`) is in [`HISTORY.md`](https://github.com/Wren-Xin/pi-workfeed/blob/main/HISTORY.md), kept in the repository and deliberately not shipped in the package, so the link points at GitHub rather than at a path inside the tarball.

## 中文速用

- 安装：`pi install npm:pi-workfeed`，然后 `/reload`。
- 产出：`~/.pi/agent/logs/<日期>/workfeed-<会话>.jsonl`（真值）与 `workfeed-<会话>.digest.md`（派生，可删）。
- 用法：不要自己翻日志，直接让 agent 读 digest 给结论；摘要里已带慢命令、失败与各 todo 项耗时。
- 隐私：`PI_WORKFEED_CONTENT=0` 只记元数据——不落提示词、工具输出、命令正文与 todo 文本，路径只留末段；
  参数通道单独由 `PI_WORKFEED_ARGS`（`full`/`redacted`/`shape`/`off`）控制；任何模式下参数值都会过一遍脱敏（含 `full` 与未知工具的兜底分支）。
- 脱敏是**尽力而为**：能认出 `--token …`、`Authorization:`、`API_KEY=`、`sk-`、`AKIA`、JWT、PEM 私钥、`curl -u`、`DATABASE_URL=`、`scheme://user:pw@host` 这类形状，认不出「长得像普通单词」的密钥。日志文件按 `0600` 写在 `0700` 目录里（Windows 只能尽力），但无论哪种模式都请把它当敏感数据。
- 问答与想法：[GitHub Discussions](https://github.com/Wren-Xin/pi-workfeed/discussions)（Q&A 可标记答案；明确的 bug 仍走 Issues）。

## License

MIT