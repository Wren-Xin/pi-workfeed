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
	// checkpoint lifecycle: create → fire → todo row (responded) → fire (ignored)
	line({ ...base, pid: 2, ts: 2000, t: "checkpoint", op: "create", itemId: 1, signal: { kind: "tool", value: "edit" }, fallback: 3 }),
	line({ ...base, pid: 2, ts: 2100, t: "checkpoint", op: "fire", itemId: 1, trigger: "fallback", rounds: 3 }),
	line({ ...base, pid: 2, ts: 2200, t: "todo", items: [{ id: 1, status: "in_progress", elapsedMs: 0 }] }),
	line({ ...base, pid: 2, ts: 2300, t: "checkpoint", op: "fire", itemId: 1, trigger: "fallback", rounds: 3 }),
	// a completion that failed to persist
	line({ ...base, pid: 2, ts: 2400, t: "evidence_failed", item: 1, reason: "EACCES: log file is read-only" }),
	line({ ...base, pid: 2, ts: 2500, t: "settle", taskMs: 1500, aborted: false, turns: 2, tools: 4, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
].join("\n"));
const busyMd = buildDigest(aggregate(busy.events, {}, busy.integrity));

check("error turns line", busyMd.includes("- error turns: 1/2 (50% of turns) · 30s wall time"), true);
check("model switch line", busyMd.includes("- model switches: m1 → m2"), true);
check("multiple writers line", busyMd.includes("- multiple writers: pids [1, 2]".replace("[", "").replace("]", "") ) ? busyMd.includes("pids 1, 2") : busyMd.includes("pids 1, 2"), true);
check("unfinished calls line", busyMd.includes("- unfinished tool calls: 1 start line without an end"), true);
check("retry storm line", busyMd.includes("- retry storms: bash ×4"), true);
check("checkpoint accounting line", /- checkpoints: 1 created, 0 modified, 0 deactivated; fired 2 \(signal 0, fallback 2\), responded 1, ignored 1/.test(busyMd), true);
check("evidence_failed line", busyMd.includes("- completions failed to persist: 1 — last: EACCES: log file is read-only"), true);

// ---- 3. response accounting: fire after the last todo row is ignored ----
const ignoredOnly = parseLogDetailed([
	line({ ...base, ts: 1000, t: "session" }),
	line({ ...base, ts: 1100, t: "prompt", chars: 5 }),
	line({ ...base, ts: 1200, t: "todo", items: [{ id: 1, status: "in_progress", elapsedMs: 0 }] }),
	line({ ...base, ts: 1300, t: "checkpoint", op: "fire", itemId: 1, trigger: "fallback", rounds: 3 }),
].join("\n"));
const ignoredMd = buildDigest(aggregate(ignoredOnly.events, {}, ignoredOnly.integrity));
check("fire with no later todo row is ignored", ignoredMd.includes("fired 1 (signal 0, fallback 1), responded 0, ignored 1"), true);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
