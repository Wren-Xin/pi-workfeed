/**
 * Replay layer — the architecture constraint in code.
 *
 * JSONL is the single truth. Everything the digest shows is recomputed from that
 * file, never carried over from the process that happened to be collecting:
 *
 *   JSONL → parseLog() → aggregate() → buildDigest()
 *
 * Consequences that this module is responsible for keeping true:
 *   - a digest can be deleted at any time and regenerated, including long after the
 *     session that produced it has exited;
 *   - a fresh process that reopens an existing session file renders the whole
 *     session, not just the part it witnessed;
 *   - no retention cap belongs here: caps are a UI concern, never a truth concern;
 *   - the same file yields byte-identical output (the timestamp is the last event's
 *     ts), so digests can be compared, checksummed and diffed.
 *
 * No pi API is imported, so this doubles as the offline replay entry point (there is no CLI:
 * see the 0.1.0 entry in CHANGELOG.md).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
	buildDigest,
	type DigestInput,
	type EvidenceRecord,
	type ItemFiles,
	type ItemTransition,
	type LogIntegrity,
	type TaskStats,
	type TodoItem,
	type TokenBuckets,
	type ToolRecord,
} from "./digest.ts";

/** One log line. Fields beyond the four join keys belong to the event type. */
export interface JournalEvent {
	v?: number;
	ts?: number;
	sid?: string;
	/** 1-based user-instruction index */
	task?: number;
	/** work item id (source-neutral: todo list, planner or external list) that was `in_progress` */
	item?: number;
	/** event type: session | prompt | turn | tool | todo | settle | … */
	t?: string;
	[k: string]: unknown;
}

const zeroTokens = (): TokenBuckets => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

