#!/usr/bin/env node
/**
 * Invariants matrix (feedback item N). One row per guarantee the tool's own description
 * makes, each asserted against the REAL API — so a documented "never X" that stops being
 * enforced turns this red instead of living only in prose. This is exactly the drift the
 * 12-19 reports kept hitting (e.g. "completed is terminal, never via update" while update
 * quietly finished items). It does not add enforcement; it binds the promise to the test.
 *
 *   node --experimental-strip-types test/invariants-matrix.test.mjs
 *
 * Both extensions load in one process so the todo tool's completes reach a bound sink and
 * the checkpoint lifecycle rows actually land in the journal (matrix rows I-11/I-12 read it).
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";
import { parseLogDetailed, aggregate } from "../extensions/journal/replay.ts";
import { buildDigest } from "../extensions/journal/digest.ts";

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, "..", "extensions");
register("./stubs/pi-loader.mjs", import.meta.url);

const logRoot = mkdtempSync(join(tmpdir(), "wf-matrix-"));
process.env.PI_WORKFEED_DIR = logRoot;
process.env.PI_WORKFEED_CONTENT = "1";

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
};
const has = (name, hay, needle) => {
	const ok = String(hay).includes(needle);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${ok ? "found" : "missing"} ${JSON.stringify(needle)}`);
};

// ---- one host process, both extensions sharing the sink (mirrors a real pi run) ----
const handlers = new Map();
const bus = new Map();
const pi = {
	on(n, f) {
		if (!handlers.has(n)) handlers.set(n, []);
		handlers.get(n).push(f);
	},
	tools: [],
	commands: [],
	entries: [],
	registerTool(d) {
		this.tools.push(d);
	},
	registerCommand(d) {
		this.commands.push(d);
	},
	appendEntry(t, d) {
		this.entries.push({ t, d });
	},
	events: { on(n, f) { bus.set(n, f); }, emit(n, d) { bus.get(n)?.(d); } },
};
const ctx = {
	hasUI: false,
	cwd: "D:\\demo",
	model: { id: "q", provider: "local" },
	sessionManager: { getSessionId: () => "sid-matrix", getBranch: () => [], getEntries: () => [], getSessionFile: () => "x.jsonl" },
	ui: { setStatus() {}, notify() {} },
};

const journalMod = await import(pathToFileURL(join(ext, "journal", "index.ts")).href);
const todoMod = await import(pathToFileURL(join(ext, "todo", "index.ts")).href);
journalMod.default(pi);
todoMod.default(pi);
const fire = async (name, event) => {
	for (const f of handlers.get(name) ?? []) await f(event, ctx);
};
await fire("session_start", { reason: "startup" });

const todo = pi.tools.find((t) => t.name === "workfeed_todo");
// 0.4: action=write refuses a tracked item that lacks a full checkpoint. Most matrix rows are
// about other guarantees, so stamp a default checkpoint onto items that omit one. Rows that
// exercise checkpoints on purpose (I-13..I-16) declare their own; the stamp only fills gaps.
const fillCp = (a) =>
	a.action !== "write" || !Array.isArray(a.todos)
		? a
		: {
				...a,
				todos: a.todos.map((t) => {
					if ((t.status ?? "pending") === "completed") return t;
					const cp = t.checkpoint || {};
					return { ...t, checkpoint: { ...(cp.signal ? {} : { signal: { kind: "tool", value: "edit" } }), ...cp, ...(cp.fallback == null && cp.afterMs == null ? { fallback: 3 } : {}) } };
				}),
			};
const run = (args) => todo.execute("c", fillCp(args), undefined, undefined, ctx);
const statusOf = (res, id) => res.details.todos.find((t) => t.id === id)?.status;
const idOf = (res, text) => res.details.todos.find((t) => t.text === text)?.id;
const reset = async () => run({ action: "clear" });

// I-1: "action=update moves items between pending and in_progress but cannot finish one."
await reset();
let r = await run({ action: "write", todos: [{ text: "open", status: "pending" }] });
const oid = idOf(r, "open");
r = await run({ action: "update", updates: [{ id: oid, status: "completed" }] });
check("I-1 update cannot finish an item (refused)", r.details.refusedCompletedIds, [oid]);
check("I-1 the item stays open", statusOf(r, oid), "pending");

// I-2 / I-3: "Completed items are terminal" + idempotent completion (no second evidence).
await reset();
r = await run({ action: "write", todos: [{ text: "fin", status: "in_progress" }] });
const fid = idOf(r, "fin");
await run({ action: "complete", id: fid, evidence: { text: "npm test green", exitCode: 0 } });
r = await run({ action: "update", updates: [{ id: fid, status: "pending" }] });
check("I-2 completed cannot be reopened via update (locked)", r.details.lockedIds, [fid]);
check("I-2 status stays completed", statusOf(r, fid), "completed");
r = await run({ action: "complete", id: fid, evidence: { text: "again" } });
has("I-3 re-complete is a harmless no-op", r.content[0].text, "already completed");

// I-4: "ids are never reused inside a session" (survives a clear).
const preMax = Math.max(0, ...(await run({ action: "list" })).details.todos.map((t) => t.id));
await reset();
r = await run({ action: "write", todos: [{ text: "fresh", status: "pending" }] });
check("I-4 a post-clear item's id exceeds the pre-clear max", idOf(r, "fresh") > preMax, true);

// I-5: an empty list is rejected, not silently accepted.
r = await run({ action: "write", todos: [] });
check("I-5 empty write rejected", r.details.error, "empty todos");

// I-6 / I-7: runtime arg errors name the field and echo what was received (F, 0.3.2).
r = await run({ action: "complete" });
has("I-6 complete-with-no-id names the action", r.content[0].text, "action=complete");
has("I-6 complete-with-no-id echoes received", r.content[0].text, "received:");
r = await run({ action: "update" });
has("I-7 update-with-no-updates names the field", r.content[0].text, "updates");
has("I-7 update-with-no-updates echoes received", r.content[0].text, "received:");

// I-8 / I-9: auto-advance keeps attribution; auto_next:false suppresses it.
await reset();
r = await run({ action: "write", todos: [{ text: "a1", status: "in_progress" }, { text: "a2", status: "pending" }] });
const a1 = idOf(r, "a1");
const a2 = idOf(r, "a2");
r = await run({ action: "complete", id: a1 });
check("I-8 completing the last active advances next pending", r.details.advancedTo, a2);
await reset();
r = await run({ action: "write", todos: [{ text: "b1", status: "in_progress" }, { text: "b2", status: "pending" }] });
const b1 = idOf(r, "b1");
r = await run({ action: "complete", id: b1, auto_next: false });
check("I-9 auto_next:false does not advance", r.details.advancedTo, undefined);

// I-10: a pending -> complete is flagged unattributed, not a silent 0s.
await reset();
r = await run({ action: "write", todos: [{ text: "p", status: "pending" }] });
const pid = idOf(r, "p");
r = await run({ action: "complete", id: pid });
check("I-10 pending completion flagged unattributed", r.details.unattributedIds, [pid]);

// I-11 / I-12: mandatory checkpoints are mandatory in the WIRE too — a create row on write,
// a deactivate row once the item retires (complete/clear/drop). Guards the promise that the
// log records the checkpoint lifecycle, not just the tool result.
const jsonl = (() => {
	for (const d of readdirSync(logRoot)) {
		const dir = join(logRoot, d);
		for (const f of readdirSync(dir)) if (f.endsWith(".jsonl")) return readFileSync(join(dir, f), "utf8");
	}
	return "";
})();
check("I-11 checkpoint create rows reached the journal", jsonl.includes('"op":"create"'), true);
check("I-12 checkpoint deactivate row on retirement", jsonl.includes('"op":"deactivate"'), true);

// ---- recording layer (journal): promises the wire itself must keep ----
const jlines = jsonl.split("\n").filter(Boolean).map((l) => JSON.parse(l));
check(
	"J-1 every line carries the envelope (v/ts/sid/task/t)",
	jlines.every((l) => Number.isInteger(l.v) && typeof l.ts === "number" && typeof l.sid === "string" && l.sid !== "" && Number.isInteger(l.task) && typeof l.t === "string"),
	true,
);
// v3 added `pid` (writer attribution); v2 evidence lines legitimately predate it and must not be required to carry it.
check("J-2 every v3 line carries pid", jlines.filter((l) => l.v === 3).every((l) => Number.isInteger(l.pid)), true);
const evForFid = jlines.filter((l) => l.t === "evidence" && l.item === fid);
check("J-3 completing with evidence wrote one evidence row for that work item", evForFid.length, 1);
check("J-4 re-complete appended no second package (evidence idempotent)", jlines.filter((l) => l.t === "evidence").length, evForFid.length);
// J-5: a torn final line is reported by replay, not dropped — the digest promises "damage never silent".
// (The evidence_failed path — a completion that could not persist — is forced to a read-only log dir and
//  covered end-to-end by test/evidence-write.test.mjs; not duplicated here.)
const torn = parseLogDetailed('{"v":3,"ts":1,"sid":"x","task":0,"t":"session","pid":1,"reason":"startup"}\n{"v":3,"ts":2,"si');
check("J-5 an interrupted final line is flagged tornTail, not skipped", torn.integrity.tornTail, 2);

// ---- A4 read-only digest projections (transitions / per-item files) ----
// These bind the 0.4 projection promises against synthetic streams: the digest shows only
// what the todo/tool rows already carry. The A4-a fold never touches the wire.
const a4ev = [
	{ v: 3, ts: 1, sid: "a4", task: 1, t: "session", pid: 1, cwd: "/repo" },
	{ v: 3, ts: 2, sid: "a4", task: 1, t: "todo", rev: 1, pid: 1, items: [{ id: 42, status: "in_progress", elapsedMs: 0, text: "a" }, { id: 43, status: "pending", elapsedMs: 0, text: "b" }] },
	{ v: 3, ts: 3, sid: "a4", task: 1, t: "todo", rev: 2, pid: 1, items: [{ id: 42, status: "completed", elapsedMs: 500, text: "a" }] },
	{ v: 3, ts: 4, sid: "a4", task: 1, t: "todo", rev: 3, pid: 1, items: [] }, // both vanish: 42 completed→ skip, 43 already dropped → skip
];
const a4tr = aggregate(a4ev, { cwd: "/repo" }, undefined).transitions ?? [];
check("J-6 (A4-a) moves folded incl abandoned-pending drop (exactly 3)", a4tr.length, 3);
check("J-6 (A4-a) a completed item cleared from the list is NOT folded to dropped", a4tr.some((t) => t.id === 42 && t.to === "dropped"), false);
check("J-6 (A4-a) an unfinished pending item cleared folds pending → dropped", a4tr.some((t) => t.id === 43 && t.from === "pending" && t.to === "dropped"), true);
check("J-6 (A4-a) the 42 entry+completion moves are both recorded", a4tr.filter((t) => t.id === 42).map((t) => t.to), ["in_progress", "completed"]);

const a4bev = [
	{ v: 3, ts: 1, sid: "a4b", task: 1, t: "session", pid: 1, cwd: "/repo" },
	{ v: 3, ts: 2, sid: "a4b", task: 1, item: 5, t: "todo", rev: 1, pid: 1, items: [{ id: 5, status: "in_progress", elapsedMs: 0, text: "x" }] },
	{ v: 3, ts: 3, sid: "a4b", task: 1, item: 5, t: "tool", phase: "start", id: "r1", name: "read", pid: 1, args: { path: "/repo/src/a.ts" } },
	{ v: 3, ts: 4, sid: "a4b", task: 1, item: 5, t: "tool", phase: "start", id: "r2", name: "read", pid: 1, args: { path: "/repo/src/a.ts" } },
	{ v: 3, ts: 5, sid: "a4b", task: 1, item: 5, t: "tool", phase: "start", id: "w1", name: "edit", pid: 1, args: { path: "/repo/src/a.ts" } },
	{ v: 3, ts: 6, sid: "a4b", task: 1, t: "tool", phase: "start", id: "g1", name: "grep", pid: 1, args: { path: "/repo/src" } }, // no item → unattributed
	{ v: 3, ts: 7, sid: "a4b", task: 1, t: "tool", phase: "start", id: "b1", name: "bash", pid: 1, args: { command: "ls src" } }, // not a file tool
];
const a4bagg = aggregate(a4bev, { cwd: "/repo" }, undefined);
const a4bmd = buildDigest(a4bagg);
const f5 = a4bagg.filesByItem?.find((f) => f.item === 5);
check("J-7 (A4-b) item 5 folds one distinct write path", f5?.writes.length, 1);
check("J-7 (A4-b) a repeat read on one path folds to count 2", f5?.reads.find((r) => r.path === "/repo/src/a.ts")?.count, 2);
check("J-7 (A4-b) writeCalls/readCalls count every call incl repeats", f5 ? [f5.writeCalls, f5.readCalls] : null, [1, 2]);
const filesUn = a4bagg.filesByItem?.find((f) => f.item === 0);
check("J-7 (A4-b) a grep with no item attribution lands in the unattributed bucket", filesUn?.readCalls, 1);
check("J-7 (A4-b) a bash call never becomes a file entry", a4bagg.filesByItem?.some((f) => [...f.reads, ...f.writes].some((p) => /command|ls src/.test(p.path))), false);
check("J-7 (A4-b) the cwd prefix is stripped in the rendered path", a4bmd.includes("~src/a.ts×2"), true);
check("J-7 (A4-b) files section is rendered", a4bmd.includes("## files by item"), true);

// J-7b: a failed write is demoted to `!path`, not counted as a change; an unfinished one stays
// listed because its outcome is unproven rather than failed.
const a4d = [
	{ v: 3, ts: 1, sid: "a4d", task: 1, t: "session", pid: 1, cwd: "/repo" },
	{ v: 3, ts: 2, sid: "a4d", task: 1, item: 9, t: "todo", rev: 1, pid: 1, items: [{ id: 9, status: "in_progress", elapsedMs: 0, text: "z" }] },
	{ v: 3, ts: 3, sid: "a4d", task: 1, item: 9, t: "tool", phase: "start", id: "f1", name: "edit", pid: 1, args: { path: "/repo/src/bad.ts" } },
	{ v: 3, ts: 4, sid: "a4d", task: 1, item: 9, t: "tool", phase: "end", id: "f1", name: "edit", pid: 1, isError: true, durMs: 10 },
	{ v: 3, ts: 5, sid: "a4d", task: 1, item: 9, t: "tool", phase: "start", id: "s1", name: "write", pid: 1, args: { path: "/repo/src/good.ts" } },
	{ v: 3, ts: 6, sid: "a4d", task: 1, item: 9, t: "tool", phase: "end", id: "s1", name: "write", pid: 1, isError: false, durMs: 10 },
	{ v: 3, ts: 7, sid: "a4d", task: 1, item: 9, t: "tool", phase: "start", id: "u1", name: "edit", pid: 1, args: { path: "/repo/src/killed.ts" } }, // no end row
];
const a4dagg = aggregate(a4d, { cwd: "/repo" }, undefined);
const f9 = a4dagg.filesByItem?.find((f) => f.item === 9);
check("J-7b (A4-b) a failed write leaves the writes bucket", f9?.writes.map((w) => w.path), ["/repo/src/good.ts", "/repo/src/killed.ts"]);
check("J-7b (A4-b) the failed write lands in the failed bucket", f9?.failed.map((w) => w.path), ["/repo/src/bad.ts"]);
check("J-7b (A4-b) every write call is still counted once", [f9?.writeCalls, f9?.writes.length, f9?.failed.length], [3, 2, 1]);
const a4dmd = buildDigest(a4dagg);
check("J-7b (A4-b) the failed path renders with the ! mark", a4dmd.includes("!src/bad.ts"), true);
check("J-7b (A4-b) successful and unproven paths still render", a4dmd.includes("+src/good.ts") && a4dmd.includes("+src/killed.ts"), true);
check("J-7b (A4-b) demotion does not invent a 'not collected' remainder", !/w not collected/.test(a4dmd), true);

const a4cev = [
	{ v: 3, ts: 1, sid: "a4c", task: 1, t: "session", pid: 1, cwd: "/repo" },
	{ v: 3, ts: 2, sid: "a4c", task: 1, item: 7, t: "todo", rev: 1, pid: 1, items: [{ id: 7, status: "in_progress", elapsedMs: 0, text: "y" }] },
	{ v: 3, ts: 3, sid: "a4c", task: 1, item: 7, t: "tool", phase: "start", id: "r1", name: "read", pid: 1 }, // no args (ARGS=off)
	{ v: 3, ts: 4, sid: "a4c", task: 1, item: 7, t: "tool", phase: "start", id: "w1", name: "edit", pid: 1 }, // no args
];
const a4cagg = aggregate(a4cev, { cwd: "/repo" }, undefined);
const f7 = a4cagg.filesByItem?.find((f) => f.item === 7);
check("J-8 (A4-b) calls are counted with zero paths known", f7 ? [f7.writes.length, f7.reads.length, f7.writeCalls, f7.readCalls] : null, [0, 0, 1, 1]);
const a4cmd = buildDigest(a4cagg);
check("J-8 (A4-b) redacted args render as 'not collected', never a silent zero", a4cmd.includes("not collected 1"), true);
check("J-8 (A4-b) the item still appears (a redacted session is not 'no work')", a4cmd.includes("#7 (1w 1r)"), true);

// I-13: checkpoints are one-shot per armed period (the 0.4 redefinition) — fire once, then pause
// until the model re-arms with a real change. Guards schema §14.5's new wording.
const countFires = () =>
	readdirSync(logRoot)
		.flatMap((d) => readdirSync(join(logRoot, d)).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readFileSync(join(logRoot, d, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))))
		.filter((l) => l.t === "checkpoint" && l.op === "fire").length;
await reset();
r = await run({ action: "write", todos: [{ text: "oneshot", status: "in_progress", checkpoint: { fallback: 2 } }] });
const oneshotId = idOf(r, "oneshot");
const fires0 = countFires();
for (let i = 0; i < 2; i += 1) await fire("turn_end", {}); // reaches the bound -> fires once
for (let i = 0; i < 5; i += 1) await fire("turn_end", {}); // paused -> no further fire
check("I-13 checkpoint fires once then pauses (one-shot)", countFires() - fires0, 1);
// a real response re-arms it, so the bound can trip again
await run({ action: "update", updates: [{ id: oneshotId, status: "pending" }] });
await run({ action: "update", updates: [{ id: oneshotId, status: "in_progress" }] });
for (let i = 0; i < 2; i += 1) await fire("turn_end", {});
check("I-13 a real response re-arms the checkpoint", countFires() - fires0, 2);

// I-14 (Narrow A): touching one item must NOT revive another item's paused checkpoint.
await reset();
r = await run({ action: "write", todos: [
	{ text: "nA", status: "in_progress", checkpoint: { fallback: 2 } },
	{ text: "nB", status: "in_progress", checkpoint: { fallback: 2 } },
] });
const nA = idOf(r, "nA");
const nB = idOf(r, "nB");
const f0 = countFires();
for (let i = 0; i < 2; i += 1) await fire("turn_end", {}); // both reach the bound -> 2 fires, both pause
check("I-14 both checkpoints fire once then pause", countFires() - f0, 2);
// touch only nA (a real change); nB was never addressed and must stay paused
await run({ action: "update", updates: [{ id: nA, status: "pending" }] });
await run({ action: "update", updates: [{ id: nA, status: "in_progress" }] });
for (let i = 0; i < 2; i += 1) await fire("turn_end", {}); // nA re-arms and fires again; nB does not
check("I-14 touching nA revives only nA (nB stays paused) [Narrow A]", countFires() - f0, 3);

// I-15 (0.4 blocking contract): a tracked item without a FULL checkpoint (a boundary signal
// AND a count bound) REFUSES the whole write — nothing is applied, and the previous list
// survives intact. This is the promise the redesigned description makes: the model owns the
// boundary/time decision, so a defaulted/incomplete checkpoint is rejected, not silently filled.
await reset();
r = await run({ action: "write", todos: [{ text: "keep", status: "pending" }] });
const keepId = idOf(r, "keep");
// call the tool DIRECTLY (bypass the matrix fillCp stamp) to send the incomplete declaration
const noSignal = await todo.execute("c", { action: "write", todos: [{ text: "bad", status: "in_progress", checkpoint: { fallback: 2 } }] }, undefined, undefined, ctx);
check("I-15 a count bound with no boundary signal is refused", noSignal.details.error, "checkpoint required");
check("I-15 refusal writes nothing (old list intact)", noSignal.details.todos.map((t) => t.text), ["keep"]);
const noBound = await todo.execute("c", { action: "write", todos: [{ text: "bad", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "edit" } } }] }, undefined, undefined, ctx);
check("I-15 a boundary signal with no count bound is refused", noBound.details.error, "checkpoint required");
// a full two-type checkpoint is accepted
const ok = await todo.execute("c", { action: "write", todos: [{ text: "good", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "edit" }, fallback: 2 } }] }, undefined, undefined, ctx);
check("I-15 a full checkpoint (signal + turns) is accepted", ok.details.todos.some((t) => t.text === "good"), true);
check("I-15 accepted list is the new one", ok.details.todos.map((t) => t.text), ["good"]);

// I-16 (0.4): a paused checkpoint that the model revives with a real change writes a `rearm`
// row — the digest's re-armed count is anchored on this row, so the promise "re-declares are
// counted" is enforced against the real journal, not only in prose.
await reset();
r = await run({ action: "write", todos: [{ text: "rearm", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "edit" }, fallback: 1 } }] });
const rearmId = idOf(r, "rearm");
for (let i = 0; i < 1; i += 1) await fire("turn_end", {}); // turn bound -> fire, then pause
await run({ action: "update", updates: [{ id: rearmId, status: "pending" }] });
await run({ action: "update", updates: [{ id: rearmId, status: "in_progress" }] }); // a real response -> re-arm
const rearms = readdirSync(logRoot)
	.flatMap((d) => readdirSync(join(logRoot, d)).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readFileSync(join(logRoot, d, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))))
	.filter((l) => l.t === "checkpoint" && l.op === "rearm" && l.itemId === rearmId).length;
check("I-16 reviving a fired checkpoint writes a rearm row", rearms >= 1, true);

// I-17 (0.4, A5 rejected): evidence is LOCKED at completion — re-completing with a different
// package must NOT rewrite the leads the list surfaces. This binds the tool's "Completed items
// are locked" promise and the A5 rejection ("可以修订等于可以伪造证据") to a red row if a revision
// path ever opens. Journal-side idempotency is J-3/J-4; this is the item-level lead lock (what
// `action=list` shows), so a future change that mutates `item.evidence` after completion fails here.
await reset();
r = await run({ action: "write", todos: [{ text: "lockev", status: "in_progress" }] });
const lockId = idOf(r, "lockev");
await run({ action: "complete", id: lockId, evidence: { text: "first package body", commit: "feedface", exitCode: 0 } });
const leadAfterFirst = (await run({ action: "list" })).details.todos.find((t) => t.id === lockId)?.evidence;
await run({ action: "complete", id: lockId, evidence: { text: "second attempt different", commit: "0badface", exitCode: 1 } });
const leadAfterSecond = (await run({ action: "list" })).details.todos.find((t) => t.id === lockId)?.evidence;
check("I-17 (A5) re-complete does not rewrite the locked commit lead", leadAfterSecond?.commit, "feedface");
check("I-17 (A5) the locked leads are identical across a re-complete", leadAfterSecond, leadAfterFirst);
check("I-17 (A5) textChars lead is still the first package (not the second)", leadAfterSecond?.textChars, 18);

// ---- timestamped switch capture (substrate for the restart/abort/model linkage) ----
const swRows = [
	{ v: 3, ts: 1000, sid: "sw", task: 1, t: "session", pid: 1, cwd: "/repo", model: "alpha", provider: "provA" },
	{ v: 3, ts: 1100, sid: "sw", task: 1, t: "prompt", chars: 5, model: "alpha" },
	{ v: 3, ts: 1200, sid: "sw", task: 1, t: "turn", phase: "start", turn: 0, model: "alpha" },
	{ v: 3, ts: 1300, sid: "sw", task: 1, t: "turn", phase: "start", turn: 1, model: "alpha" },
	{ v: 3, ts: 1400, sid: "sw", task: 1, t: "turn", phase: "start", turn: 2, model: "beta" },
	{ v: 3, ts: 1500, sid: "sw", task: 1, t: "settle", taskMs: 400, aborted: false, turns: 3, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
];
const swAgg = aggregate(swRows.map((r) => ({ ...r, ts: r.ts })), { cwd: "/repo" }, undefined);
check("S-1 the first model is a baseline, not a switch", (swAgg.switches ?? []).length, 1);
check("S-1 the switch records where it landed", swAgg.switches?.[0]?.model, "beta");
check("S-1 the switch carries its timestamp", swAgg.switches?.[0]?.ts, 1400);
check("S-1 the provider falls back to the last seen one", swAgg.switches?.[0]?.provider, "provA");
check("S-1 modelsSeen still works unchanged", swAgg.modelsSeen, ["alpha", "beta"]);
const swSingle = aggregate(
	[
		{ v: 3, ts: 1000, sid: "sw1", task: 1, t: "session", pid: 1, cwd: "/repo", model: "alpha", provider: "provA" },
		{ v: 3, ts: 1200, sid: "sw1", task: 1, t: "turn", phase: "start", turn: 0, model: "alpha" },
		{ v: 3, ts: 1500, sid: "sw1", task: 1, t: "settle", taskMs: 400, aborted: false, turns: 1, tools: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	],
	{ cwd: "/repo" },
	undefined
);
check("S-1 a single-model session records no switch field at all", swSingle.switches === undefined, true);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
