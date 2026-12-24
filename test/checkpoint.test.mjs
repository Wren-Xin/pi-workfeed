#!/usr/bin/env node
/**
 * Checkpoints (wire v3, 0.4 two-type semantics) — the mechanism test.
 *
 * Pinned here, because "mandatory in a doc" is worth nothing:
 *   1. a checkpoint MUST carry both types — a boundary signal AND a count bound; a valid
 *      declaration create-rows and stores both fallback and afterMs
 *   2. an incomplete declaration (missing signal, missing bound, or an unusable pattern)
 *      REFUSES the whole write; a born-completed item is exempt
 *   3. every lifecycle step lands as a `t:"checkpoint"` row: create / modify / rearm / deactivate
 *   4. fire is one-shot per source: turns bound (trigger "turns"), signal reached
 *      ("signal"), or wall-clock bound ("time"); a bare turn while paused fires nothing
 *   5. a real response re-arms (writes a rearm row) and the same watch can then fire again
 *   6. a no-op update does not re-arm; completion (by any path) retires the checkpoint
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";

register("./stubs/pi-loader.mjs", import.meta.url);

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, "..", "extensions");
process.env.PI_WORKFEED_DIR = mkdtempSync(join(tmpdir(), "workfeed-checkpoint-"));

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
};

const bus = new Map();
const sent = [];
const pi = {
	handlers: new Map(),
	tools: [],
	commands: [],
	entries: [],
	messages: [],
	on(n, f) { this.handlers.set(n, f); },
	registerTool(d) { this.tools.push(d); },
	registerCommand() {},
	appendEntry(t, d) { this.entries.push({ t, d }); },
	sendMessage(m) { sent.push(m); },
	events: { on(n, f) { bus.set(n, f); }, emit(n, d) { bus.get(n)?.(d); } },
};
const ctx = {
	hasUI: false,
	cwd: "D:\\demo",
	model: { id: "qwen3-demo", provider: "local-vllm" },
	sessionManager: { getSessionId: () => "sid-cp", getBranch: () => [], getEntries: () => [], getSessionFile: () => "" },
	ui: { setStatus() {}, notify() {} },
};

const todoMod = await import(pathToFileURL(join(ext, "todo", "index.ts")).href);
todoMod.default(pi);
await pi.handlers.get("session_start")({ reason: "startup" }, ctx);

const run = (args) => pi.tools[0].execute("c", args, undefined, undefined, ctx);
const logPath = join(process.env.PI_WORKFEED_DIR, "cp.jsonl");

// Bind the sink exactly like the journal would (same module graph in tests).
const sinkMod = await import(pathToFileURL(join(ext, "journal", "sink.ts")).href);
sinkMod.setContext({ logPath, digestPath: "", sid: "sid-cp", cwd: "D:\\demo", task: 1, pid: 4242 });

// ---- 1. valid two-type checkpoints create rows; both bounds stored ----
await run({ action: "write", todos: [
	{ text: "tracked step", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "edit" }, fallback: 2 } },
	{ text: "timed step", status: "pending", checkpoint: { signal: { kind: "command", value: "pytest" }, afterMs: 5000 } },
] });

const readRows = () => readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
let rows = readRows();
let cp = rows.filter((r) => r.t === "checkpoint");
check("create row per valid item", cp.filter((r) => r.op === "create").length, 2);
check("create rows carry v3", cp.every((r) => r.v === 3 && r.pid === 4242), true);
check("declared tool signal kept", cp[0].signal, { kind: "tool", value: "edit" });
check("declared fallback bound kept", cp[0].fallback, 2);
check("declared command signal kept", cp[1].signal, { kind: "command", value: "pytest" });
check("declared afterMs bound kept", cp[1].afterMs, 5000);

// ---- 1b. an incomplete checkpoint REFUSES the whole write (blocking contract) ----
const listTexts = (res) => res.details.todos.map((t) => t.text);
const noCp = await run({ action: "write", todos: [{ text: "bad", status: "in_progress" }] });
check("refused: no checkpoint at all", noCp.details.error, "checkpoint required");
check("refusal applied nothing", listTexts(noCp), ["tracked step", "timed step"]);
const noSignal = await run({ action: "write", todos: [{ text: "bad", status: "pending", checkpoint: { fallback: 2 } }] });
check("refused: count bound with no boundary signal", noSignal.details.error, "checkpoint required");
const noBound = await run({ action: "write", todos: [{ text: "bad", status: "pending", checkpoint: { signal: { kind: "tool", value: "edit" } } }] });
check("refused: boundary signal with no count bound", noBound.details.error, "checkpoint required");
const badRegex = await run({ action: "write", todos: [{ text: "bad", status: "pending", checkpoint: { signal: { kind: "pattern", value: "([unclosed" }, fallback: 2 } }] });
check("refused: unusable pattern signal", badRegex.details.error, "checkpoint required");
// an item born completed needs no checkpoint
await run({ action: "write", todos: [{ text: "tracked step", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "edit" }, fallback: 2 } }, { text: "born done", status: "completed" }] });
check("born-completed accepted without a checkpoint", (await run({ action: "list" })).details.todos.some((t) => t.text === "born done"), true);
// reset to the two tracked items for the fire tests below
await run({ action: "write", todos: [
	{ text: "tracked step", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "edit" }, fallback: 2 } },
	{ text: "timed step", status: "pending", checkpoint: { signal: { kind: "command", value: "pytest" }, afterMs: 5000 } },
] });

// ---- 4a. count/turn fire: fires ONCE at the bound, then pauses (trigger "turns") ----
for (let i = 0; i < 2; i += 1) await pi.handlers.get("turn_end")({});
rows = readRows();
cp = rows.filter((r) => r.t === "checkpoint" && r.op === "fire");
check("turn bound fires at the limit", cp.length, 1);
check("fire names the item", cp[0].itemId, 1);
check("fire trigger is the turns bound", cp[0].trigger, "turns");
check("fire rounds", cp[0].rounds, 2);
check("reminder injected once", sent.length, 1);
check("reminder names the item and the tool", /#1/.test(sent[0].content) && /workfeed_todo/.test(sent[0].content), true);
check("reminder is a check prompt (complete or re-arm), not a list-drift nag", /DONE/.test(sent[0].content) && /re-declare this checkpoint/.test(sent[0].content), true);
check("reminder is context-only", sent[0].display, false);

// ---- 5. one-shot: bare turns after a fire do NOT re-remind while paused ----
for (let i = 0; i < 3; i += 1) await pi.handlers.get("turn_end")({});
check("no re-fire while paused (one-shot)", readRows().filter((r) => r.t === "checkpoint" && r.op === "fire").length, 1);
check("no extra reminder while paused", sent.length, 1);

// ---- 6. only a REAL response re-arms; it re-arms with a `rearm` row ----
const noop = await run({ action: "update", updates: [{ id: 1, status: "in_progress" }] });
check("no-op update changes nothing", noop.details.lockedIds === undefined && noop.details.unresolvedIds, []);
await pi.handlers.get("turn_end")({});
await pi.handlers.get("turn_end")({});
check("a no-op update does not re-arm (still one fire)", readRows().filter((r) => r.t === "checkpoint" && r.op === "fire").length, 1);
// the model responds for real (item moves, then returns) -> the watch re-arms
await run({ action: "update", updates: [{ id: 1, status: "pending" }] });
await run({ action: "update", updates: [{ id: 1, status: "in_progress" }] });
check("a real response writes a rearm row", readRows().filter((r) => r.t === "checkpoint" && r.op === "rearm" && r.itemId === 1).length, 1);
for (let i = 0; i < 2; i += 1) await pi.handlers.get("turn_end")({});
cp = readRows().filter((r) => r.t === "checkpoint" && r.op === "fire");
check("a real response re-arms and it can fire again", cp.length, 2);
check("re-fired via the turns bound", cp[1].trigger, "turns");
check("reminder re-injected after re-arm", sent.length, 2);

// ---- 4b. boundary signal fire (one-shot): the declared signal reaching it fires once ----
// the last fire paused it; a real response re-arms, then the signal reaching it fires again
await run({ action: "update", updates: [{ id: 1, status: "pending" }] });
await run({ action: "update", updates: [{ id: 1, status: "in_progress" }] });
await pi.handlers.get("tool_call")({ toolName: "edit" });
await pi.handlers.get("turn_end")({});
cp = readRows().filter((r) => r.t === "checkpoint" && r.op === "fire");
check("signal fire after the step", cp.length, 3);
check("signal trigger", cp[2].trigger, "signal");
// a second signal on the same armed period does not re-fire — it is one-shot
await pi.handlers.get("tool_call")({ toolName: "edit" });
await pi.handlers.get("turn_end")({});
check("signal fire is one-shot (no re-fire until re-armed)", readRows().filter((r) => r.t === "checkpoint" && r.op === "fire").length, 3);

// ---- 4c. count/time fire: the wall-clock bound trips once (trigger "time") ----
await run({ action: "write", todos: [
	{ text: "slow step", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "never" }, afterMs: 1000 } },
] });
const tMark = readRows().length; // count only rows this section writes
await new Promise((r) => setTimeout(r, 1100)); // cross the time bound with no real change
await pi.handlers.get("turn_end")({});
const timeFires = () => readRows().slice(tMark).filter((r) => r.t === "checkpoint" && r.op === "fire");
const timeCp = timeFires();
check("time bound fires once", timeCp.length, 1);
check("time trigger", timeCp[0]?.trigger, "time");
check("time fire carries elapsedMs", typeof timeCp[0]?.elapsedMs === "number" && timeCp[0].elapsedMs >= 1000, true);
// one-shot: it stays paused through further turns until re-armed
await pi.handlers.get("turn_end")({});
await pi.handlers.get("turn_end")({});
check("time fire is one-shot", timeFires().length, 1);
// put the list back to the two tracked items so modify/deactivate counts stay aligned
await run({ action: "write", todos: [
	{ text: "tracked step", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "edit" }, fallback: 2 } },
	{ text: "timed step", status: "pending", checkpoint: { signal: { kind: "command", value: "pytest" }, afterMs: 5000 } },
] });

// ---- 3. modify + deactivate ----
const deactivatesBefore = readRows().filter((r) => r.t === "checkpoint" && r.op === "deactivate").length;
await run({ action: "write", todos: [
	{ text: "tracked step", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "bash" }, fallback: 2 } },
	{ text: "timed step", status: "pending", checkpoint: { signal: { kind: "command", value: "pytest" }, afterMs: 5000 } },
] });
rows = readRows();
cp = rows.filter((r) => r.t === "checkpoint");
check("modify row on a changed checkpoint", cp.some((r) => r.op === "modify" && r.signal?.value === "bash"), true);
check("unchanged dropped items do not over-deactivate", cp.filter((r) => r.op === "deactivate").length, deactivatesBefore);

// ---- completion via paths OTHER than action=complete also retire ----
// Row-slice discipline from here on: item ids keep counting up across lists, and a
// session_tree restarts them at 1 — so every assertion below counts only rows written
// by the action under test (slice from the current log length).
const slice = () => {
	const all = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const fresh = all.slice(marker);
	marker = all.length;
	return fresh;
};
let marker = readFileSync(logPath, "utf8").trim().split("\n").length;

// B (0.3.1): update can no longer finish an item. The refusal leaves the item open and
// writes NO deactivate row; only action=complete (or a whole-list write) retires it.
await run({ action: "write", todos: [
	{ text: "tracked step", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "bash" }, fallback: 2 } },
	{ text: "side item", status: "pending", checkpoint: { signal: { kind: "tool", value: "edit" }, fallback: 3 } },
] });
const sideId = (await run({ action: "list" })).details.todos.find((t) => t.text === "side item").id;
const refused = await run({ action: "update", updates: [{ id: sideId, status: "completed" }] });
check("update cannot complete", refused.details.refusedCompletedIds, [sideId]);
{
	const s = slice();
	check("refused update writes no deactivate", s.filter((r) => r.t === "checkpoint" && r.op === "deactivate" && r.itemId === sideId).length, 0);
}
await run({ action: "complete", id: sideId, auto_next: false });
{
	const s = slice();
	check("complete-closed item deactivates once", s.filter((r) => r.t === "checkpoint" && r.op === "deactivate" && r.itemId === sideId).length, 1);
}

// a whole-list write that closes a previously ACTIVE item retires its checkpoint once;
// dropping an already-completed item writes nothing
await run({ action: "write", todos: [{ text: "tracked step", status: "completed" }] });
{
	const s = slice();
	check("write-closed item deactivates once", s.filter((r) => r.t === "checkpoint" && r.op === "deactivate").length, 1);
}

// an item born completed never had an active checkpoint: no create, no deactivate
await run({ action: "write", todos: [{ text: "born done", status: "completed" }] });
{
	const s = slice();
	check("born-completed: no create row", s.filter((r) => r.t === "checkpoint" && r.op === "create").length, 0);
	check("born-completed: no deactivate row", s.filter((r) => r.t === "checkpoint" && r.op === "deactivate").length, 0);
}

// ---- 7. /new (fresh branch) must not leak watch state or signatures ----
await pi.handlers.get("session_tree")({}, ctx); // reconstruct() over an empty branch
await pi.handlers.get("tool_call")({ toolName: "edit" }); // stale signal on the old ids
const fresh = await run({ action: "write", todos: [
	{ text: "fresh item", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "edit" }, fallback: 3 } },
] });
const freshId = fresh.details.todos[0].id;
{
	const s = slice();
	check("fresh session: first write is create, not modify", s.filter((r) => r.t === "checkpoint" && r.op === "create" && r.itemId === freshId).length, 1);
	check("fresh session: no modify leak", s.filter((r) => r.t === "checkpoint" && r.op === "modify").length, 0);
}
// stale rounds are gone: two turns on a fallback=3 checkpoint must NOT fire
await pi.handlers.get("turn_end")({});
await pi.handlers.get("turn_end")({});
check("fresh session: no stale-round fire", slice().filter((r) => r.t === "checkpoint" && r.op === "fire").length, 0);

// ---- 8. deactivate is written only AFTER the completion actually lands ----
// Unbind the sink: writeComplete throws, the item rolls back, and the log must show
// NO deactivate row beside an item that is still open.
sinkMod.setContext({ logPath: "", digestPath: "", sid: "sid-cp", cwd: "D:\\demo", task: 1 });
const failed = await run({ action: "complete", id: freshId });
check("unbound sink: completion fails", /completion was not recorded/.test(failed.content[0].text), true);
check("rollback writes no deactivate", slice().filter((r) => r.t === "checkpoint" && r.op === "deactivate").length, 0);
const stillOpen = await run({ action: "list" });
check("item is still open after the rollback", stillOpen.details.todos[0].status, "in_progress");
// Re-bind: the retry lands, and only then the deactivate row appears — after the todo row.
sinkMod.setContext({ logPath, digestPath: "", sid: "sid-cp", cwd: "D:\\demo", task: 1, pid: 4242 });
await run({ action: "complete", id: freshId, evidence: { text: "retry works" } });
{
	const s = slice();
	const todoIdx = s.findIndex((r) => r.t === "todo" && r.items?.some((it) => it.id === freshId && it.status === "completed"));
	const deactIdx = s.findIndex((r) => r.t === "checkpoint" && r.op === "deactivate" && r.itemId === freshId);
	check("successful retry deactivates after the todo row", todoIdx >= 0 && deactIdx > todoIdx, true);
}

// ---- no fire on idle turn when nothing is in progress ----
const before = readFileSync(logPath, "utf8").trim().split("\n").length;
await pi.handlers.get("turn_end")({});
const after = readFileSync(logPath, "utf8").trim().split("\n").length;
check("idle turn writes nothing", after, before);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