function dayStamp(ts?: number): string {
	const d = ts ? new Date(ts) : new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function tokensOf(raw: unknown): TokenBuckets {
	const u = raw as Record<string, number> | undefined;
	if (!u) return zeroTokens();
	const input = u.input ?? 0;
	const output = u.output ?? 0;
	const cacheRead = u.cacheRead ?? 0;
	const cacheWrite = u.cacheWrite ?? 0;
	const sum = input + output + cacheRead + cacheWrite;
	// A missing total arrives as 0 from self-hosted endpoints, so `??` never fires:
	// take the reported value only when it is actually positive.
	const reported = Math.max(u.totalTokens ?? 0, u.total ?? 0);
	return { input, output, cacheRead, cacheWrite, total: reported > 0 ? reported : sum };
}

/** What a replay could not use, and why — see `digest.ts` for the field meanings. */
export type { LogIntegrity };

export interface ParsedLog {
	events: JournalEvent[];
	integrity: LogIntegrity;
}

const EVENT_TYPES = new Set([
	"session",
	"prompt",
	"agent_start",
	"turn",
	"tool",
	"todo",
	"user_bash",
	"provider",
	"compact",
	"compact_failed",
	"settle",
	"shutdown",
	// wire v2: completion evidence, appended atomically with a completed todo row
	"evidence",
	// wire v3: a completion that could not be persisted (the todo row was NOT written)
	"evidence_failed",
	// wire v3: checkpoint lifecycle and firing (0.3.0 checkpoint mechanism)
	"checkpoint",
]);

// A4-b: which tool names touch a file, and which side. The path lives in `args` on tool START
// rows; `slimArgs` keeps a path for exactly these tools. bash/powershell/unknown carry none.
const WRITE_TOOLS = new Set(["write", "edit"]);
const READ_TOOLS = new Set(["read", "grep", "ls"]);

/**
 * Envelope check from the protocol, kept here so a consumer can reuse it.
 * R1: compatibility reading spans all four layers, so this reader accepts
 * v=1 (the frozen original stream), v=2 (evidence lines) and v=3 (pid envelope,
 * turn diagnostics, evidence_failed). Only the producer's write version is
 * pinned; a log legitimately mixes all three.
 */
function envelopeError(e: Record<string, unknown>): string | null {
	if (e.v !== 1 && e.v !== 2 && e.v !== 3) return `v=${String(e.v)} (this reader understands v=1, v=2 and v=3)`;
	if (!Number.isInteger(e.ts) || (e.ts as number) < 0) return "ts is not a non-negative integer";
	if (typeof e.sid !== "string" || e.sid.length === 0) return "sid is not a non-empty string";
	if (!Number.isInteger(e.task) || (e.task as number) < 0) return "task is not a non-negative integer";
	if (typeof e.t !== "string" || e.t.length === 0) return "t is not a non-empty string";
	if (e.item !== undefined && (!Number.isInteger(e.item) || (e.item as number) < 1)) return "item is present but not an integer ≥ 1";
	// wire v3 contract: a v3 line MUST carry its writer's pid. Frozen v1/v2 lines do
	// not carry one and are accepted exactly as they always were — the rule is per
	// version, not per file (a mixed log has both shapes side by side).
	if (e.v === 3 && (!Number.isInteger(e.pid) || (e.pid as number) < 1)) return "v3 lines must carry a valid pid (integer ≥ 1)";
	return null;
}

/**
 * Parse a log file into events plus an account of what was dropped.
 *
 * A torn final line is expected (a process killed mid-append) and is reported as
 * `tornTail`. Anything unreadable *before* the tail is corruption and is listed
 * line by line. Envelope failures and unknown event types are kept separate:
 * the first means the producer broke the protocol, the second is normal forward
 * compatibility.
 */
export function parseLogDetailed(text: string): ParsedLog {
	const raw = text.split("\n");
	const integrity: LogIntegrity = { lines: 0, tornTail: null, corrupt: [], badEnvelope: [], unknown: [] };
	const events: JournalEvent[] = [];

	let lastNonEmpty = -1;
	for (let i = raw.length - 1; i >= 0; i -= 1) {
		if (raw[i].trim() !== "") {
			lastNonEmpty = i;
			break;
		}
	}

	for (let i = 0; i < raw.length; i += 1) {
		const s = raw[i].trim();
		if (!s) continue;
		integrity.lines += 1;
		let parsed: unknown;
		try {
			parsed = JSON.parse(s);
		} catch {
			if (i === lastNonEmpty) integrity.tornTail = i + 1;
			else integrity.corrupt.push(i + 1);
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			integrity.badEnvelope.push({ line: i + 1, reason: "not a JSON object" });
			continue;
		}
		const obj = parsed as Record<string, unknown>;
		const reason = envelopeError(obj);
		if (reason) {
			integrity.badEnvelope.push({ line: i + 1, reason });
			continue;
		}
		if (!EVENT_TYPES.has(String(obj.t))) integrity.unknown.push({ line: i + 1, t: String(obj.t) });
		events.push(obj as JournalEvent);
	}

	return { events, integrity };
}

/** Events only — the shape every existing caller wants. */
export function parseLog(text: string): JournalEvent[] {
	return parseLogDetailed(text).events;
}

/** Does the file need to be reported as damaged? Torn tail is expected, not damage. */
export function hasDamage(integrity: LogIntegrity): boolean {
	return integrity.corrupt.length > 0 || integrity.badEnvelope.length > 0;
}

/** One-line human summary, used by the digest header and by callers that log. */
export function describeIntegrity(integrity: LogIntegrity): string {
	const parts = [`${integrity.lines} lines`];
	if (integrity.tornTail !== null) parts.push(`torn tail at line ${integrity.tornTail}`);
	if (integrity.corrupt.length > 0) parts.push(`${integrity.corrupt.length} corrupt in the middle (lines ${integrity.corrupt.join(", ")})`);
	if (integrity.badEnvelope.length > 0) parts.push(`${integrity.badEnvelope.length} violating the envelope`);
	if (integrity.unknown.length > 0) parts.push(`${integrity.unknown.length} of unknown type (${[...new Set(integrity.unknown.map((u) => u.t))].join(", ")})`);
	return parts.join(" · ");
}

/**
 * Fold events into the digest input. Order matters only where the log itself is
 * ordered (last todo snapshot wins); totals are order-independent.
 */
export function aggregate(
	events: JournalEvent[],
	fallback: Partial<DigestInput> = {},
	integrity?: LogIntegrity,
): DigestInput {
	const first = events[0];
	const last = events[events.length - 1];

	const tasks: TaskStats[] = [];
	const tools: ToolRecord[] = [];
	// Completion evidence (wire v2). Only submitted packages are collected here;
	// no package for an item is a neutral absence, never a counted failure.
	const evidenceRecords: EvidenceRecord[] = [];
	// Item ids are unique for the whole session (protocol I2), so every snapshot can be
	// *merged* instead of replacing the previous one. Taking only the last snapshot made a
	// `clear` erase the timing of items that tool calls still reference.
	const itemsById = new Map<number, TodoItem>();
	let prompts = 0;
	let model = fallback.model;
	let provider = fallback.provider;
	let cwd = fallback.cwd ?? "";
	// The pi session file is recorded on the session row; the digest header names it so a reader
	// can open the truth layer without guessing where the log lives (docs/schema.md: the JSONL is
	// the source of record, the digest is derived).
	let sessionFile: string | undefined;
	const startIds = new Set<string>();
	const endIds = new Set<string>();
	// Where the wall clock goes: turn rows carry duration and outcome, and turn.start
	// rows carry the model — none of it reaches settle, so the task table would
	// otherwise show 22 turns and no way to tell "slow model" from "slow tools".
	const perTask = new Map<number, { turnMs: number; errorTurns: number; abortedTurns: number; errorMs: number; model?: string }>();
	// Wall time actually spent inside tool calls, per task. `turn time` alone reads as "the work
	// took 75 minutes" when in reality the model waited 4521s and the tools ran 25s — the split is
	// what tells you whether to speed up the model or the commands (054-5.4, 057-A2, 059-P2-1,
	// 065-2, 067-6 asked for the same column five times).
	const toolMsByTask = new Map<number, number>();
	const taskStartTs = new Map<number, number>();
	const settleTs = new Map<number, number>();
	const modelsSeen: string[] = [];
	// Timestamped switch points. `modelsSeen` answers "which models appeared" but not "when", so a
	// crash that coincided with a `/model` change could never be tied to it: the anomalies section
	// printed a switch line, a restart line and an aborted-turn line that the reader had to join by
	// hand. turn.start rows carry `model` (not `provider`), so the provider shown here is the last
	// one seen on a session or turn.end row.
	const switches: Array<{ ts: number; model: string; provider?: string }> = [];
	let lastTurnModel: string | undefined;
	// Providers seen in order. A `/model` to another endpoint changes the provider too, and the
	// header printed a single one — so a session that ran half on a self-hosted endpoint and half
	// on a billed one looked like it had one cost source.
	const providersSeen: string[] = [];
	let costTotal = 0;
	let costSeen = false;
	// pi hands `usage.cost` as an object on many endpoints — a local estimate tagged
	// `totalFromProvider: false`. The amount is deliberately never surfaced (an estimate is
	// not a bill, docs/schema.md §8), but the digest must still admit the log carried one:
	// claiming "the endpoints reported no usage cost" when a cost object is on disk is the
	// same absence-vs-zero slip the digest forbids everywhere else.
	let costEstimateSeen = false;
	// Compaction is reported, not inferred: a failed compaction leaves no trace in the
	// task or tool tables, and "nothing in the tables" must not read as "nothing happened".
	const compaction = {
		runs: 0,
		failed: 0,
		skipped: 0,
		lastError: undefined as string | undefined,
		lastSkip: undefined as string | undefined,
		/** when each compaction ran, so the context-size curve can be read against it */
		at: [] as number[],
	};
	// Prompt size actually sent per turn: `input + cacheRead + cacheWrite` from the turn.end usage.
	// That sum is what the model was handed, so its growth is the session filling its window —
	// measured, not inferred. The window's limit is not in the log, so no percentage of it is derived.
	const ctxSeries: Array<{ ts: number; task?: number; turn?: number; prompt: number }> = [];
	// Attribution needs its own denominator. Half of the calls in a real corpus happen in sessions
	// that never declare a todo list at all (analysis, Q&A), so the overall percentage reads as
	// "the tool forgets to attribute" when the truth is "no list existed to attribute to".
	let callsAfterList = 0;
	let attributedAfterList = 0;
	let listEverSeen = false;
	// wire v3 anomaly sources: distinct writer pids, checkpoint lifecycle rows, and
	// completions that failed to persist. Checkpoint response accounting reads only
	// these rows (see digest.ts §anomalies).
	const pids = new Set<number>();
	// per-writer first/last timestamp, so the digest can tell a sequential restart
	// (old process ends, new begins later — a gap) from truly concurrent writers
	// (their time windows overlap). Derived from pid+ts already on every v3 line.
	const pidRanges = new Map<number, { first: number; last: number }>();
	const checkpointFires: Array<{ trigger?: string; itemId?: number; ts: number; task?: number }> = [];
	// Since 0.4 every tracked item must declare a boundary signal, but nothing told the model
	// whether its declaration ever worked. These track the declared signals per item, which items
	// actually fired by signal, and which were deactivated without ever firing — enough to say
	// "7 declared, 2 matched" instead of leaving a bad signal invisible.
	const ckptDeclared = new Map<number, string>();
	const ckptKinds = new Map<string, number>();
	const ckptSignalFired = new Set<number>();
	const ckptDeactivated = new Set<number>();
	const checkpointCounts = { create: 0, modify: 0, deactivate: 0, fire: 0, rearm: 0 };
	const todoRowTs: number[] = [];
	// A4-a: status-move fold, read-only, from the todo snapshots. An item enters at "pending";
	// each observed change is one row; dropping an unfinished item folds once as "→ dropped".
	const transitions: ItemTransition[] = [];
	const lastStatusById = new Map<number, string>();
	// A4-b: per-work-item file footprint, read-only, from `args` on tool START rows. Counts track
	// every file-tool call even when no path survived, so a redacted session shows "未采集".
	const filesAgg = new Map<number, { writes: Map<string, number>; reads: Map<string, number>; failed: Map<string, number>; writeCalls: number; readCalls: number }>();
	// A path is only on the START row while the outcome is only on the END row, so a write is
	// tentatively folded at start and demoted when its end row reports failure. Calls whose end
	// row never arrives (killed mid-write) stay in `writes` — their outcome is unproven, and
	// silently dropping them would be the same absence-as-zero error in the other direction.
	const pendingWrites = new Map<string, { bucket: number; path: string }>();
	let evidenceFailed = 0;
	let lastEvidenceFailedReason: string | undefined;
	// v3 turn.end rows carry an error {class, message}; the digest was wrongly
	// claiming "cause not recorded by the wire". Keep the last failed turn's cause.
	// Every distinct failed-turn cause with how often it fired. A single slot used to be
	// overwritten by each new error, so a session that failed twice for two reasons reported
	// only the last one (055: `terminated: read ECONNRESET` vanished behind `ECONNREFUSED`).
	const causeAgg = new Map<string, { count: number; aborted: boolean; first: number }>();

	for (const e of events) {
		if (typeof e.pid === "number") {
			pids.add(e.pid);
			if (typeof e.ts === "number") {
				const r = pidRanges.get(e.pid);
				if (!r) pidRanges.set(e.pid, { first: e.ts, last: e.ts });
				else {
					if (e.ts < r.first) r.first = e.ts;
					if (e.ts > r.last) r.last = e.ts;
				}
			}
		}
		switch (e.t) {
			case "session":
				if (typeof e.model === "string") model = e.model;
					if (typeof e.provider === "string") {
						provider = e.provider;
						if (!providersSeen.includes(e.provider)) providersSeen.push(e.provider);
					}
					if (typeof e.cwd === "string") cwd = e.cwd;
					if (typeof e.sessionFile === "string" && e.sessionFile && sessionFile === undefined) {
						// Collapse the home prefix to `~` — the house style for these paths (see the header
						// of index.ts) — so the line stays addressable without repeating an absolute home
						// location in a digest that often gets pasted into reports. This drops the prefix
						// only: an account name can still appear elsewhere (the header prints `cwd` as
						// recorded, and pi encodes the workspace path into the session directory name).
						// The raw value remains in the JSONL. Done here, not in digest.ts, which must stay
						// a pure function.
						const home = homedir();
						const norm = home.replace(/[\\/]+$/, "");
						sessionFile = norm && (e.sessionFile.startsWith(norm + "/") || e.sessionFile.startsWith(norm + "\\"))
							? "~" + e.sessionFile.slice(norm.length).replace(/\\/g, "/")
							: e.sessionFile;
					}
				break;
			case "prompt":
				prompts += 1;
				// a prompt after /model switch reflects the model actually used
				if (typeof e.model === "string") model = e.model;
				if (!taskStartTs.has(e.task ?? -1) && typeof e.ts === "number") taskStartTs.set(e.task ?? -1, e.ts);
				break;
			case "turn": {
				if (e.phase === "start") {
					if (typeof e.model === "string" && !modelsSeen.includes(e.model)) modelsSeen.push(e.model);
					if (typeof e.model === "string") {
						if (lastTurnModel === undefined) lastTurnModel = e.model;
						else if (e.model !== lastTurnModel) {
							switches.push({ ts: e.ts ?? 0, model: e.model, ...(provider ? { provider } : {}) });
							lastTurnModel = e.model;
						}
					}
					if (typeof e.model === "string" && typeof e.task === "number") {
						const p = perTask.get(e.task) ?? { turnMs: 0, errorTurns: 0, abortedTurns: 0, errorMs: 0 };
						p.model = e.model;
						perTask.set(e.task, p);
					}
					break;
				}
				if (e.phase !== "end") break;
				// turn.end names the provider that actually answered. A `/model` to another endpoint
				// shows up here before any new session row, so the provider list would otherwise
				// report one cost source for a session that used two.
				if (typeof e.provider === "string" && !providersSeen.includes(e.provider)) providersSeen.push(e.provider);
				if (typeof e.task === "number") {
					const p = perTask.get(e.task) ?? { turnMs: 0, errorTurns: 0, abortedTurns: 0, errorMs: 0 };
					p.turnMs += typeof e.durMs === "number" ? e.durMs : 0;
					// An aborted turn is a failed turn: pi writes the same `error` diagnostic on it
					// that it writes on a connection failure (docs/schema.md §14: `error` is absent
					// only when the turn did not fail). Counting strictly outcome === "error" hid
					// every abort — on this machine's 126 logs, 76 v3 aborts, 43 of them burning
					// 10s+ — and a session whose only failure was an abort printed `- none recorded`.
					const ec = (e as { error?: { class?: string; message?: string } }).error;
					const diag = typeof ec?.message === "string" ? [ec.class, ec.message].filter(Boolean).join(": ") : undefined;
					if (e.outcome === "error" || (e.outcome === "aborted" && diag !== undefined)) {
						p.errorTurns += 1;
						p.errorMs += typeof e.durMs === "number" ? e.durMs : 0;
						if (e.outcome === "aborted") p.abortedTurns += 1;
						if (diag !== undefined) {
							const rec = causeAgg.get(diag) ?? { count: 0, aborted: e.outcome === "aborted", first: typeof e.ts === "number" ? e.ts : 0 };
							rec.count += 1;
							// The same text arriving as a real error outranks an abort of the same words.
							if (e.outcome === "error") rec.aborted = false;
							causeAgg.set(diag, rec);
						}
					}
					perTask.set(e.task, p);
				}
				const usage = e.usage as Record<string, number | Record<string, unknown>> | undefined;
				const prompt = usage ? (Number(usage.input) || 0) + (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0) : 0;
				if (prompt > 0) ctxSeries.push({ ts: e.ts ?? 0, task: typeof e.task === "number" ? e.task : undefined, turn: typeof e.turn === "number" ? e.turn : undefined, prompt });
				const cost = (e.usage as Record<string, number | Record<string, unknown>> | undefined)?.cost;
				if (typeof cost === "number" && cost > 0) {
					costTotal += cost;
					costSeen = true;
				} else if (cost !== undefined && typeof cost === "object") {
					costEstimateSeen = true;
				}
				break;
			}
			case "tool": {
				if (e.phase === "start") {
					startIds.add(String(e.id ?? ""));
					// A4-b: read the path off the args on the START row (`args` never reaches the
					// end row). Attribute by the row's own `item` (0 = unattributed). The call is
					// counted whether or not a path is present, so a redacted session is not a zero.
					const tname = String(e.name ?? "");
					const isWrite = WRITE_TOOLS.has(tname);
					const isRead = READ_TOOLS.has(tname);
					if (isWrite || isRead) {
						const bucket = typeof e.item === "number" ? e.item : 0;
						const rec =
							filesAgg.get(bucket) ??
							({ writes: new Map<string, number>(), reads: new Map<string, number>(), failed: new Map<string, number>(), writeCalls: 0, readCalls: 0 } as { writes: Map<string, number>; reads: Map<string, number>; failed: Map<string, number>; writeCalls: number; readCalls: number });
						if (isWrite) rec.writeCalls += 1;
						else rec.readCalls += 1;
						const args = e.args as { path?: unknown } | undefined;
						const path = args && typeof args.path === "string" && args.path ? args.path : undefined;
						if (path) {
							const m = isWrite ? rec.writes : rec.reads;
							m.set(path, (m.get(path) ?? 0) + 1);
							if (isWrite) pendingWrites.set(String(e.id ?? ""), { bucket, path });
						}
						filesAgg.set(bucket, rec);
					}
					break;
				}
				if (e.phase !== "end") break;
				endIds.add(String(e.id ?? ""));
				// Demote a tentatively-folded write whose end row reports failure: the file was
				// attempted, not changed. It is moved to `failed` rather than erased, so the attempt
				// stays visible and the call count keeps adding up.
				{
					const pw = pendingWrites.get(String(e.id ?? ""));
					if (pw !== undefined) {
						pendingWrites.delete(String(e.id ?? ""));
						if (e.isError) {
							const rec = filesAgg.get(pw.bucket);
							if (rec) {
								const left = (rec.writes.get(pw.path) ?? 0) - 1;
								if (left > 0) rec.writes.set(pw.path, left);
								else rec.writes.delete(pw.path);
								rec.failed.set(pw.path, (rec.failed.get(pw.path) ?? 0) + 1);
							}
						}
					}
				}
				const outText = typeof e.out === "string" ? e.out : "";
				// For a failed command the first line is often not where the reason
				// lives (chained commands, test summary at the tail) — capture the last
				// non-empty line too so the digest's "last failures" points at the cause.
				const outTailLine = outText
					.split("\n")
					.map((l) => l.trim())
					.filter(Boolean)
					.pop();
				if (typeof e.task === "number" && typeof e.durMs === "number" && e.durMs > 0) {
					toolMsByTask.set(e.task, (toolMsByTask.get(e.task) ?? 0) + e.durMs);
				}
				if (listEverSeen) {
					callsAfterList += 1;
					if (e.item !== undefined && e.item !== null) attributedAfterList += 1;
				}
				tools.push({
					name: String(e.name ?? "?"),
					task: e.task ?? 0,
					item: e.item,
					ts: e.ts ?? 0,
					durMs: typeof e.durMs === "number" ? e.durMs : undefined,
					wallMs: typeof e.wallMs === "number" ? e.wallMs : undefined,
					isError: !!e.isError,
					exitCode: typeof e.exitCode === "number" ? e.exitCode : undefined,
					outBytes: typeof e.outBytes === "number" ? e.outBytes : undefined,
					...(outText ? { outFirst: outText.split("\n")[0] } : {}),
					...(outTailLine ? { outTail: outTailLine } : {}),
				});
				break;
			}
			case "todo": {
				listEverSeen = true;
				if (typeof e.ts === "number") todoRowTs.push(e.ts);
				const items = e.items as Array<Record<string, unknown>> | undefined;
				if (!Array.isArray(items)) break;
				const seen = new Set<number>();
				items.forEach((it, i) => {
					const id = typeof it.id === "number" ? it.id : i + 1;
					seen.add(id);
					const prev = itemsById.get(id);
					const status = typeof it.status === "string" ? it.status : prev?.status ?? "pending";
					// A4-a: fold one move whenever the observed status differs from the last one for
					// this item. An unseen item enters at "pending" (the model's start state), so an
					// item first listed directly as in_progress still records pending → in_progress.
					// Always track the latest observed status (even on a no-move snapshot) so a later
					// drop of a never-advanced (still-pending) item is still folded as pending → dropped.
					const from = lastStatusById.get(id) ?? "pending";
					if (status !== from) transitions.push({ id, from, to: status, ts: e.ts ?? 0, task: e.task ?? 0 });
					lastStatusById.set(id, status);
					itemsById.set(id, {
						id,
						text: typeof it.text === "string" ? it.text : prev?.text ?? "",
						status,
						elapsedMs: typeof it.elapsedMs === "number" ? it.elapsedMs : prev?.elapsedMs ?? 0,
						dropped: false,
					});
				});
				// An item that vanished from the list was cleared away; its timing is a fact
				// that already happened, so it is marked rather than deleted (protocol I8).
				for (const [id, it] of itemsById) {
					if (seen.has(id)) continue;
					if (!it.dropped) {
						const last = lastStatusById.get(id);
						// A4-a: clearing an UNFINISHED item is a real abandonment move → fold once.
						// Clearing a completed item is list bookkeeping, not a status transition → skip.
						if (last && last !== "completed") {
							transitions.push({ id, from: last, to: "dropped", ts: e.ts ?? 0, task: e.task ?? 0 });
							lastStatusById.set(id, "dropped");
						}
						it.dropped = true;
					}
				}
				break;
			}
			case "evidence": {
				// One evidence package, appended in the same syscall as its completed
				// todo row. Collect the length + checkable leads only; the body (if any)
				// stays in the JSONL. No cross-item interpretation is attempted here.
				evidenceRecords.push({
					item: typeof e.item === "number" ? e.item : undefined,
					textChars: typeof e.textChars === "number" ? e.textChars : 0,
					...(typeof e.commit === "string" && e.commit ? { commit: e.commit } : {}),
					...(typeof e.exitCode === "number" ? { exitCode: e.exitCode } : {}),
					ts: e.ts ?? 0,
					task: typeof e.task === "number" ? e.task : undefined,
				});
				break;
			}
			case "checkpoint": {
				const op = String((e as { op?: string }).op ?? "");
				if (op in checkpointCounts) checkpointCounts[op as keyof typeof checkpointCounts] += 1;
				const cid = typeof e.item === "number" ? e.item : (e as { itemId?: number }).itemId;
				if (op === "deactivate" && typeof cid === "number") ckptDeactivated.add(cid);
				const sig = (e as { signal?: { kind?: string; value?: string } }).signal;
				if ((op === "create" || op === "modify") && typeof cid === "number" && typeof sig?.kind === "string") {
					const key = `${sig.kind}:${typeof sig.value === "string" ? sig.value.slice(0, 40) : "?"}`;
					const prev = ckptDeclared.get(cid);
					if (prev === undefined) {
						ckptDeclared.set(cid, key);
						ckptKinds.set(sig.kind, (ckptKinds.get(sig.kind) ?? 0) + 1);
					} else if (prev !== key) {
						// re-declared to a different boundary: the item counts once, under its latest kind
						const oldKind = prev.slice(0, prev.indexOf(":"));
						ckptKinds.set(oldKind, Math.max(0, (ckptKinds.get(oldKind) ?? 1) - 1));
						ckptDeclared.set(cid, key);
						ckptKinds.set(sig.kind, (ckptKinds.get(sig.kind) ?? 0) + 1);
					}
				}
				if (op === "fire") {
					const trig = (e as { trigger?: string }).trigger;
					checkpointFires.push({
						trigger: trig,
						itemId: typeof e.item === "number" ? e.item : typeof (e as { itemId?: number }).itemId === "number" ? (e as { itemId?: number }).itemId : undefined,
						ts: e.ts ?? 0,
						task: typeof e.task === "number" ? e.task : undefined,
					});
					if (trig === "signal" && typeof cid === "number") ckptSignalFired.add(cid);
				}
				break;
			}
			case "evidence_failed": {
				evidenceFailed += 1;
				const reason = (e as { reason?: string }).reason;
				if (typeof reason === "string" && reason) lastEvidenceFailedReason = reason;
				break;
			}
			case "compact":
				compaction.runs += 1;
				if (typeof e.ts === "number") compaction.at.push(e.ts);
				break;
			case "compact_failed": {
				// pi answers a premature `/compact` with "Nothing to compact (session too
				// small)" — that is an empty answer, not a breakage, and counting it as a
				// failure puts "1 failed" on the first digest a new user ever reads. An
				// abort is likewise a no-op. Only the rest is a real failure.
				const err = typeof e.error === "string" && e.error ? e.error : undefined;
				const noop = e.aborted === true || (err !== undefined && /nothing to compact/i.test(err));
				if (noop) {
					compaction.skipped += 1;
					if (err) compaction.lastSkip = err;
				} else {
					compaction.failed += 1;
					if (err) compaction.lastError = err;
				}
				break;
			}
			case "settle": {
				const index = e.task ?? tasks.length + 1;
				const p = perTask.get(index);
				const tm = toolMsByTask.get(index);
				tasks.push({
					index,
					ms: typeof e.taskMs === "number" ? e.taskMs : 0,
					turns: typeof e.turns === "number" ? e.turns : 0,
					tools: typeof e.tools === "number" ? e.tools : 0,
					tokens: tokensOf(e.tokens),
					aborted: !!e.aborted,
					...(p && p.turnMs > 0 ? { turnMs: p.turnMs } : {}),
					...(tm !== undefined ? { toolMs: tm } : {}),
					...(p && p.errorTurns > 0 ? { errorTurns: p.errorTurns, errorMs: p.errorMs, ...(p.abortedTurns > 0 ? { abortedTurns: p.abortedTurns } : {}) } : {}),
					...(p?.model ? { model: p.model } : {}),
				});
				if (typeof e.ts === "number") settleTs.set(index, e.ts);
				break;
			}
		}
	}

	// Wall-clock facts the task sums hide: the real span, and settled tasks whose
	// intervals overlap (a restart lets an old process and a new one write the same
	// file side by side — summing taskMs then double-counts the shared minutes).
	const settled = tasks.filter((t) => taskStartTs.has(t.index) && settleTs.has(t.index));
	const intervals = settled
		.map((t) => ({ index: t.index, from: taskStartTs.get(t.index) ?? 0, to: settleTs.get(t.index) ?? 0 }))
		.sort((a, b) => a.from - b.from);
	const overlaps: Array<{ a: number; b: number; ms: number }> = [];
	for (let i = 0; i < intervals.length; i += 1) {
		for (let j = i + 1; j < intervals.length; j += 1) {
			const o = Math.min(intervals[i].to, intervals[j].to) - Math.max(intervals[i].from, intervals[j].from);
			if (o > 0) overlaps.push({ a: intervals[i].index, b: intervals[j].index, ms: o });
		}
	}
	// Session idle (K): the wall time the agent sat between one settled task and the
	// next instruction — genuinely not working, distinct from in-task wait or a running
	// tool. Estimated from the ordered settled intervals only; an unfinished tail is not
	// counted (its idle is unknown, not zero).
	//
	// A gap can still contain work: a task that started inside it and never settled wrote turns
	// and tool calls there, yet it contributes no interval, so the gap counted as pure waiting
	// (055: 7m59s of a killed task folded into "not working"). The measured ms stays as it was —
	// changing the number would break comparison with digests already read — but how much of the
	// window was actually busy is reported alongside it.
	const taskWindow = new Map<number, { from: number; to: number }>();
	for (const ev of events) {
		if (typeof ev.task === "number" && typeof ev.ts === "number") {
			const w = taskWindow.get(ev.task) ?? { from: ev.ts, to: ev.ts };
			if (ev.ts < w.from) w.from = ev.ts;
			if (ev.ts > w.to) w.to = ev.ts;
			taskWindow.set(ev.task, w);
		}
	}
	const settledIdx = new Set(intervals.map((iv) => iv.index));
	const openWindows = [...taskWindow.entries()].filter(([id]) => !settledIdx.has(id)).map(([, w]) => w);
	let idleMs = 0;
	let idleMaxMs = 0;
	let idleGaps = 0;
	let busyGaps = 0;
	let busyMs = 0;
	for (let i = 0; i < intervals.length - 1; i += 1) {
		const from = intervals[i].to;
		const to = intervals[i + 1].from;
		const g = to - from;
		if (g > 0) {
			idleMs += g;
			idleGaps += 1;
			if (g > idleMaxMs) idleMaxMs = g;
			let inside = 0;
			for (const w of openWindows) inside += Math.max(0, Math.min(to, w.to) - Math.max(from, w.from));
			if (inside > 0) {
				busyGaps += 1;
				busyMs += Math.min(inside, g);
			}
		}
	}
	const firstPromptTs = [...taskStartTs.values()].sort((a, b) => a - b)[0];
	const lastSettleTs = [...settleTs.values()].sort((a, b) => a - b).pop();
	const spanMs = firstPromptTs !== undefined && lastSettleTs !== undefined ? lastSettleTs - firstPromptTs : undefined;
	const tasksWithTokens = tasks.filter((t) => t.tokens.total > 0).length;

	return {
		sid: first?.sid ?? fallback.sid ?? "unknown",
		date: dayStamp(first?.ts),
		// deterministic: same file => same digest bytes
		generatedAt: last?.ts ?? Date.now(),
		model,
		provider,
		...(modelsSeen.length > 1 ? { modelsSeen } : {}),
		...(switches.length > 0 ? { switches } : {}),
		...(providersSeen.length > 1 ? { providersSeen } : {}),
		// Prompt sizes actually sent, in log order. Only what the usage rows carry: no window limit
		// is known from the log, so nothing here is expressed as a share of the context.
		...(ctxSeries.length > 0
			? {
					context: (() => {
						const peak = ctxSeries.reduce((m, s) => (s.prompt > m.prompt ? s : m), ctxSeries[0]);
						return {
							turns: ctxSeries.length,
							first: ctxSeries[0].prompt,
							last: ctxSeries[ctxSeries.length - 1].prompt,
							peak: peak.prompt,
							peakTs: peak.ts,
							...(peak.task !== undefined ? { peakTask: peak.task } : {}),
							...(peak.turn !== undefined ? { peakTurn: peak.turn } : {}),
						};
					})(),
				}
			: {}),
		cwd,
		...(sessionFile ? { sessionFile } : {}),
		events: events.length,
		tasks,
		tools,
		todos: [...itemsById.values()],
		// A4 read-only projections (absent when nothing was recorded, so "no section" = "no signal")
		...(transitions.length > 0 ? { transitions } : {}),
		...(filesAgg.size > 0
			? {
					filesByItem: [...filesAgg.entries()].map(
						([item, a]): ItemFiles => ({
							item,
							writes: [...a.writes.entries()].map(([path, count]) => ({ path, count })),
							reads: [...a.reads.entries()].map(([path, count]) => ({ path, count })),
							failed: [...a.failed.entries()].map(([path, count]) => ({ path, count })),
							writeCalls: a.writeCalls,
							readCalls: a.readCalls,
						}),
					),
				}
			: {}),
		// wire v3 anomaly sources (absent when empty, so "no line" = "nothing happened")
		...(pids.size > 1
			? {
					pids: [...pids].sort((a, b) => a - b),
					writers: [...pidRanges.entries()]
						.map(([pid, r]) => ({ pid, first: r.first, last: r.last }))
						.sort((a, b) => a.first - b.first),
				}
			: {}),
		...(causeAgg.size > 0
			? {
					errorCauses: [...causeAgg.entries()]
						.map(([cause, v]) => ({ cause, count: v.count, aborted: v.aborted }))
						// Endpoint failures lead, then frequency, then first appearance: an abort
						// that trails a real timeout must not bury it, but it must not disappear either.
						.sort((a, b) => Number(a.aborted) - Number(b.aborted) || b.count - a.count),
				}
			: {}),
		...(idleGaps > 0 ? { idle: { ms: idleMs, maxMs: idleMaxMs, gaps: idleGaps, ...(busyGaps > 0 ? { busyGaps, busyMs } : {}) } } : {}),
		...(checkpointCounts.fire > 0 || checkpointCounts.create > 0
			? {
					checkpoints: {
						...checkpointCounts,
						fires: checkpointFires,
						todoRowTs,
						declared: ckptDeclared.size,
						kinds: [...ckptKinds.entries()].filter(([, n]) => n > 0).map(([kind, n]) => ({ kind, n })),
						signalMatched: ckptSignalFired.size,
						deactivatedNeverFired: [...ckptDeactivated].filter((id) => !ckptSignalFired.has(id)).length,
					},
				}
			: {}),
		...(evidenceFailed > 0 ? { evidenceFailed: { count: evidenceFailed, lastReason: lastEvidenceFailedReason } } : {}),
		...(evidenceRecords.length > 0
			? {
					evidence: {
						records: evidenceRecords,
						checkable: evidenceRecords.filter((r) => r.commit !== undefined || r.exitCode !== undefined).length,
						// E (0.3.3): split lead strength. A commit hash is checkable against the
						// repo; a bare exit code only shows a command ran and exited, not that it
						// asserted the right thing — the reports' "裸 exitCode 被当强证据".
						commitBacked: evidenceRecords.filter((r) => r.commit !== undefined).length,
						exitOnly: evidenceRecords.filter((r) => r.commit === undefined && r.exitCode !== undefined).length,
					},
				}
			: {}),
		...(settled.length > 0
			? {
					timeline: {
						...(spanMs !== undefined ? { spanMs } : {}),
						overlaps,
					},
				}
			: {}),
		...(costSeen && costTotal > 0
			? { costNote: `cost ≈ ${costTotal.toFixed(4)} (sum of reported per-turn usage)` }
			: tasksWithTokens > 0
				? {
						costNote: costEstimateSeen
							? "cost: not shown — the log carries per-turn cost estimates (a local figure, not a provider bill); the digest does not price tokens"
							: "cost: not recorded — the endpoints seen reported no usage cost",
					}
				: {}),
		quality: {
			started: startIds.size,
			calls: tools.length,
			unfinished: [...startIds].filter((id) => !endIds.has(id)).length,
			attributed: tools.filter((t) => t.item !== undefined).length,
			// Only emitted when some calls happened before any list existed — that is the whole
			// point: without it a 48% overall reads as "attribution is broken".
			afterList: callsAfterList > 0 && callsAfterList < tools.length ? { calls: callsAfterList, attributed: attributedAfterList } : undefined,
			tasksWithTokens: tasks.filter((t) => t.tokens.total > 0).length,
			// A prompt with no settle is a task that never closed (killed, crashed, still
			// running). It is not zero-duration — it is unknown, and must be said out loud.
			prompts,
			unsettled: Math.max(0, prompts - tasks.length),
			// Absent when no compaction happened at all, so "no line" means "no compaction"
			// rather than a fabricated zero.
			compaction: compaction.runs + compaction.failed + compaction.skipped > 0 ? compaction : undefined,
			integrity,
		},
	};
}

/** What a fresh process needs from an existing log before it appends: the task counter. */
export interface ResumeState {
	/** next task index this process must use */
	nextTask: number;
	tasks: number;
	lastTaskMs: number;
}

export function resumeState(logPath: string): ResumeState {
	const events = parseLog(readFileSync(logPath, "utf8"));
	let maxTask = 0;
	let tasks = 0;
	let lastTaskMs = 0;
	for (const e of events) {
		if (typeof e.task === "number" && e.task > maxTask) maxTask = e.task;
		if (e.t === "settle") {
			tasks += 1;
			lastTaskMs = typeof e.taskMs === "number" ? e.taskMs : lastTaskMs;
		}
	}
	return { nextTask: maxTask + 1, tasks, lastTaskMs };
}

/** Rebuild the digest text from a JSONL path. Throws only if the file is unreadable. */
export function rebuildDigest(logPath: string, fallback: Partial<DigestInput> = {}): string {
	return replayLog(logPath, fallback).text;
}

/**
 * Replay a file and hand back both the rendered digest and the integrity report,
 * so a caller (a slash command, a test) can warn about damage instead of printing a
 * digest that looks complete.
 */
export function replayLog(logPath: string, fallback: Partial<DigestInput> = {}): { text: string; integrity: LogIntegrity } {
	const { events, integrity } = parseLogDetailed(readFileSync(logPath, "utf8"));
	return { text: buildDigest(aggregate(events, fallback, integrity)), integrity };
}
