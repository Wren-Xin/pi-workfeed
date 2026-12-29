# workfeed digest

> derived from workfeed-golden.jsonl — covers events through 2026-02-02T02:41:50.000Z (16 lines; if the JSONL has more, this digest is stale — rebuild it). Regenerate, do not hand-edit.

- session: golden
- date: 2026-02-02
- model: qwen3-8b (local-vllm)
- cwd: <…>/proj
- events: 16
- cost: not recorded — the endpoints seen reported no usage cost

## data quality

- tool calls: 3 finished, 1 started without an end line (crash, kill or abort)
- item attribution: 2/3 calls carry an item (67%)
- token totals: 2/2 tasks report a non-zero total
- completion evidence: 0 packages (nothing was submitted; absence is neutral, not a failure)
- task coverage: 2/2 prompts have a settle
- session idle: 1m30s across 1 gap between settled tasks (max 1m30s) — the agent had finished and waited for the next instruction, not working
- log integrity: 16 lines, 0 dropped, 0 of unknown type

## anomalies

- unfinished tool calls: 1 start line without an end

## tasks (2, task time sum 18s; first prompt → last settle 1m49s)

| # | time | model | turns | turn time | tool time (calls) | tokens | out tok/s | status |
|---|---|---|---|---|---|---|---|---|
| 1 | 10s | — | 1 | 7s | 4s (2) | 100 in / 20 out / 120 total | 2.9 | ok |
| 2 | 8s | — | 1 | — | 3s (1) | 50 in / 10 out / 300 total | — | ok |

## tools (3 calls, 0 failed)

| tool | calls | total | avg | max | failed |
|---|---|---|---|---|---|
| edit | 1 | 3s | 3s | 3s | 0 |
| bash | 1 | 2s | 2s | 2s | 0 |
| read | 1 | 2s | 2s | 2s | 0 |

slowest calls

- 3s · edit · task 2 · item 2
- 2s · bash · task 1 · item 1
- 2s · read · task 1

## context size

- prompt sent: first 100 → last 100 over 1 turn
- peak: 100 (task 1 · turn 1 · 02:40:10Z)
_prompt size only; the model's window limit is not recorded in the log, so no share of it is claimed_

## todo items (2)

0/2 completed · accumulated in-progress time 0s · 1 dropped from the list (timing kept)

| id | status | elapsed | share | text |
|---|---|---|---|---|
| 1 | in_progress · dropped | — | - | wire the log |
| 2 | in_progress | — | - | fix the counter |

_elapsed is wall-clock time while the item was in_progress — model, tool and human wait all count, and it may span several tasks. A "—" row had no measured in_progress interval (typically a batch status flip), not zero work._

## item transitions (3)

| item | transition | at | task |
|---|---|---|---|
| 1 | pending → in_progress | 02:40:02Z | 1 |
| 2 | pending → in_progress | 02:41:42Z | 2 |
| 1 | in_progress → dropped | 02:41:42Z | 2 |

## files by item (2 items)

- _(unattributed)_ (0w 2r): _(r not collected 2)_
- #2 (1w 0r): _(w not collected 1)_
