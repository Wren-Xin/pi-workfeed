#!/usr/bin/env node
/**
 * Cluster-one state machine (0.3.1) — the three fixes the 12-19 reports converged on:
 *   A. complete keeps attribution alive: the last in_progress item auto-advances the next
 *      pending one (auto_next:false opts out); a pending→complete is warned, not silent 0s.
 *   B. action=update can no longer finish an item (see todo-update / checkpoint).
 *   H. action=complete accepts an ids[] batch.
 *
 * Both extensions share one sink instance (as in a real host) so complete persists atomically.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, "..", "extensions");
register("./stubs/pi-loader.mjs", import.meta.url);

process.env.PI_WORKFEED_DIR = mkdtempSync(join(tmpdir(), "wf-cluster1-"));
process.env.PI_WORKFEED_CONTENT = "1";

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
};
const has = (name, haystack, needle) => {
	const ok = haystack.includes(needle);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${ok ? "found" : "missing"} ${JSON.stringify(needle)}`);
};

const handlers = new Map();
const bus = new Map();
const pi = {
	on(n, f) { if (!handlers.has(n)) handlers.set(n, []); handlers.get(n).push(f); },
	tools: [], commands: [], entries: [],
	registerTool(d) { this.tools.push(d); },
	registerCommand() {},
	appendEntry(t, d) { this.entries.push({ t, d }); },
	events: { on(n, f) { bus.set(n, f); }, emit(n, d) { bus.get(n)?.(d); } },
};
const ctx = {
	hasUI: false, cwd: "D:\\demo", model: { id: "q", provider: "local" },
	sessionManager: { getSessionId: () => "sid-cluster1", getBranch: () => [], getEntries: () => [], getSessionFile: () => "x.jsonl" },
	ui: { setStatus() {}, notify() {} },
};

const journalMod = await import(pathToFileURL(join(ext, "journal", "index.ts")).href);
const todoMod = await import(pathToFileURL(join(ext, "todo", "index.ts")).href);
journalMod.default(pi);
todoMod.default(pi);
const fire = async (name, event) => { for (const f of handlers.get(name) ?? []) await f(event, ctx); };
await fire("session_start", { reason: "startup" });

const todo = pi.tools.find((t) => t.name === "workfeed_todo");
// 0.4: writes refuse a tracked item with no full checkpoint; this suite is about clustering,
// so stamp a default onto items that omit one.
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

// ---- A: auto-advance after completing the last in_progress item ----
await run({ action: "write", todos: [
	{ text: "a", status: "in_progress" },
	{ text: "b", status: "pending" },
	{ text: "c", status: "pending" },
] });
const ids = (await run({ action: "list" })).details.todos.map((t) => t.id);
const [aId, bId, cId] = ids;

const r1 = await run({ action: "complete", id: aId, evidence: { text: "a done", exitCode: 0 } });
check("a completed", statusOf(r1, aId), "completed");
check("b auto-advanced to in_progress", r1.details.advancedTo, bId);
check("b is in_progress", statusOf(r1, bId), "in_progress");
check("advance is reported in text", /advanced to #/.test(r1.content[0].text), true);

const r2 = await run({ action: "complete", id: bId });
check("c auto-advanced after b", r2.details.advancedTo, cId);

const r3 = await run({ action: "complete", id: cId });
check("no advance when nothing pending", r3.details.advancedTo, undefined);
check("all three completed", r3.details.todos.every((t) => t.status === "completed"), true);

// ---- A: pending→complete is warned, not a silent 0s ----
await run({ action: "clear" });
await run({ action: "write", todos: [
	{ text: "keep", status: "in_progress" },
	{ text: "skip", status: "pending" },
] });
const [keepId, skipId] = (await run({ action: "list" })).details.todos.map((t) => t.id);
const rSkip = await run({ action: "complete", id: skipId });
check("pending completion flagged unattributed", rSkip.details.unattributedIds, [skipId]);
check("warning names the gap", /completed from pending/.test(rSkip.content[0].text), true);
check("in_progress item survives (no advance while one active)", statusOf(rSkip, keepId), "in_progress");

// ---- auto_next:false opts out ----
await run({ action: "clear" });
await run({ action: "write", todos: [
	{ text: "x", status: "in_progress" },
	{ text: "y", status: "pending" },
] });
const [xId, yId] = (await run({ action: "list" })).details.todos.map((t) => t.id);
const rNoAdv = await run({ action: "complete", id: xId, auto_next: false });
check("auto_next:false does not advance", rNoAdv.details.advancedTo, undefined);
check("y stays pending", statusOf(rNoAdv, yId), "pending");

// ---- H: batch complete via ids[] ----
await run({ action: "clear" });
await run({ action: "write", todos: [
	{ text: "p1", status: "in_progress" },
	{ text: "p2", status: "pending" },
	{ text: "p3", status: "pending" },
] });
const [p1, p2, p3] = (await run({ action: "list" })).details.todos.map((t) => t.id);
const rBatch = await run({ action: "complete", ids: [p1, p2], evidence: { text: "both verified", exitCode: 0 } });
check("batch completed p1", statusOf(rBatch, p1), "completed");
check("batch completed p2", statusOf(rBatch, p2), "completed");
check("batch evidence recorded", rBatch.details.evidenceRecorded, true);
check("p2 (pending) flagged unattributed", rBatch.details.unattributedIds, [p2]);
check("batch then auto-advances p3", rBatch.details.advancedTo, p3);
check("p3 is in_progress", statusOf(rBatch, p3), "in_progress");
has("batch evidence note", rBatch.content[0].text, "evidence recorded and locked");

// ---- B: update cannot complete (re-asserted at the tool boundary) ----
const rUpd = await run({ action: "update", updates: [{ id: p3, status: "completed" }] });
check("update refuses completed", rUpd.details.refusedCompletedIds, [p3]);
check("p3 untouched by refused update", statusOf(rUpd, p3), "in_progress");

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
