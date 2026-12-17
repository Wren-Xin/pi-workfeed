#!/usr/bin/env node
/**
 * Regression tests for tool_execution_end field extraction, against pi's real result
 * shapes:
 *
 *   - pi's bash tool declares `exit_code` and `truncated` in its outputSchema and returns
 *     them in `result.structuredContent` ("machine-readable result matching the tool's
 *     outputSchema"); `result.details` carries only truncation info. Reading `details`
 *     alone logged `exitCode: null` for every bash row in the 2026-12-17 batch.
 *   - workfeed's own tools report failure via `details.error` (an error *text*, which pi
 *     records with isError=false — 0.2.1).
 *
 *   node --experimental-strip-types test/tool-end-structured.test.mjs
 */
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";

register("./stubs/pi-loader.mjs", import.meta.url);

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, "..", "extensions");
const ROOT = mkdtempSync(join(tmpdir(), "workfeed-structured-"));
process.env.PI_WORKFEED_DIR = ROOT;
process.env.PI_WORKFEED_CONTENT = "1";

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
};

const pi = {
	handlers: new Map(),
	tools: [], commands: [], entries: [],
	on(n, f) { this.handlers.set(n, f); },
	registerTool() {}, registerCommand() {}, appendEntry() {},
	events: { on() {}, emit() {} },
};
const ctx = {
	hasUI: false, cwd: "D:\\demo", model: { id: "qwen3-demo", provider: "local-vllm" },
	sessionManager: { getSessionId: () => "sid-structured", getBranch: () => [], getEntries: () => [], getSessionFile: () => "" },
	ui: { setStatus() {}, notify() {} },
};

const journalMod = await import(pathToFileURL(join(ext, "journal", "index.ts")).href);
journalMod.default(pi);
await pi.handlers.get("session_start")({ reason: "startup" }, ctx);

const fire = (id, name, result, isError = false) =>
	pi.handlers.get("tool_execution_end")({ toolCallId: id, toolName: name, durationMs: 12, isError, result }, ctx);

// 1. successful bash: exit_code lives in structuredContent (pi's outputSchema field name)
await fire("b1", "bash", {
	content: [{ type: "text", text: "hello" }],
	details: {},
	structuredContent: { output: "hello", truncated: false, exit_code: 0, wall_time_seconds: 0.1 },
});

// 2. failing bash: pi marks isError and reports the code in the same place
await fire("b2", "bash", {
	content: [{ type: "text", text: "Command exited with code 2" }],
	details: {},
	structuredContent: { output: "boom", truncated: false, exit_code: 2, wall_time_seconds: 0.3 },
}, true);

// 3. truncated output
await fire("b3", "bash", {
	content: [{ type: "text", text: "[Showing last 512B of line 1]" }],
	details: { truncation: { truncated: true } },
	structuredContent: { output: "…", truncated: true, exit_code: 0, wall_time_seconds: 0.2 },
});

// 4. non-shell tool with no structured content: must stay undefined, not become 0
await fire("r1", "read", { content: [{ type: "text", text: "file body" }], details: {} });

// 5. workfeed convention: failure text via details.error, pi leaves isError false
await fire("t1", "workfeed_todo", {
	content: [{ type: "text", text: "error: completion was not recorded" }],
	details: { error: "evidence write failed" },
});

const dir = join(ROOT, readdirSync(ROOT)[0]);
const rows = readFileSync(join(dir, "workfeed-sid-structured.jsonl"), "utf8")
	.trim()
	.split("\n")
	.map((l) => JSON.parse(l))
	.filter((r) => r.t === "tool" && r.phase === "end");
const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

check("bash success: exit_code read from structuredContent", byId.b1.exitCode, 0);
check("bash success: truncated read from structuredContent", byId.b1.truncated, false);
check("bash failure: exit code present", byId.b2.exitCode, 2);
check("bash failure: isError still from the event", byId.b2.isError, true);
check("truncated output: flagged", byId.b3.truncated, true);
check("non-shell tool: exitCode stays undefined", byId.r1.exitCode, undefined);
check("details.error counts as failed (0.2.1 regression)", byId.t1.isError, true);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
