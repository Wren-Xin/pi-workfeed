#!/usr/bin/env node
/**
 * action=complete — end-to-end through BOTH extensions sharing one sink instance.
 *
 * This is the integration a unit test cannot see: the todo tool must hand the sink a
 * POST-completion snapshot (completed status + closed timing), so the atomic todo row
 * and its evidence row agree; publish() must not write a duplicate row; wire v2 evidence
 * must replay into the digest. Regression guard for the "snapshot built before status
 * change" bug, where the todo row said in_progress next to a "completed" evidence row.
 */
import { mkdtempSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, "..", "extensions");
register("./stubs/pi-loader.mjs", import.meta.url);

const logRoot = mkdtempSync(join(tmpdir(), "wf-complete-"));
process.env.PI_WORKFEED_DIR = logRoot;
process.env.PI_WORKFEED_CONTENT = "1";

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
};

// One host process for both extensions, with pi's synchronous event bus.
const handlers = new Map();
const bus = new Map();
const pi = {
	on(n, f) { if (!handlers.has(n)) handlers.set(n, []); handlers.get(n).push(f); },
	tools: [], commands: [], entries: [],
	registerTool(d) { this.tools.push(d); },
	registerCommand(d) { this.commands.push(d); },
	appendEntry(t, d) { this.entries.push({ t, d }); },
	events: { on(n, f) { bus.set(n, f); }, emit(n, d) { bus.get(n)?.(d); } },
};
const ctx = {
	hasUI: false, cwd: "D:\\demo", model: { id: "q", provider: "local" },
	sessionManager: { getSessionId: () => "sid-complete", getBranch: () => [], getEntries: () => [], getSessionFile: () => "x.jsonl" },
	ui: { setStatus() {}, notify() {} },
};

const journalMod = await import(pathToFileURL(join(ext, "journal", "index.ts")).href);
const todoMod = await import(pathToFileURL(join(ext, "todo", "index.ts")).href);
journalMod.default(pi);
todoMod.default(pi);
const fire = async (name, event) => { for (const f of handlers.get(name) ?? []) await f(event, ctx); };

await fire("session_start", { reason: "startup" });
const todo = pi.tools.find((t) => t.name === "workfeed_todo");
// 0.4: writes refuse a tracked item with no full checkpoint; this suite is about completion
// and evidence, so stamp a default onto items that omit one.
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

await run({ action: "write", todos: [
	{ text: "setup", status: "completed" },
	{ text: "implement", status: "in_progress" },
	{ text: "verify", status: "pending" },
] });
const res = await run({ action: "complete", id: 2, evidence: { text: "npm test green", commit: "abc1234", exitCode: 0 } });
check("complete reports evidence recorded", res.details.evidenceRecorded, true);

const dayDir = readdirSync(logRoot, { withFileTypes: true }).find((d) => d.isDirectory()).name;
const logFile = join(logRoot, dayDir, "workfeed-sid-complete.jsonl");
check("log file exists", existsSync(logFile), true);
const rows = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const evRows = rows.filter((r) => r.t === "evidence");
check("exactly one evidence row (publish did not duplicate)", evRows.length, 1);
check("evidence is wire v2", evRows[0].v, 2);
check("evidence item = completed item", evRows[0].item, 2);
check("evidence commit kept", evRows[0].commit, "abc1234");
check("evidence body kept", evRows[0].text, "npm test green");

// THE regression: the paired todo row (same append) must say completed, not in_progress.
const evIndex = rows.findIndex((r) => r.t === "evidence");
const paired = rows[evIndex - 1];
check("paired todo row says completed", paired.items.find((i) => i.id === 2).status, "completed");
check("same append ⇒ same timestamp", evRows[0].ts, paired.ts);
check("evidence directly follows its todo row", paired.t, "todo");

// Idempotent re-complete adds no second evidence row.
await run({ action: "complete", id: 2, evidence: { text: "again" } });
check("re-complete adds no evidence", readFileSync(logFile, "utf8").trim().split("\n").filter((l) => JSON.parse(l).t === "evidence").length, 1);

// Replay rebuilds the digest section from the mixed v1/v2 log.
const { replayLog } = await import(pathToFileURL(join(ext, "journal", "replay.ts")).href);
const { text: digest } = replayLog(logFile, { cwd: "D:\\demo" });
check("digest has completion evidence", digest.includes("## completion evidence"), true);
check("digest reports one collected", digest.includes("- collected: 1 evidence package"), true);

// Terminal state: update cannot reopen.
const upd = await run({ action: "update", updates: [{ id: 2, status: "in_progress" }] });
check("completed is terminal", upd.details.todos.find((t) => t.id === 2).status, "completed");

// ---- B2 (0.4): action=list surfaces the locked evidence leads, read-only ----
const b2 = await run({ action: "list" });
const b2Text = b2.content[0].text;
check("B2: completed-with-evidence item lists its checkable leads", /evidence: abc1234 exit 0 14c/.test(b2Text), true);
check("B2: completed-without-evidence item is flagged, not counted as failure", /\[no evidence\]/.test(b2Text), true);
// immutable: the idempotent re-complete above ("again") did not rewrite the locked leads
const locked = b2.details.todos.find((t) => t.id === 2).evidence;
check("B2: evidence commit is immutable after a re-complete", locked.commit, "abc1234");
check("B2: evidence textChars is immutable (still the first package, not 'again')", locked.textChars, 14);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
