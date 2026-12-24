#!/usr/bin/env node
/**
 * Completion evidence — the four-layer compatibility path and the digest contract.
 *
 * R1: compatibility reading spans parse → replay → aggregate → digest, so a log
 * that MIXES v1 rows with v2 evidence rows replays in full. This suite builds such
 * a mixed log and asserts both kinds survive, evidence is aggregated, and the
 * digest derives a coverage line — with no score and no "verified" verdict.
 *
 * L1 decisions pinned here:
 *   - 6a: coverage + checkable leads only, never a 0-100 confidence number
 *   - decision 3: an item with no evidence is "not collected" — neutral, not a failure
 *   - 4B: body length is always present; commit/exitCode checkable leads are kept
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { aggregate, parseLogDetailed } from "../extensions/journal/replay.ts";
import { buildDigest } from "../extensions/journal/digest.ts";

const here = dirname(fileURLToPath(import.meta.url));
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
const hasNot = (name, haystack, needle) => {
	const ok = !haystack.includes(needle);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${ok ? "absent" : "UNEXPECTEDLY PRESENT"} ${JSON.stringify(needle)}`);
};

const TS = 1770000000000;
const v1 = (t, extra = {}) => JSON.stringify({ v: 1, ts: TS, sid: "flow", task: 1, t, ...extra });
const v2 = (t, extra = {}) => JSON.stringify({ v: 2, ts: TS, sid: "flow", task: 1, t, ...extra });

// ---- 1. mixed v1 + v2 log: both kinds survive parse ----
const mixed = [
	v1("session", { model: "m", cwd: "<…>/demo" }),
	v1("prompt", { chars: 10, task: 1 }),
	v1("todo", { rev: 1, items: [
		{ id: 1, status: "completed", elapsedMs: 5000, text: "wire parser" },
		{ id: 2, status: "completed", elapsedMs: 3000, text: "add digest" },
		{ id: 3, status: "completed", elapsedMs: 2000, text: "write docs" },
	] }),
	// three evidence packages: a commit, an exit code, and free-text with no lead
	v2("evidence", { item: 1, textChars: 142, commit: "8f3a2c1deadbee", ts: TS + 1000 }),
	v2("evidence", { item: 2, textChars: 89, exitCode: 0, ts: TS + 2000 }),
	v2("evidence", { item: 3, textChars: 61, ts: TS + 3000 }),
	v1("settle", { taskMs: 9000, aborted: false, turns: 2, tools: 3, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 } }),
].join("\n");

const parsed = parseLogDetailed(mixed);
check("mixed log: all seven lines kept", parsed.events.length, 7);
check("mixed log: no envelope rejections", parsed.integrity.badEnvelope, []);
check("mixed log: evidence not flagged unknown", parsed.integrity.unknown, []);

// ---- 2. aggregate: evidence collected, checkable counted ----
const agg = aggregate(parsed.events, { sid: "flow", cwd: "<…>/demo" });
check("aggregate: three evidence packages", agg.evidence?.records.length, 3);
check("aggregate: two are externally checkable", agg.evidence?.checkable, 2);
check("aggregate: one commit-backed, one exit-code-only (E strength split)", { commitBacked: agg.evidence?.commitBacked, exitOnly: agg.evidence?.exitOnly }, { commitBacked: 1, exitOnly: 1 });
check("aggregate: item ids preserved", agg.evidence?.records.map((r) => r.item), [1, 2, 3]);
check("aggregate: free-text body not carried, only its length", agg.evidence?.records[0].textChars, 142);

// ---- 3. digest: coverage + checkable leads, no score, no verdict ----
const md = buildDigest(agg);
has("digest: evidence section present", md, "## completion evidence");
has("digest: collected count", md, "- collected: 3 evidence packages");
has("digest: lead strength splits commit vs exit-code-only", md, "- lead strength: 1 commit-backed (checkable against the repo) · 1 exit-code-only (a command ran, not proof it checked the requirement) · 1 text only");
has("digest: commit lead", md, "| 1 | 142 chars | commit 8f3a2c1deadbee |");
has("digest: exit-code lead", md, "| 2 | 89 chars | exit 0 |");
has("digest: no-lead row uses a dash", md, "| 3 | 61 chars | — |");
has("digest: locked/self-reported note", md, "self-reported at completion and locked; a lead for verification, not verification itself");
has("digest: absence is neutral", md, "not failed, incomplete, or non-compliant");
hasNot("digest: no confidence score", md, "confidence");
hasNot("digest: no verified verdict", md, "verified");

// ---- 4. no evidence at all: no section, no fabricated coverage ----
const noEv = buildDigest(aggregate(parseLogDetailed([
	v1("session", { model: "m", cwd: "<…>/demo" }),
	v1("prompt", { chars: 10, task: 1 }),
	v1("todo", { rev: 1, items: [{ id: 1, status: "completed", elapsedMs: 1000, text: "x" }] }),
].join("\n")).events, { sid: "flow", cwd: "<…>/demo" }));
hasNot("no evidence: no section", noEv, "## completion evidence");
hasNot("no evidence: no '0 collected' line", noEv, "collected: 0");

// ---- 5. a truly unknown wire version is still rejected (readers accept v=1/2/3) ----
const unknownV = parseLogDetailed([v1("session", {}), v1("prompt", { chars: 1, task: 1 }), JSON.stringify({ v: 9, ts: TS, sid: "flow", task: 1, t: "prompt", chars: 1 })].join("\n"));
check("reader rejects v=9", unknownV.integrity.badEnvelope.length, 1);
has("reader names the supported versions", unknownV.integrity.badEnvelope[0].reason, "understands v=1, v=2 and v=3");
check("reader keeps the v1 lines", unknownV.events.length, 2);

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
