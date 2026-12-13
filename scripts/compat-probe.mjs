#!/usr/bin/env node
/**
 * Compatibility probe — dev-time only.
 *
 * `versioning.md` states that a pi release which renames a field is caught by a real
 * run, not by npm. This is that recurring real run: it asks one question against the
 * CURRENT published pi — do the two extensions still load and still write a journal?
 *
 * It installs nothing pi-workfeed ships and touches no shipped file; it runs on a CI
 * runner (or a developer machine) after `npm install -g @earendil-works/pi-coding-agent`.
 * A provider that will not answer is fine — `session_start` and the journal it writes
 * run before the first model call, so a line with `"t":"session"` is the load proof.
 * That is exactly the condition the 1.6.1 and 1.7.0 re-checks recorded (ECONNREFUSED,
 * extensions still loaded and journaled).
 *
 * Scope, stated honestly: this proves extension loading + the event path + journal
 * writing. It does NOT cover /compact, fork, restart, or real tool attribution; those
 * stay the manual re-checks in docs/verification.md.
 *
 *   node scripts/compat-probe.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// A throwaway home and a redirected journal: the probe must not touch the real agent dir.
const home = mkdtempSync(join(tmpdir(), "wf-compat-"));
const journalRoot = join(home, "wflogs");
const env = {
	...process.env,
	HOME: home,
	USERPROFILE: home,
	PI_WORKFEED_DIR: journalRoot,
	// A configured-but-dead provider clears the auth gate so the session actually starts;
	// the model call then fails and pi exits non-zero. We only read the journal it left.
	OPENAI_API_KEY: "compat-probe-not-a-real-key",
};

const fail = (msg, detail) => {
	console.error(`FAIL: ${msg}`);
	if (detail) console.error(String(detail).trim().split("\n").slice(-8).join("\n"));
	process.exit(1);
};

const sh = (cmd) => spawnSync(cmd, { env, encoding: "utf8", shell: true });

const version = sh("pi --version");
if (version.status !== 0) fail("pi not runnable on PATH — did the workflow install it?", version.stderr || version.error?.message);
const piVersion = (version.stdout || "").trim();
console.log(`probing against pi ${piVersion}`);

// Register the working checkout as the package (the same way a consumer installs it).
const installed = sh(`pi install "${root}"`);
if (installed.status !== 0) fail("`pi install` failed against this pi", installed.stderr || installed.stdout);

// One non-interactive session. The request will not answer; the journal is the point.
sh(`pi -p --no-session --mode json --approve --provider openai --model gpt-4o "ping"`);

if (!existsSync(journalRoot)) fail("no journal directory was created — the extensions likely did not load");

const files = [];
for (const day of readdirSync(journalRoot)) {
	const dir = join(journalRoot, day);
	if (!existsSync(dir)) continue;
	for (const name of readdirSync(dir)) {
		if (name.startsWith("workfeed-") && name.endsWith(".jsonl")) files.push(join(dir, name));
	}
}
if (files.length === 0) fail("pi started but wrote no workfeed-*.jsonl — the journal extension did not run");

const body = files.map((f) => readFileSync(f, "utf8")).join("\n");
if (!/"t":"session"/.test(body)) fail("journal has no `session` line — the session handler did not run", body);
if (!/"t":"(settle|shutdown)"/.test(body)) console.log("note: no settle/shutdown line — event path only partially exercised, acceptable for a load probe");

console.log(`PASS: pi-workfeed loaded and journaled against pi ${piVersion} (${files.length} log file(s))`);
