#!/usr/bin/env node
/**
 * action=update changes status only. Ids, text and accumulated timing survive,
 * which is what makes it the safe alternative to re-sending a whole list.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";

register("./stubs/pi-loader.mjs", import.meta.url);

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, "..", "extensions");
process.env.PI_WORKFEED_DIR = mkdtempSync(join(tmpdir(), "workfeed-update-"));

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
};

const bus = new Map();
const pi = {
	handlers: new Map(),
	tools: [],
	commands: [],
	entries: [],
	on(n, f) { this.handlers.set(n, f); },
	registerTool(d) { this.tools.push(d); },
	registerCommand() {},
	appendEntry(t, d) { this.entries.push({ t, d }); },
	events: { on(n, f) { bus.set(n, f); }, emit(n, d) { bus.get(n)?.(d); } },
};
const ctx = {
	hasUI: false,
	cwd: "D:\\demo",
	model: { id: "qwen3-demo", provider: "local-vllm" },
	sessionManager: { getSessionId: () => "sid-update", getBranch: () => [], getEntries: () => [], getSessionFile: () => "" },
	ui: { setStatus() {}, notify() {} },
};

const todoMod = await import(pathToFileURL(join(ext, "todo", "index.ts")).href);
todoMod.default(pi);
await pi.handlers.get("session_start")({ reason: "startup" }, ctx);

const run = (args) => pi.tools[0].execute("c", args, undefined, undefined, ctx);

await run({ action: "write", todos: [
	{ text: "step one", status: "in_progress" },
	{ text: "step two", status: "pending" },
] });
const before = pi.entries.at(-1).d;
await new Promise((resolve) => setTimeout(resolve, 5));
const updated = await run({ action: "update", updates: [{ id: 1, status: "completed" }] });
const after = pi.entries.at(-1).d;

check("ids unchanged", after.todos.map((t) => t.id), [1, 2]);
check("text unchanged", after.todos.map((t) => t.text), ["step one", "step two"]);
check("status changed", after.todos.map((t) => t.status), ["completed", "pending"]);
check("stretch closed", after.todos[0].startedAt === undefined, true);
check("timing kept", after.todos[0].elapsedMs >= before.todos[0].elapsedMs, true);
check("nextId unchanged", after.nextId, before.nextId);
check("details.action", updated.details.action, "update");
check("unresolved ids empty", updated.details.unresolvedIds, []);

const unknown = await run({ action: "update", updates: [{ id: 1, status: "pending" }, { id: 99, status: "completed" }] });
check("unknown id reported", unknown.details.unresolvedIds, [99]);
check("known item still changed", unknown.details.todos[0].status, "pending");

const empty = await run({ action: "update", updates: [] });
check("empty updates rejected", empty.details.error, "empty updates");

await run({ action: "update", updates: [{ id: 1, status: "in_progress" }] });
const reopened = pi.entries.at(-1).d;
check("reopened stretch", typeof reopened.todos[0].startedAt === "number" && reopened.todos[0].startedAt > 0, true);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
