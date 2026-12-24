#!/usr/bin/env node
/**
 * A partial write is still applied (backward compatible), but it is never
 * silent: details.dropped names exactly which items this write removed.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";

register("./stubs/pi-loader.mjs", import.meta.url);

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, "..", "extensions");
process.env.PI_WORKFEED_DIR = mkdtempSync(join(tmpdir(), "workfeed-guard-"));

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
	sessionManager: { getSessionId: () => "sid-guard", getBranch: () => [], getEntries: () => [], getSessionFile: () => "" },
	ui: { setStatus() {}, notify() {} },
};

const todoMod = await import(pathToFileURL(join(ext, "todo", "index.ts")).href);
todoMod.default(pi);
await pi.handlers.get("session_start")({ reason: "startup" }, ctx);

// 0.4: action=write refuses a tracked item that lacks a full checkpoint. This suite is about
// the guards, not checkpoints, so stamp a default onto any item that omits one.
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
	{ text: "a", status: "in_progress" },
	{ text: "b", status: "pending" },
	{ text: "c", status: "pending" },
] });
check("initial three items", pi.entries.at(-1).d.todos.length, 3);

const partial = await run({ action: "write", todos: [{ text: "a", status: "completed" }] });
const after = pi.entries.at(-1).d;
check("partial write applied", after.todos.map((t) => t.text), ["a"]);
check("dropped reported", partial.details.dropped?.map((d) => d.text), ["b", "c"]);
check("dropped carries ids", partial.details.dropped?.map((d) => d.id), [2, 3]);
check("warning visible", /warning: 2 old items omitted/.test(partial.content[0].text), true);
check("warning names the safe alternative", partial.content[0].text.includes("action=update"), true);

const rewrite = await run({ action: "write", todos: [
	{ text: "a", status: "pending" },
	{ text: "b", status: "pending" },
	{ text: "c", status: "pending" },
] });
check("no dropped on full rewrite", rewrite.details.dropped, undefined);
// ids are never reused inside a session: b/c were removed by the partial write,
// so re-adding them legitimately gets fresh ids (1 is still the surviving item).
check("removed items get fresh ids", rewrite.details.todos.map((t) => t.id), [1, 4, 5]);

const empty = await run({ action: "write", todos: [] });
check("empty todos still rejected", empty.details.error, "empty todos");

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
