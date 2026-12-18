#!/usr/bin/env node
/**
 * Checkpoints (wire v3) — the mechanism test.
 *
 * Pinned here, because "mandatory in a doc" is worth nothing:
 *   1. every item carries a checkpoint; an omitted one gets the default (fallback-only)
 *   2. invalid declarations are normalized, never rejected into a missing checkpoint
 *      (bad regex ⇒ fallback-only, oversized fallback ⇒ clamped)
 *   3. every lifecycle step lands as a `t:"checkpoint"` row: create / modify / deactivate
 *   4. fire: fallback bound reached ⇒ reminder + fire row (trigger "fallback");
 *      signal seen without a todo update ⇒ fire row (trigger "signal")
 *   5. re-arm: after a fire the same checkpoint watches again with fresh counters
 *   6. a todo update resets the watch — the "response" the digest later counts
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

// ---- 1. mandatory checkpoints: defaulted + normalized ----
await run({ action: "write", todos: [
	{ text: "tracked step", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "edit" }, fallback: 2 } },
	{ text: "plain step", status: "pending" },
	{ text: "bad regex", status: "pending", checkpoint: { signal: { kind: "pattern", value: "([unclosed" }, fallback: 99 } },
] });

let rows = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
let cp = rows.filter((r) => r.t === "checkpoint");
check("create row per item", cp.filter((r) => r.op === "create").length, 3);
check("create rows carry v3", cp.every((r) => r.v === 3 && r.pid === 4242), true);
check("declared signal kept", cp[0].signal, { kind: "tool", value: "edit" });
check("declared fallback kept", cp[0].fallback, 2);
check("omitted checkpoint defaulted", cp[1].signal === undefined && cp[1].fallback === 3, true);
check("bad regex degrades to fallback-only", cp[2].signal === undefined, true);
check("oversized fallback clamped", cp[2].fallback, 20);

// ---- 4a. fallback fire + 5. re-arm ----
for (let i = 0; i < 2; i += 1) await pi.handlers.get("turn_end")({});
rows = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
cp = rows.filter((r) => r.t === "checkpoint" && r.op === "fire");
check("fallback fires at the bound", cp.length, 1);
check("fire names the item", cp[0].itemId, 1);
check("fire trigger", cp[0].trigger, "fallback");
check("fire rounds", cp[0].rounds, 2);
check("reminder injected once", sent.length, 1);
check("reminder names the item and action", /#1/.test(sent[0].content) && /workfeed_todo/.test(sent[0].content), true);
check("reminder is context-only", sent[0].display, false);

await pi.handlers.get("turn_end")({});
await pi.handlers.get("turn_end")({});
rows = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
cp = rows.filter((r) => r.t === "checkpoint" && r.op === "fire");
check("re-arm: fires again after the bound", cp.length, 2);
check("re-arm keeps the trigger honest", cp[1].trigger, "fallback");
check("reminder injected again", sent.length, 2);

// ---- 6. only a REAL state change resets the watch: a no-op update is not a response ----
const noop = await run({ action: "update", updates: [{ id: 1, status: "in_progress" }] });
check("no-op update changes nothing", noop.details.lockedIds === undefined && noop.details.unresolvedIds, []);
await pi.handlers.get("turn_end")({});
await pi.handlers.get("turn_end")({});
rows = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
cp = rows.filter((r) => r.t === "checkpoint" && r.op === "fire");
check("no-op update does not reset the watch", cp.length, 3);
check("third fire is still the fallback bound", cp[2].trigger, "fallback");
check("third fire rounds", cp[2].rounds, 2);

// ---- 4b. signal fire ----
await pi.handlers.get("tool_call")({ toolName: "edit" });
await pi.handlers.get("turn_end")({});
rows = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
cp = rows.filter((r) => r.t === "checkpoint" && r.op === "fire");
check("signal fire one turn after the step", cp.length, 4);
check("signal trigger", cp[3].trigger, "signal");
check("signal rounds", cp[3].rounds, 1);

// ---- 3. modify + deactivate ----
const deactivatesBefore = rows.filter((r) => r.t === "checkpoint" && r.op === "deactivate").length;
await run({ action: "write", todos: [
	{ text: "tracked step", status: "in_progress", checkpoint: { signal: { kind: "tool", value: "bash" }, fallback: 2 } },
] });
rows = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
cp = rows.filter((r) => r.t === "checkpoint");
check("modify row on a changed checkpoint", cp.some((r) => r.op === "modify" && r.signal?.value === "bash"), true);
check("dropped items deactivate", cp.filter((r) => r.op === "deactivate").length, deactivatesBefore + 2);

const done = await run({ action: "complete", id: 1, evidence: { text: "it works" } });
check("complete succeeds", done.details.evidenceRecorded, true);
rows = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
cp = rows.filter((r) => r.t === "checkpoint" && r.op === "deactivate" && r.itemId === 1);
check("complete deactivates the checkpoint", cp.length, 1);

// ---- no fire on idle turn when nothing is in progress ----
const before = readFileSync(logPath, "utf8").trim().split("\n").length;
await pi.handlers.get("turn_end")({});
const after = readFileSync(logPath, "utf8").trim().split("\n").length;
check("idle turn writes nothing", after, before);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
