#!/usr/bin/env node
/**
 * Shared sink — atomic completion write and the evidence wire contract.
 *
 * 甲方案: a `complete` writes the todo row and an optional `t:"evidence"` row in
 * ONE appendFileSync, so there is never a todo row on disk whose evidence was
 * lost. This suite drives the sink directly (it is plain fs, no pi host needed).
 *
 * Pinned decisions:
 *   - 4B: body length always recorded; in metadata-only mode the body is omitted
 *   - 7: commit/exitCode checkable fields are kept even in metadata-only mode
 *   - evidence row is wire v2; the todo row stays v1 (v1 schema is frozen)
 *   - failure throws (the todo extension rolls back its in-memory state on it)
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const sink = await import(new URL(`file://${join(root, "extensions", "journal", "sink.ts")}`).href);

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
};

const dir = mkdtempSync(join(tmpdir(), "workfeed-sink-"));
const logPath = join(dir, "workfeed-write.jsonl");

const snapshot = (statuses) => ({
	todos: statuses.map((s, i) => ({ id: i + 1, text: `task ${i + 1}`, status: s, elapsedMs: 1000, startedAt: undefined })),
	nextId: statuses.length + 1,
	rev: 4,
	sessionId: "sid-write",
});

sink.setContext({ logPath, digestPath: logPath + ".digest.md", sid: "sid-write", cwd: "<…>/demo", task: 1, item: undefined });

// ---- 1. complete WITH evidence: two rows, one append, correct versions ----
sink.writeComplete(snapshot(["completed", "in_progress"]), {
	item: 1,
	textChars: 142,
	text: "fixed parser, 12 tests pass",
	commit: "8f3a2c1",
	exitCode: 0,
});
let lines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
check("one append produced exactly two rows", lines.length, 2);
// The producer's write version since the 0.3 line is wire v3: the todo row is an
// ordinary row and carries the v3 envelope (pid); the evidence row beside it stays v2.
check("row 1 is the todo row (v3)", lines[0].v, 3);
check("row 1 type", lines[0].t, "todo");
check("row 2 is evidence (v2)", lines[1].v, 2);
check("row 2 type", lines[1].t, "evidence");
check("evidence item attribution", lines[1].item, 1);
check("evidence body recorded in content mode", lines[1].text, "fixed parser, 12 tests pass");
check("evidence body length", lines[1].textChars, 142);
check("commit kept", lines[1].commit, "8f3a2c1");
check("exit code kept", lines[1].exitCode, 0);
check("both rows share a timestamp", lines[0].ts, lines[1].ts);
check("envelope carries task", lines[1].task, 1);
check("envelope carries sid", lines[1].sid, "sid-write");

// ---- 2. complete WITHOUT evidence: just the todo row, still atomic ----
const before = readFileSync(logPath, "utf8");
sink.writeComplete(snapshot(["completed", "completed"]), undefined);
lines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
check("no-evidence complete added one row", lines.length, 3);
check("no-evidence row is todo", lines[2].t, "todo");
check("prior bytes untouched (append-only)", readFileSync(logPath, "utf8").startsWith(before), true);

// ---- 3. a failed write throws, so the caller can leave the todo open ----
sink.setContext({ logPath: join(dir, "missing-dir", "no.jsonl"), sid: "sid-write", cwd: "", task: 1, item: undefined });
let threw = false;
try {
	sink.writeComplete(snapshot(["completed"]), { item: 1, textChars: 5, text: "x" });
} catch {
	threw = true;
}
check("write failure throws", threw, true);

// ---- 4. de-dup: an identical todo re-send does not add a line ----
sink.setContext({ logPath, sid: "sid-write", cwd: "", task: 1, item: undefined });
const countBefore = readFileSync(logPath, "utf8").trim().split("\n").length;
sink.writeTodo(snapshot(["completed", "completed"]));
const countAfter = readFileSync(logPath, "utf8").trim().split("\n").length;
check("identical todo snapshot de-duped", countAfter, countBefore);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
