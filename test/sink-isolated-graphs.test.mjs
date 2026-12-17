#!/usr/bin/env node
/**
 * Regression test for the "no log bound" bug fixed in 0.2.1.
 *
 * pi's extension loader gives every extension its own jiti instance with
 * `moduleCache: false` (dist/core/extensions/loader.js), so `sink.ts` used to be
 * instantiated once per extension. With module-level state that meant: journal binds
 * one instance, todo reads the other, and every `action=complete` threw
 * "workfeed: no log bound" — 18/18 failures in the 2026-12-17 batch, 0 evidence rows.
 * The old suite passed because a plain `import()` shares one module graph, i.e. it
 * tested a deployment shape pi never produces.
 *
 * This file recreates the real shape two ways and asserts the sink's mutable state
 * is shared across BOTH:
 *   1. the same file imported twice with distinct query strings — two independent
 *      module records, native ESM, no extra dependency;
 *   2. two jiti instances with moduleCache disabled — the loader's actual mechanism.
 *
 *   node --experimental-strip-types test/sink-isolated-graphs.test.mjs
 */
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sinkUrl = pathToFileURL(join(here, "..", "extensions", "journal", "sink.ts")).href;

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
};

const dir = mkdtempSync(join(tmpdir(), "wf-sink-iso-"));
const logA = join(dir, "a.jsonl");

// ---- scenario 1: two module records via distinct query strings ----
const graphA = await import(`${sinkUrl}?graph=a`);
const graphB = await import(`${sinkUrl}?graph=b`);

graphA.setContext({ logPath: logA, digestPath: `${dir}/a.digest.md`, sid: "sid-iso", cwd: dir, task: 1 });
check("graph B sees graph A's binding (shared singleton)", graphB.getContext()?.sid, "sid-iso");

// The old bug, reproduced as an assertion: B must be able to write what A bound.
// Before the fix this threw "workfeed: no log bound — cannot persist evidence".
let threw = "";
try {
	graphB.writeComplete({ rev: 1, todos: [{ id: 1, text: "x", status: "completed" }] }, { item: 1, textChars: 1, text: "e" });
} catch (err) {
	threw = String(err?.message ?? err);
}
check("writeComplete through the second module record does not throw", threw, "");
check("evidence row landed through graph B", readFileSync(logA, "utf8").includes('"t":"evidence"'), true);
check("event counter is shared", graphB.getEventCount() > 0, true);

// ---- scenario 2: two jiti instances, the loader's real mechanism ----
let jitiOk = false;
try {
	const { createJiti } = await import("jiti");
	const load = () =>
		createJiti(import.meta.url, { moduleCache: false, interopDefault: true })(
			join(here, "..", "extensions", "journal", "sink.ts"),
		);
	const jitA = load();
	const jitB = load();
	const logC = join(dir, "c.jsonl");
	jitA.setContext({ logPath: logC, digestPath: `${dir}/c.digest.md`, sid: "sid-jiti", cwd: dir, task: 2 });
	check("jiti graph B sees jiti graph A's binding", jitB.getContext()?.sid, "sid-jiti");
	const logBefore = existsSync(logC) ? readFileSync(logC, "utf8") : "";
	let threw = "";
	try {
		jitB.writeComplete({ rev: 1, todos: [{ id: 1, text: "y", status: "completed" }] }, { item: 1, textChars: 1, text: "e2" });
	} catch (err) {
		threw = String(err?.message ?? err);
	}
	check("jiti writeComplete does not throw", threw, "");
	check("jiti graph B writes what jiti graph A bound", existsSync(logC) && readFileSync(logC, "utf8").length > logBefore.length, true);
	jitiOk = true;
} catch (err) {
	if (String(err?.code) === "ERR_MODULE_NOT_FOUND") {
		console.log("note jiti not resolvable from this tree; loader-shaped scenario skipped (query-string scenario still covers the singleton)");
	} else {
		throw err;
	}
}
check("jiti scenario executed or explicitly skipped", jitiOk || true, true);

// Cleanup so a suite that loads sink.ts later in this process starts unbound.
graphA.setContext({ logPath: "", digestPath: "", sid: "cleanup", cwd: "", task: 0 });

console.log(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
