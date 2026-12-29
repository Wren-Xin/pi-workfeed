#!/usr/bin/env node
/**
 * `## anomalies` — the one-glance section, pinned:
 *   - error turns, overlaps, model switches, multiple pids, unfinished calls,
 *     retry storms, checkpoint fire→respond accounting, failed completions
 *   - a clean session prints exactly one line ("- none recorded"), so a missing
 *     section can never be mistaken for "we forgot to look"
 *   - response accounting is a count, not a judgement: a fire responded when a
 *     todo row landed before the next fire
 */
import { aggregate, parseLogDetailed } from "../extensions/journal/replay.ts";
import { buildDigest } from "../extensions/journal/digest.ts";
import { homedir } from "node:os";

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
};
const line = (o) => JSON.stringify(o);
const base = { v: 3, sid: "s", task: 1, pid: 1 };

// ---- 1. clean session: exactly one line ----
const clean = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", reason: "startup", model: "m", provider: "p" }),
	line({ ...base, ts: 2000, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, ts: 3000, t: "settle", taskMs: 1000, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const cleanMd = buildDigest(aggregate(clean.events, {}, clean.integrity));
check("clean session: section exists", cleanMd.includes("## anomalies"), true);
check("clean session: one line", cleanMd.includes("- none recorded"), true);
check("clean session: no items", !cleanMd.includes("- error turns"), true);

// ---- 2. every anomaly source lights up ----
const busy = parseLogDetailed([
	// two writers, a model switch, an error turn, an unfinished call
	line({ ...base, pid: 1, ts: 1000, t: "session", model: "m1", provider: "p" }),
	line({ ...base, pid: 1, ts: 1100, t: "prompt", chars: 5, model: "m1" }),
	line({ ...base, pid: 2, ts: 1200, t: "session", reason: "resume", model: "m2" }),
	line({ ...base, pid: 1, ts: 1300, t: "turn", phase: "start", turn: 0, model: "m1" }),
	line({ ...base, pid: 1, ts: 1400, t: "turn", phase: "end", turn: 0, durMs: 30000, outcome: "error", stopReason: "error", provider: "p", error: { class: "timeout", message: "request timed out" } }),
	line({ ...base, pid: 2, ts: 1450, t: "turn", phase: "start", turn: 1, model: "m2" }),
	line({ ...base, pid: 2, ts: 1500, t: "tool", phase: "start", id: "a", name: "bash" }),
	// retry storm: four consecutive failed bash calls
	line({ ...base, pid: 2, ts: 1600, t: "tool", phase: "end", id: "b1", name: "bash", isError: true }),
	line({ ...base, pid: 2, ts: 1700, t: "tool", phase: "end", id: "b2", name: "bash", isError: true }),
	line({ ...base, pid: 2, ts: 1800, t: "tool", phase: "end", id: "b3", name: "bash", isError: true }),
	line({ ...base, pid: 2, ts: 1900, t: "tool", phase: "end", id: "b4", name: "bash", isError: true }),
	// checkpoint lifecycle: create → fire → todo row (responded) + rearm → fire (ignored)
	// the old "fallback" trigger spelling still rolls up under "turns" (backward compatible).
	line({ ...base, pid: 2, ts: 2000, t: "checkpoint", op: "create", itemId: 1, signal: { kind: "tool", value: "edit" }, fallback: 3 }),
	line({ ...base, pid: 2, ts: 2100, t: "checkpoint", op: "fire", itemId: 1, trigger: "fallback", rounds: 3 }),
	line({ ...base, pid: 2, ts: 2200, t: "todo", items: [{ id: 1, status: "in_progress", elapsedMs: 0 }] }),
	line({ ...base, pid: 2, ts: 2250, t: "checkpoint", op: "rearm", itemId: 1, signal: { kind: "tool", value: "edit" }, fallback: 3 }),
	line({ ...base, pid: 2, ts: 2300, t: "checkpoint", op: "fire", itemId: 1, trigger: "turns", rounds: 3 }),
	// a completion that failed to persist
	line({ ...base, pid: 2, ts: 2400, t: "evidence_failed", item: 1, reason: "EACCES: log file is read-only" }),
	line({ ...base, pid: 2, ts: 2500, t: "settle", taskMs: 1500, aborted: false, turns: 2, tools: 4, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const busyMd = buildDigest(aggregate(busy.events, {}, busy.integrity));

check("error turns line", busyMd.includes("- error turns: 1/2 (50% of turns) · 30s wall time"), true);
check("error turns cause surfaces (G①)", busyMd.includes("- error turns: 1 · 30s total · cause: timeout: request timed out"), true);
check("model switch line", busyMd.includes("- model switches: m1 → m2"), true);
// G②: pids 1 (1000..1400) and 2 (1200..2500) overlap → concurrent writers, not a restart.
check("overlapping pids = concurrent writers (G②)", busyMd.includes("- concurrent writers: pids 1, 2 wrote overlapping windows (do not sum durations)"), true);
check("overlapping pids do NOT claim restart (G②)", !busyMd.includes("writer restarts"), true);
check("unfinished calls line", busyMd.includes("- unfinished tool calls: 1 start line without an end"), true);
check("retry storm line", busyMd.includes("- retry storms: bash ×4"), true);
check("checkpoint accounting line", /- checkpoints: 1 created, 1 re-armed, 0 deactivated; fired 2 \(signal 0, turns 2\), responded 1, ignored 1/.test(busyMd), true);
check("evidence_failed line", busyMd.includes("- completions failed to persist: 1 — last: EACCES: log file is read-only"), true);

// ---- 2b. sequential restart: a gap between writer windows, not concurrency (G②) ----
const restart = parseLogDetailed([
	line({ ...base, pid: 7, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, pid: 7, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, pid: 7, ts: 1200, t: "settle", taskMs: 200, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
	line({ ...base, pid: 8, ts: 9200, t: "session", reason: "resume", model: "m" }),
	line({ ...base, pid: 8, ts: 9300, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, pid: 8, ts: 9400, t: "settle", taskMs: 100, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const restartMd = buildDigest(aggregate(restart.events, {}, restart.integrity));
check("sequential pids = writer restarts with gap (G②)", /- writer restarts: pid 7→8 at \d\d:\d\d:\d\dZ \(gap 8s\)/.test(restartMd), true);
check("sequential restart does NOT claim concurrency (G②)", !restartMd.includes("concurrent writers"), true);

// ---- 2c. last-failures shows the tail line, not a misleading first line (G④) ----
const failing = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, ts: 1200, t: "tool", phase: "start", id: "t1", name: "bash" }),
	line({ ...base, ts: 1300, t: "tool", phase: "end", id: "t1", name: "bash", isError: true, exitCode: 1, out: "All checks passed!\nstep2\nFAILED: could not bind port 8080\n" }),
	line({ ...base, ts: 1400, t: "settle", taskMs: 400, aborted: false, turns: 1, tools: 1, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const failingMd = buildDigest(aggregate(failing.events, {}, failing.integrity));
check("last failures shows the tail line (G④)", failingMd.includes("FAILED: could not bind port 8080"), true);
check("last failures does NOT lead with the passing first line (G④)", !/last failures[\s\S]*All checks passed/.test(failingMd), true);

// ---- 2d. session idle estimate: gap between two settled tasks (K) ----
const idled = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, task: 1, ts: 1000, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, task: 1, ts: 1500, t: "settle", taskMs: 500, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
	// next instruction arrives 8.5s after the previous task settled
	line({ ...base, task: 2, ts: 10000, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, task: 2, ts: 10500, t: "settle", taskMs: 500, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const idledMd = buildDigest(aggregate(idled.events, {}, idled.integrity));
check("session idle estimated between tasks (K)", idledMd.includes("- session idle: 8.5s across 1 gap between settled tasks (max 8.5s)"), true);

// no gap between back-to-back tasks → no idle line
const noIdle = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, task: 1, ts: 1000, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, task: 1, ts: 1500, t: "settle", taskMs: 500, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
	line({ ...base, task: 2, ts: 1500, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, task: 2, ts: 2000, t: "settle", taskMs: 500, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const noIdleMd = buildDigest(aggregate(noIdle.events, {}, noIdle.integrity));
check("no idle line when tasks are back-to-back (K)", !noIdleMd.includes("session idle"), true);


// ---- 2e. cost line states three things, and never lies about the third (B) ----
// The digest must not claim "the endpoints reported no usage cost" when the log carries a
// per-turn cost estimate object, and it must not surface the estimated amount either.
const costLog = (usage) => {
	const p = parseLogDetailed(
		[
			line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
			line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
			line({ ...base, ts: 1200, t: "turn", phase: "start", turn: 0, model: "m" }),
			line({
				...base,
				ts: 1300,
				t: "turn",
				phase: "end",
				turn: 0,
				durMs: 1000,
				outcome: "ok",
				...(usage === undefined ? {} : { usage }),
			}),
			line({ ...base, ts: 1400, t: "settle", taskMs: 400, aborted: false, turns: 1, tools: 0, tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 } }),
		].join("\n")
	);
	return buildDigest(aggregate(p.events, {}, p.integrity));
};

const estimateMd = costLog({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { input: 0.01, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.05, totalFromProvider: false } });
check("an object cost is admitted as present (B)", estimateMd.includes("- cost: not shown — the log carries per-turn cost estimates"), true);
check("an object cost is NOT called unrecorded (B)", !estimateMd.includes("the endpoints seen reported no usage cost"), true);
check("the estimated amount never reaches the digest (B)", !estimateMd.includes("0.05"), true);

const absentMd = costLog(undefined);
check("no cost row still says not recorded (B)", absentMd.includes("- cost: not recorded — the endpoints seen reported no usage cost"), true);
check("a zero-only cost row is also not surfaced (B)", costLog({ input: 100, output: 50, cost: 0 }).includes("cost: not recorded"), true);

const reportedMd = costLog({ input: 100, output: 50, cost: 0.25 });
check("a host-reported numeric cost is still summed (B)", reportedMd.includes("- cost ≈ 0.2500 (sum of reported per-turn usage)"), true);


// ---- 2f. the tools rollup admits that it counts tasks the table omits (A①b) ----
// One settled task and one killed task: the killed task's calls appear in `## tools` but its
// row is absent from `## tasks` by design, so without a stated gap the two counts just disagree.
const orphaned = parseLogDetailed([
	line({ ...base, task: 1, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, task: 1, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, task: 1, ts: 1200, t: "tool", phase: "start", id: "t1", name: "read" }),
	line({ ...base, task: 1, ts: 1300, t: "tool", phase: "end", id: "t1", name: "read", durMs: 100 }),
	line({ ...base, task: 1, ts: 1400, t: "settle", taskMs: 400, aborted: false, turns: 1, tools: 1, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 } }),
	// second prompt never settles; it carries two calls the tasks table will not show
	line({ ...base, task: 2, ts: 9000, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, task: 2, ts: 9100, t: "tool", phase: "start", id: "t2", name: "bash" }),
	line({ ...base, task: 2, ts: 9200, t: "tool", phase: "end", id: "t2", name: "bash", durMs: 200 }),
	line({ ...base, task: 2, ts: 9300, t: "tool", phase: "start", id: "t3", name: "bash" }),
	line({ ...base, task: 2, ts: 9400, t: "tool", phase: "end", id: "t3", name: "bash", durMs: 300 }),
].join("\n"));
const orphanedMd = buildDigest(aggregate(orphaned.events, {}, orphaned.integrity));
check("tools section states the unsettled gap (A①b)", orphanedMd.includes("2 of these calls sit in a task with no settle"), true);
check("the gap is stated as unknown, not zero (A①b)", /no settle[\s\S]*unknown, not zero/.test(orphanedMd), true);
check("unsettled task stays out of the tasks table (A①b)", !/\| 2 \|/.test(orphanedMd.split("## tools")[0]), true);
check("a fully settled session prints no gap note (A①b)", !failingMd.includes("sit in"), true);


// ---- 2g. aborted turns are failed turns and must not vanish (J①) ----
// pi writes the same turn.end.error diagnostic on an abort as on an endpoint failure; a session
// whose only failure was an abort used to print `- none recorded`.
const turn = (pid, ts, extra) => line({ ...base, pid, ts, t: "turn", phase: "end", durMs: 40000, provider: "p", ...extra });
const abortedOnly = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	turn(1, 1200, { turn: 0, outcome: "aborted", stopReason: "aborted", error: { class: "failed", message: "Request was aborted" } }),
	line({ ...base, ts: 1300, t: "settle", taskMs: 40000, aborted: true, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const abortedOnlyMd = buildDigest(aggregate(abortedOnly.events, {}, abortedOnly.integrity));
check("an abort counts as a failed turn (J①)", abortedOnlyMd.includes("- error turns: 1/1 (100% of turns) · 40s wall time · 0 error, 1 aborted"), true);
check("an abort-only session is not clean (J①)", !abortedOnlyMd.includes("- none recorded"), true);
check("the abort cause surfaces when nothing else did (J①)", abortedOnlyMd.includes("cause: failed: Request was aborted"), true);

const mixedFails = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	turn(1, 1200, { turn: 0, outcome: "error", stopReason: "error", error: { class: "timeout", message: "request timed out" } }),
	// the abort lands later in the log: it must not push the useful endpoint cause off the line
	turn(1, 1300, { turn: 1, outcome: "aborted", stopReason: "aborted", error: { class: "failed", message: "Request was aborted" } }),
	line({ ...base, ts: 1400, t: "settle", taskMs: 80000, aborted: false, turns: 2, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const mixedMd = buildDigest(aggregate(mixedFails.events, {}, mixedFails.integrity));
check("both failure kinds are counted together (J①)", mixedMd.includes("- error turns: 2/2 (100% of turns) · 1m20s wall time · 1 error, 1 aborted"), true);
check("wall time includes the aborted turn (J①)", mixedMd.includes("- error turns: 2 (1 error, 1 aborted) · 1m20s total ·"), true);
check("both failure kinds are listed, none overwritten (J①)", mixedMd.includes("causes: 1× timeout: request timed out, 1× failed: Request was aborted"), true);
check("the tasks table splits the two kinds (J①)", mixedMd.includes("| 2 (1 err, 1 abort) |"), true);


// ---- 2h. every distinct failure cause survives, with counts (J②) ----
// A single cause slot was overwritten by each new error row, so the earlier failure vanished
// (055: `terminated: read ECONNRESET` lost behind `Connection error.: AggregateError`).
const causeCase = (turns) => {
	const rows = [line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }), line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" })];
	turns.forEach((t, i) => rows.push(line({ ...base, ts: 1200 + i * 100, t: "turn", phase: "end", turn: i, durMs: 1000, outcome: t.outcome, stopReason: t.outcome, error: { class: t.class, message: t.message } })));
	rows.push(line({ ...base, ts: 9000, t: "settle", taskMs: 8000, aborted: false, turns: turns.length, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }));
	const p = parseLogDetailed(rows.join("\n"));
	return buildDigest(aggregate(p.events, {}, p.integrity));
};
const fail = (i, message, outcome = "error", class_ = "error") => ({ turn: i, outcome, message, class: class_ });

const twice = causeCase([fail(0, "request timed out"), fail(1, "request timed out")]);
check("a repeated cause is counted, not duplicated (J②)", twice.includes("- error turns: 2 · 2s total · cause: error: request timed out (2×)"), true);

const thrice = causeCase([fail(0, "Aaa"), fail(1, "Bbb"), fail(2, "Ccc")]);
check("three distinct causes are all listed (J②)", thrice.includes("causes: 1× error: Aaa, 1× error: Bbb, 1× error: Ccc"), true);

const four = causeCase([fail(0, "Aaa"), fail(1, "Bbb"), fail(2, "Ccc"), fail(3, "Ddd")]);
check("a long cause list is capped with a stated remainder (J②)", four.includes("+1 more"), true);
check("the cap does not claim the dropped ones away (J②)", four.includes("error turns: 4"), true);

const abortFirst = causeCase([{ turn: 0, outcome: "aborted", message: "Request was aborted", class: "failed" }, { turn: 1, outcome: "error", message: "request timed out", class: "timeout" }]);
check("a real failure leads the list even when it came later (J②)", abortFirst.includes("causes: 1× timeout: request timed out, 1× failed: Request was aborted"), true);


// a failed turn that carries no diagnostic must still be accounted for, not silently missing
const noDiagRows = [
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, ts: 1200, t: "turn", phase: "end", turn: 0, durMs: 1000, outcome: "error", stopReason: "error", error: { class: "error", message: "boom" } }),
	line({ ...base, ts: 1300, t: "turn", phase: "end", turn: 1, durMs: 1000, outcome: "error", stopReason: "error" }),
	line({ ...base, ts: 9000, t: "settle", taskMs: 8000, aborted: false, turns: 2, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
];
const np = parseLogDetailed(noDiagRows.join("\n"));
const noDiagMd = buildDigest(aggregate(np.events, {}, np.integrity));
check("a failed turn with no diagnostic is counted but flagged (J②)", noDiagMd.includes("cause: error: boom, 1 without a recorded cause"), true);


// ---- 2i. a gap that holds an unsettled task's activity is not proven idle (I+) ----
const busyGap = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, task: 1, ts: 1000, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, task: 1, ts: 1500, t: "settle", taskMs: 500, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
	// task 2 starts inside the waiting window and never settles (killed / still open)
	line({ ...base, task: 2, ts: 5000, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, task: 2, ts: 5300, t: "turn", phase: "end", turn: 0, durMs: 300, outcome: "ok" }),
	line({ ...base, task: 3, ts: 10000, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, task: 3, ts: 10500, t: "settle", taskMs: 500, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const busyGapMd = buildDigest(aggregate(busyGap.events, {}, busyGap.integrity));
check("the measured idle number does not drift (I+)", busyGapMd.includes("- session idle: 8.5s across 1 gap between settled tasks (max 8.5s)"), true);
check("busy content inside the gap is stated, not asserted idle (I+)", busyGapMd.includes("one gap contains activity of a task with no settle (≈300ms)"), true);
check("the line no longer claims not working when it holds work (I+)", !/session idle[^\n]*not working/.test(busyGapMd), true);
check("a genuinely empty gap keeps the old wording (I+)", idledMd.includes("the agent had finished and waited for the next instruction, not working"), true);


// ---- 2j. the header names the session file, without leaking the username (D13) ----
const headerCase = (sessionFile) => {
	const rows = [
		{ ...base, ts: 1000, t: "session", model: "m", provider: "p", ...(sessionFile === undefined ? {} : { sessionFile }) },
		{ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" },
		{ ...base, ts: 1200, t: "settle", taskMs: 200, aborted: false, turns: 0, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	];
	const p = parseLogDetailed(rows.map((r) => JSON.stringify(r)).join("\n"));
	return buildDigest(aggregate(p.events, {}, p.integrity));
};
const home = homedir().replace(/[\\/]+$/, "");
const underHome = headerCase(home + "\\.pi\\agent\\sessions\\abc.jsonl");
check("a home-relative session file is collapsed to ~ (D13)", underHome.includes("- session file: ~/.pi/agent/sessions/abc.jsonl"), true);
// Scope note: this pins only that the home prefix is gone from that line. It is not a username
// guarantee — the header prints `cwd` as recorded, and pi encodes the workspace path into the
// session directory name, so an account name can still appear elsewhere in the digest.
const sfLine = (underHome.split("\n").find((l) => l.startsWith("- session file:")) || "").trim();
check("the session file line drops the home prefix (D13)", !sfLine.includes(home), true);
check("the session file line is tilde-rooted (D13)", sfLine.startsWith("- session file: ~/"), true);
const elsewhere = headerCase("/var/lib/pi/sessions/xyz.jsonl");
check("a path outside home is printed as recorded (D13)", elsewhere.includes("- session file: /var/lib/pi/sessions/xyz.jsonl"), true);
check("no session file row means no header line (D13)", !headerCase(undefined).includes("- session file"), true);


// ---- 2k. a declared boundary that never worked is visible (F: 066-2 / 067-1) ----
const ckptRows = [
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, ts: 1150, t: "checkpoint", op: "create", itemId: 1, signal: { kind: "tool", value: "edit" }, fallback: 3 }),
	line({ ...base, ts: 1160, t: "checkpoint", op: "create", itemId: 2, signal: { kind: "command", value: "pytest -q" }, fallback: 3 }),
	line({ ...base, ts: 1200, t: "checkpoint", op: "fire", itemId: 1, trigger: "signal", rounds: 1, elapsedMs: 100 }),
	line({ ...base, ts: 1300, t: "checkpoint", op: "deactivate", itemId: 2 }),
	line({ ...base, ts: 1400, t: "settle", taskMs: 400, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
];
const cp = parseLogDetailed(ckptRows.join("\n"));
const ckptMd = buildDigest(aggregate(cp.events, {}, cp.integrity));
check("unreached boundary declarations are counted (066-2)", ckptMd.includes("signals 2 declared (tool 1, command 1), 1 reached"), true);
check("a deactivated watch that never fired is named (067-1)", ckptMd.includes("1 deactivated without firing"), true);
check("the existing checkpoint prefix is unchanged (F)", /- checkpoints: 2 created, 0 re-armed, 1 deactivated; fired 1 \(signal 1, turns 0\), responded 0, ignored 1/.test(ckptMd), true);

// every declared signal reached its edge → no extra note, the line stays as quiet as before
const ckptAllHit = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, ts: 1150, t: "checkpoint", op: "create", itemId: 1, signal: { kind: "tool", value: "edit" }, fallback: 3 }),
	line({ ...base, ts: 1200, t: "checkpoint", op: "fire", itemId: 1, trigger: "signal", rounds: 1, elapsedMs: 100 }),
	line({ ...base, ts: 1400, t: "settle", taskMs: 400, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const ckptAllMd = buildDigest(aggregate(ckptAllHit.events, {}, ckptAllHit.integrity));
check("a fully working declaration adds no note (F)", !ckptAllMd.includes("declared"), true);


// ---- 2l. one event, one line: restart ↔ model switch ↔ providers (L) ----
const linked = parseLogDetailed([
	line({ ...base, pid: 1, ts: 1000, t: "session", model: "alpha", provider: "provA" }),
	line({ ...base, pid: 1, ts: 1100, t: "prompt", chars: 5, model: "alpha" }),
	line({ ...base, pid: 1, ts: 1200, t: "turn", phase: "start", turn: 0, model: "alpha" }),
	line({ ...base, pid: 1, ts: 1300, t: "turn", phase: "end", turn: 0, durMs: 100, outcome: "ok", provider: "provA" }),
	line({ ...base, pid: 1, ts: 1400, t: "settle", taskMs: 400, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
	// a restart after a long gap, then the model (and endpoint) changes just after resuming
	line({ ...base, pid: 2, ts: 200000, t: "session", reason: "resume", model: "alpha", provider: "provA" }),
	line({ ...base, pid: 2, ts: 201000, t: "turn", phase: "start", turn: 0, model: "beta" }),
	line({ ...base, pid: 2, ts: 202000, t: "turn", phase: "end", turn: 0, durMs: 1000, outcome: "ok", provider: "provB" }),
	line({ ...base, pid: 2, ts: 203000, t: "settle", taskMs: 3000, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const linkedMd = buildDigest(aggregate(linked.events, {}, linked.integrity));
check("the restart line names the switch that followed it (L)", linkedMd.includes("model → beta just after the restart"), true);
check("switch times are shown so events can be joined (L)", /- model switches: alpha → beta \(at \d\d:\d\d:\d\dZ\)/.test(linkedMd), true);
check("a second endpoint surfaces in the header (057-C13)", linkedMd.includes("- providers: provA → provB"), true);
check("a single-provider session prints no providers line (057-C13)", !busyMd.includes("- providers:"), true);
check("a session with no switch gets no restart tail (L)", !idledMd.includes("just after the restart"), true);


// ---- 2m. context size is measured, and never as a share of the window (058-1) ----
const ctxCase = (withCompact) => {
	const rows = [
		line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
		line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
		line({ ...base, ts: 1200, t: "turn", phase: "end", turn: 0, durMs: 500, outcome: "ok", usage: { input: 1200, cacheRead: 30000, cacheWrite: 0, output: 300 } }),
		line({ ...base, ts: 1300, t: "turn", phase: "end", turn: 1, durMs: 500, outcome: "ok", usage: { input: 4000, cacheRead: 92000, cacheWrite: 0, output: 120 } }),
	];
	if (withCompact) rows.push(line({ ...base, ts: 1350, t: "compact", reason: "auto" }));
	rows.push(line({ ...base, ts: 1400, t: "settle", taskMs: 1000, aborted: false, turns: 2, tools: 0, tokens: { input: 5200, output: 420, cacheRead: 122000, cacheWrite: 0, total: 127620 } }));
	const p = parseLogDetailed(rows.join("\n"));
	return buildDigest(aggregate(p.events, {}, p.integrity));
};
const ctxMd = ctxCase(false);
check("context section reports what was sent (058-1)", ctxMd.includes("- prompt sent: first 31.2k → last 96.0k over 2 turns"), true);
check("the peak names its turn (058-1)", /- peak: 96\.0k \(task 1 · turn 1 · \d\d:\d\d:\d\dZ\)/.test(ctxMd), true);
check("no share-of-window figure is invented (058-1)", !/%\s*(of|used|window)/i.test(ctxMd.split("## context size")[1] ?? ""), true);
check("the section states its own limit (058-1)", ctxMd.includes("window limit is not recorded in the log"), true);
check("no compaction means no compaction line", !ctxMd.includes("compaction ran at"), true);
const ctxCmp = ctxCase(true);
check("compaction is shown against the curve (058-1)", /- compaction ran at: \d\d:\d\d:\d\dZ/.test(ctxCmp), true);
const noUsage = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, ts: 1200, t: "turn", phase: "end", turn: 0, durMs: 500, outcome: "ok" }),
	line({ ...base, ts: 1300, t: "settle", taskMs: 300, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const ctxNone = buildDigest(aggregate(noUsage.events, {}, noUsage.integrity));
check("a session with no usage rows prints no context section (058-1)", !ctxNone.includes("## context size"), true);


// ---- 2n. attribution gets its honest denominator (062-7 / 065-6 / 067-7) ----
const attrCase = (withEarlyCalls) => {
	const rows = [
		line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
		line({ ...base, ts: 1050, t: "prompt", chars: 5, model: "m" }),
	];
	// calls before any list exists: they cannot carry an item, and must not dilute the rate silently
	if (withEarlyCalls) {
		rows.push(line({ ...base, ts: 1060, t: "tool", phase: "start", id: "e1", name: "read" }));
		rows.push(line({ ...base, ts: 1070, t: "tool", phase: "end", id: "e1", name: "read", durMs: 10 }));
		rows.push(line({ ...base, ts: 1080, t: "tool", phase: "start", id: "e2", name: "bash" }));
		rows.push(line({ ...base, ts: 1090, t: "tool", phase: "end", id: "e2", name: "bash", durMs: 10 }));
	}
	rows.push(line({ ...base, ts: 1100, t: "todo", items: [{ id: 1, status: "in_progress", text: "step" }] }));
	rows.push(line({ ...base, ts: 1150, t: "tool", phase: "start", id: "a1", name: "edit", item: 1 }));
	rows.push(line({ ...base, ts: 1160, t: "tool", phase: "end", id: "a1", name: "edit", durMs: 10, item: 1 }));
	rows.push(line({ ...base, ts: 1170, t: "tool", phase: "start", id: "a2", name: "read" }));
	rows.push(line({ ...base, ts: 1180, t: "tool", phase: "end", id: "a2", name: "read", durMs: 10 }));
	rows.push(line({ ...base, ts: 1300, t: "settle", taskMs: 200, aborted: false, turns: 1, tools: 3, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }));
	const p = parseLogDetailed(rows.join("\n"));
	return buildDigest(aggregate(p.events, {}, p.integrity));
};
const attrSplit = attrCase(true);
check("overall rate is still stated (062-7)", attrSplit.includes("- item attribution: 1/4 calls carry an item (25%)"), true);
check("the restricted rate is added when calls predate any list (062-7)", attrSplit.includes("after the first list: 1/2 (50%)"), true);
const attrClean = attrCase(false);
check("no clause when every call follows a list (062-7)", !attrClean.includes("after the first list"), true);
check("and the overall rate then already equals the honest one (062-7)", attrClean.includes("- item attribution: 1/2 calls carry an item (50%)"), true);


// ---- 2o. turn time and tool time are separate columns (toolMs family) ----
const tmRows = [
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, ts: 1200, t: "turn", phase: "start", turn: 0, model: "m" }),
	line({ ...base, ts: 1300, t: "tool", phase: "start", id: "k1", name: "bash" }),
	line({ ...base, ts: 1400, t: "tool", phase: "end", id: "k1", name: "bash", durMs: 30000, isError: false }),
	line({ ...base, ts: 1500, t: "tool", phase: "start", id: "k2", name: "read" }),
	line({ ...base, ts: 1600, t: "tool", phase: "end", id: "k2", name: "read", durMs: 20000, isError: false }),
	line({ ...base, ts: 1700, t: "turn", phase: "end", turn: 0, durMs: 400000, outcome: "ok", usage: { input: 1000, output: 800 } }),
	line({ ...base, ts: 1800, t: "settle", taskMs: 700, aborted: false, turns: 1, tools: 2, tokens: { input: 1000, output: 800, cacheRead: 0, cacheWrite: 0, total: 1800 } }),
];
const tmp2 = parseLogDetailed(tmRows.join("\n"));
const tmMd = buildDigest(aggregate(tmp2.events, {}, tmp2.integrity));
check("tool time column sums tool durMs with the call count (toolMs)", tmMd.includes("| 50s (2) |"), true);
check("turn time stays its own column (toolMs)", tmMd.includes("| 6m40s | 50s (2) |"), true);
check("output rate is derived from turn time (toolMs)", tmMd.includes("| 2.0 |"), true);
check("the table header names both columns (toolMs)", tmMd.includes("| turn time | tool time (calls) | tokens | out tok/s |"), true);

// a task with no turn.end rows has no rate: the cell is a dash, never a fabricated 0
const tmNoTurn = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session", model: "m", provider: "p" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5, model: "m" }),
	line({ ...base, ts: 1200, t: "tool", phase: "start", id: "z1", name: "bash" }),
	line({ ...base, ts: 1300, t: "tool", phase: "end", id: "z1", name: "bash", durMs: 5000, isError: false }),
	line({ ...base, ts: 1400, t: "settle", taskMs: 600, aborted: false, turns: 0, tools: 1, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const tmNoTurnMd = buildDigest(aggregate(tmNoTurn.events, {}, tmNoTurn.integrity));
check("a task without turn rows shows dashes, not a zero rate (toolMs)", tmNoTurnMd.includes("| — | 5s (1) | 0 | — | ok |"), true);


// ---- 3. response accounting: fire after the last todo row is ignored ----
const ignoredOnly = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5 }),
	line({ ...base, ts: 1200, t: "todo", items: [{ id: 1, status: "in_progress", elapsedMs: 0 }] }),
	line({ ...base, ts: 1300, t: "checkpoint", op: "fire", itemId: 1, trigger: "fallback", rounds: 3 }),
].join("\n"));
const ignoredMd = buildDigest(aggregate(ignoredOnly.events, {}, ignoredOnly.integrity));
check("fire with no later todo row is ignored", ignoredMd.includes("fired 1 (signal 0, turns 1), responded 0, ignored 1"), true);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
