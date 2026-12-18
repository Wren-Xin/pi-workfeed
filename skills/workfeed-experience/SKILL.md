---
name: workfeed-experience
description: Accumulate and reuse cross-session operational experience from pi-workfeed sessions. Use when the user asks to run a review/复盘 of a session, to deposit a lesson into the experience file, to recall experience relevant to a new task's boundary before building a todo list, or to mark a deposited experience as verified / ineffective / harmful after reuse. The repository ships only this skill and the template; the real experience file lives on the user's side and is never committed.
---

# workfeed-experience

One shared Markdown file per user environment accumulates operational experience across
sessions. The repository ships **only the template** (`experience.template.md`, next to
this skill) and this skill's rules — the real file lives on the user's side (next to the
pi agent dir), is grown there, and is **never self-contained in the repository**: no real
lesson is ever committed, so the repo stays free of time-point noise and empty version
churn.

Two invariants carry this whole skill:

- **Experience content and verification status are written only in a user-driven review,
  never automatically.** Digest numbers and anomaly lines are inputs; nothing appends to
  the experience file on its own.
- **The ONLY out-of-review write is the `reused` counter** (bumped when an entry is
  actually applied in a working session — it records a fact, never a lesson or a verdict).
- **Skill changes are suggestions, never actions.** Creating or updating a skill is one
  proposed item in the review's output; the user decides. This mirrors the working rule
  "a model's suggestion is not a landing; silence is not approval".

## File location and bootstrap

The experience file lives **inside** the pi agent dir as `experience.md`, alongside
`settings.json`:

```text
~/.pi/agent/experience.md          # the real file (user side, grows)
<package>/skills/workfeed-experience/experience.template.md   # the template (repo side, frozen)
```

If `experience.md` does not exist, offer to instantiate it from the template in the same
session — never write experience content during bootstrap, only the skeleton.

## Entry format

One entry per lesson, in file order (newest last). Every field is required unless marked
optional:

```markdown
## EXP-<n> · <one-line title>

- boundary: <project | repo | tool | scenario tags, comma separated — see Boundary tags>
- scenario: <when this applies: what was being done when the lesson triggered>
- lesson: <the rule, one or two sentences, imperative>
- evidence: <journal reference: workfeed-<sid>.jsonl line range or digest section + date>
- status: 待验证 | 已验证(改善) | 无实效 | 有害
- reused: <count of reuses since deposit>          ← optional, bumped on reuse
- lastCheck: <YYYY-MM-DD of the last status change> ← optional
```

## Boundary tags

The tag line is the **only** mechanism that makes selective reading work: recall quality
is tag quality. Tags are a fixed, small vocabulary agreed with the user; when a needed tag
does not exist, propose it in the review output (as a suggestion) before using it. Read
selectively: for a new task, read entries whose boundary tags intersect the current
project/repo/tool — never inject the whole file into context.

Granularity rule: a tag names a stable scope (`pi-workfeed`, `doc库`, `git-ops`, `vllm`),
never a one-off task name. One entry, one to three tags; more tags mean the lesson has no
single boundary and should be split or generalized.

## The four stages (all four happen in the review; none is automatic)

| Stage | Question | Where it happens |
|---|---|---|
| 观察 | what happened this time? | journal / digest / `## anomalies` — read-only |
| 沉淀 | what rule do we generalize from it? | review: append an entry, `status: 待验证` |
| 复用 | was this entry called for in a later task? | new task: selective read by boundary; bump `reused` |
| 验证 | did the reuse actually improve the result? | review: set `status` — `已验证(改善)` / `无实效` / `有害` |

Verification discipline:

- `待验证` entries older than the review cadence may be surfaced as "N entries awaiting
  verification" in a review — surfacing, not filling in. The model never writes a
  verification conclusion on its own.
- `有害` entries move out of the active file into the same file's tail archive section
  (kept for the record, never recalled by selective reading).
- `无实效` entries are candidates for merging or archiving; they do **not** feed skill
  proposals.

## Skill decoupling (the growth rule)

The experience file grows; the skill must not grow with it. A skill exists to hold a
small number of **stable, cross-task transferable principles** — the kind that survive
context changes. The long-term value of this mechanism is **whether an entry is recalled
and applied correctly in a similar future scenario**, not how many entries exist.

- A skill proposal is only allowed when an entry is `已验证(改善)` **and** transferable
  beyond its original boundary.
- Propose skill creation/update as a review output item; the user decides (see the
  invariants above).
- Expansion control: when the active file passes the entry cap agreed with the user
  (default 30), propose merges of same-boundary entries in the review; archive before
  appending new ones.

## Reuse discipline (in a working session, not a review)

When starting a task whose boundary tags match existing entries:

1. Read the matching entries (selective, by tag — not the file).
2. Apply them as constraints when designing the todo list and its checkpoints
   (declare signals that match the failure modes the entries describe).
3. Bump `reused` on entries actually applied — this is the only write allowed outside a
   review, and it writes a counter, not a lesson or a status (see the invariants above).
4. Say which entries were applied when reporting the plan, so the user can trace recall
   behaviour.

## Anti-patterns

- Appending entries outside a user-driven review (including "while I'm at it").
- Injecting the whole experience file into context.
- Writing a verification status without a reuse that could be judged.
- Treating entry count as progress.
- Committing `experience.md` or its content to any repository.
