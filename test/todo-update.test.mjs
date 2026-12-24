#!/usr/bin/env node
/**
 * action=update changes status only. Ids, text and accumulated timing survive,
 * which is what makes it the safe alternative to re-sending a whole list.
 *
 * E5: `completed` is terminal. This suite also pins that a completed item can
 * neither be rolled back to pending nor reopened to in_progress — the guard that
 * keeps a finished item from silently losing its locked completion.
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

// Bind the shared sink so a later action=complete persists atomically (this suite loads
// only the todo extension, so the journal never binds it on its own).
const sinkMod = await import(pathToFileURL(join(ext, "journal", "sink.ts")).href);
sinkMod.setContext({ logPath: join(process.env.PI_WORKFEED_DIR, "upd.jsonl"), digestPath: "", sid: "sid-update", cwd: "D:\\demo", task: 1, pid: 1 });

// 0.4: writes refuse a tracked item with no full checkpoint; this suite is about updates, so
// stamp a default onto items that omit one.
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
const run = (args) => pi.tools[0].execute("c", fillCp(args), undefined, undefined, ctx);

await run({ action: "write", todos: [
	{ text: "step one", status: "in_progress" },
	{ text: "step two", status: "pending" },
] });
const before = pi.entries.at(-1).d;
await new Promise((resolve) => setTimeout(resolve, 5));

// allowed: update moves status between pending and in_progress; timing survives.
const reopened = await run({ action: "update", updates: [{ id: 1, status: "pending" }, { id: 2, status: "in_progress" }] });
const after = pi.entries.at(-1).d;
check("ids unchanged", after.todos.map((t) => t.id), [1, 2]);
check("text unchanged", after.todos.map((t) => t.text), ["step one", "step two"]);
check("statuses moved", after.todos.map((t) => t.status), ["pending", "in_progress"]);
check("step one timing kept", after.todos[0].elapsedMs >= before.todos[0].elapsedMs, true);
check("nextId unchanged", after.nextId, before.nextId);
check("details.action", reopened.details.action, "update");
check("no refusals on legal updates", reopened.details.refusedCompletedIds, undefined);

// B (0.3.1): update is status-only and CANNOT finish an item. Marking completed is
// refused (the item is untouched) and points at action=complete — the one path that
// locks evidence. This is the gate the reports' P0-1 asked for.
const refuse = await run({ action: "update", updates: [{ id: 2, status: "completed" }] });
check("update cannot complete an open item", refuse.details.todos.find((t) => t.id === 2).status, "in_progress");
check("refusal reported", refuse.details.refusedCompletedIds, [2]);
check("refusal names the safe path", /action=complete/.test(refuse.content[0].text), true);
check("refusal is not silently applied", pi.entries.at(-1).d.todos.find((t) => t.id === 2).status, "in_progress");

const unknown = await run({ action: "update", updates: [{ id: 99, status: "in_progress" }] });
check("unknown id reported", unknown.details.unresolvedIds, [99]);

const empty = await run({ action: "update", updates: [] });
check("empty updates rejected", empty.details.error, "empty updates");

// E5: completed is still terminal — a reopen attempt is refused and reported.
await run({ action: "complete", id: 1 });
const reopenAttempt = await run({ action: "update", updates: [{ id: 1, status: "in_progress" }] });
check("completed item cannot be reopened", reopenAttempt.details.todos[0].status, "completed");
check("no stretch was opened on the locked item", reopenAttempt.details.todos[0].startedAt, undefined);
check("reopen refusal is reported", reopenAttempt.details.lockedIds, [1]);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
