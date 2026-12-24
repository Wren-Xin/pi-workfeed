/**
 * pi-workfeed · todo — a todo tool with per-item timing and mandatory checkpoints.
 *
 * The list is model-facing state; it is persisted in two places on purpose:
 *   - tool result `details`   → correct after /fork and /tree (branch replay)
 *   - `pi.appendEntry` custom  → survives compaction, which drops old messages
 *
 * Every *state change* is published on the extension event bus as
 * `workfeed:todo`, so the journal extension can attribute turns, tool calls and
 * tokens to the item that was in progress at that moment. UI ticks (the 2s status
 * line repaint) never publish: an unchanged list emits nothing.
 *
 * Checkpoints (wire v3, redefined in 0.4): every tracked item carries one, and the
 * model MUST declare it — an omitted or incomplete one makes action=write REFUSE the
 * whole write (no auto-default, nothing partial). A checkpoint has two types:
 *   - boundary: `signal {kind: tool|command|pattern, value}` — the model's own guess at
 *     "this step means the work is at its edge"; reaching it is a subjective boundary.
 *   - count:    `fallback` (turns) and/or `afterMs` (wall-clock) — objective bounds that
 *     fire when nothing changed for N turns / T ms, independent of content.
 * At least one of each type is required (a usable signal + one or both count bounds).
 * A checkpoint is ONE-SHOT: it fires at most once per armed period (trigger `signal`,
 * `turns` or `time`), then disarms and stays silent until the model responds. A real
 * response — a status move, a completion, or a re-declaration of this item's checkpoint —
 * re-arms it (the "check whether this is done; if not, re-set the watch" loop). Every
 * lifecycle step lands in the JSONL as a `t:"checkpoint"` row: create / modify (signature
 * changed) / rearm (a paused watch re-armed) / deactivate / fire. Digest metrics read them.
 *
 * Environment:
 *   PI_WORKFEED_TODO_OFF=1        disable this extension
 *   PI_WORKFEED_CHECKPOINT_OFF=1  keep checkpoints mandatory but never fire
 *                                 (lifecycle rows are still written)
 *   PI_WORKFEED_CHECKPOINT_ROUNDS legacy default turn bound used only when
 *                                 reconstructing pre-0.4 entries that had no bound (3)
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import * as sink from "../journal/sink.ts";

type TodoStatus = "pending" | "in_progress" | "completed";

/** The boundary signal a checkpoint watches for — required on every write (see validateCheckpointForWrite). */
interface CheckpointSignal {
	kind: "tool" | "command" | "pattern";
	value: string;
}

interface Checkpoint {
	/**
	 * boundary type (0.4): the model's own guess at "this step means the work is
	 * reaching its edge". Required on every write; kept optional in the type only so
	 * legacy pre-v4 entries reconstructed from disk do not break the watch.
	 */
	signal?: CheckpointSignal;
	/** count type (0.4): turn bound — fire once after this many turns without a real change */
	fallback?: number;
	/** count type (0.4): time bound — fire once after this many wall-clock ms without a real change */
	afterMs?: number;
}

interface Todo {
	id: number;
	text: string;
	status: TodoStatus;
	/** start of the current in_progress stretch (ms), cleared when it ends */
	startedAt?: number;
	/** accumulated in_progress time (ms) */
	elapsedMs: number;
	/** required since 0.4 (enforced on write): boundary signal + at least one count bound */
	checkpoint: Checkpoint;
	/**
	 * Checkable leads from the completion evidence, set ONCE at a successful complete and
	 * never again (evidence is locked: revision would mean forgery). Body text lives only in
	 * the `t:"evidence"` row; here we keep the short leads the list can surface read-only.
	 * Absence means no evidence package was carried (neutral, not a failure).
	 */
	evidence?: { commit?: string; exitCode?: number; textChars: number };
}

/** Process-local watch state per item id; reconstructed checkpoints survive restarts, counters do not. */
interface Watch {
	/** turns since the last todo state change while this item was active */
	roundsSinceUpdate: number;
	/** a matching signal was observed since the last update/fire */
	signalSeen: boolean;
	/** number of times this checkpoint fired (digest counts lifecycle rows, not this) */
	fires: number;
	/**
	 * one-shot gate (0.4 checkpoint redefinition): a checkpoint fires at most once,
	 * then disarms. It re-arms only when the model actually responds — a real todo
	 * change (see publish) — which is the "re-set the checkpoint / record progress"
	 * the reminder asks for. While disarmed it observes nothing and cannot fire.
	 */
	armed: boolean;
	/** wall-clock ms of the last real response / (re)declaration; the `afterMs` bound is measured from this */
	lastRespondedAt: number;
}

interface TodoDetails {
	action: "write" | "update" | "list" | "clear" | "complete";
	todos: Todo[];
	nextId: number;
	error?: string;
	/** Items omitted by a partial write. The write was still applied; this is a warning, not a rejection. */
	dropped?: Array<{ id: number; text: string; elapsedMs: number }>;
	/** ids passed to action=update or action=complete that no longer exist in the list */
	unresolvedIds?: number[];
	/** true when a complete carried evidence and it was persisted atomically with the todo row */
	evidenceRecorded?: boolean;
	/** ids whose status change was refused by the completed-is-terminal guard */
	lockedIds?: number[];
	/** ids an `action=update` tried to finish; refused — completion must go through action=complete */
	refusedCompletedIds?: number[];
	/** ids completed from `pending` with no in_progress interval, so elapsed was not attributed */
	unattributedIds?: number[];
	/** id auto-advanced to in_progress after a complete, so later tool calls stay attributed */
	advancedTo?: number;
}

/** Optional, example-only fields for a completion evidence package. */
interface EvidenceInput {
	/** free-text evidence body; the primary payload */
	text?: string;
	/** a commit hash the reviewer can check (example field, optional) */
	commit?: string;
	/** test process exit code (example field, optional) */
	exitCode?: number;
}

const CUSTOM_TYPE = "workfeed:todo";

/** Checkpoints are mandatory: every item gets one, this is the shape. */
const CheckpointParams = Type.Object({
	signal: Type.Object(
		{
			kind: StringEnum(["tool", "command", "pattern"] as const, {
				description:
					"'tool' = a tool call with this name marks progress; 'command' = a bash/powershell command containing this substring; 'pattern' = tool output matching this regex (up to 120 chars)",
			}),
			value: Type.String({ minLength: 1, maxLength: 120, description: "the tool name, command substring or regex to watch for" }),
		},
		{ description: "boundary type (required): a signal the model declares as this item's completion edge — reaching it fires the watch once" },
	),
	fallback: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 20, description: "count type: turn bound — fire once after this many turns with no real change (give this and/or afterMs)" }),
	),
	afterMs: Type.Optional(
		Type.Integer({ minimum: 1000, maximum: 7200000, description: "count type: wall-clock bound — fire once after this many ms with no real change (give this and/or fallback)" }),
	),
});

const AFTER_MS_MIN = 1000;
const AFTER_MS_MAX = 7_200_000;

const FALLBACK_ROUNDS = Math.max(1, Math.min(20, Number(process.env.PI_WORKFEED_CHECKPOINT_ROUNDS ?? 3) || 3));
const CHECKPOINT_OFF = process.env.PI_WORKFEED_CHECKPOINT_OFF === "1";
const CONTENT_OK = process.env.PI_WORKFEED_CONTENT !== "0";

/** Validate a declared pattern signal: bounded regex or the tool result says so. */
function normalizeSignal(raw: unknown): CheckpointSignal | undefined {
	const s = raw as { kind?: string; value?: string } | undefined;
	if (!s || (s.kind !== "tool" && s.kind !== "command" && s.kind !== "pattern")) return undefined;
	const value = String(s.value ?? "").slice(0, 120);
	if (!value) return undefined;
	if (s.kind === "pattern") {
		if (!CONTENT_OK) return undefined; // honest degradation: content is off, the regex can never match
		try {
			// eslint-disable-next-line no-new
			new RegExp(value);
		} catch {
			return undefined;
		}
	}
	return { kind: s.kind, value };
}

const clampFallback = (n: unknown): number | undefined =>
	n != null && Number.isFinite(Number(n)) ? Math.max(1, Math.min(20, Math.trunc(Number(n)))) : undefined;
const clampAfterMs = (n: unknown): number | undefined =>
	n != null && Number.isFinite(Number(n)) ? Math.max(AFTER_MS_MIN, Math.min(AFTER_MS_MAX, Math.trunc(Number(n)))) : undefined;

/**
 * Reconstruct path only: normalize a persisted checkpoint without enforcing the 0.4
 * contract. Entries written before the two-type rule may lack a signal or any bound; keep
 * the watch working by leaving a legacy turn bound. New writes go through
 * validateCheckpointForWrite, which is strict.
 */
function normalizeCheckpoint(raw: unknown): Checkpoint {
	const c = raw as { signal?: unknown; fallback?: number; afterMs?: number } | undefined;
	const cp: Checkpoint = {};
	const signal = normalizeSignal(c?.signal);
	if (signal) cp.signal = signal;
	const fb = clampFallback(c?.fallback);
	if (fb != null) cp.fallback = fb;
	const ms = clampAfterMs(c?.afterMs);
	if (ms != null) cp.afterMs = ms;
	// a pre-0.4 entry with no bounds at all: keep a safe turn bound so it still watches
	if (cp.fallback == null && cp.afterMs == null) cp.fallback = FALLBACK_ROUNDS;
	return cp;
}

/**
 * Write-time contract (0.4): a checkpoint MUST carry both types — a usable boundary
 * signal AND at least one count bound (fallback turns and/or afterMs time). Returns the
 * normalized checkpoint on success, or a reason the model must fix. This is what makes the
 * checkpoint blocking rather than defaulted: the model owns the decision, so it must declare it.
 */
function validateCheckpointForWrite(raw: unknown): { ok: true; checkpoint: Checkpoint } | { ok: false; reason: string } {
	const c = raw as { signal?: unknown; fallback?: number; afterMs?: number } | undefined;
	if (!c || typeof c !== "object") return { ok: false, reason: "no checkpoint declared" };
	const signal = normalizeSignal(c.signal);
	if (!signal) {
		const s = c.signal as { kind?: string; value?: string } | undefined;
		if (!s || !s.kind) return { ok: false, reason: "missing boundary signal — declare checkpoint.signal {kind: tool|command|pattern, value}" };
		if (!String(s.value ?? "").trim()) return { ok: false, reason: "boundary signal has an empty value" };
		return { ok: false, reason: `boundary signal unusable (bad kind/regex, or pattern suppressed by PI_WORKFEED_CONTENT=0): ${JSON.stringify(s).slice(0, 80)}` };
	}
	const fb = clampFallback(c.fallback);
	const ms = clampAfterMs(c.afterMs);
	if (fb == null && ms == null) return { ok: false, reason: "missing count bound — give checkpoint.fallback (turns 1-20) and/or checkpoint.afterMs (ms)" };
	const checkpoint: Checkpoint = { signal };
	if (fb != null) checkpoint.fallback = fb;
	if (ms != null) checkpoint.afterMs = ms;
	return { ok: true, checkpoint };
}

const Params = Type.Object({
	action: StringEnum(["write", "update", "list", "clear", "complete"] as const),
	todos: Type.Optional(
		Type.Array(
			Type.Object({
				text: Type.String({ description: "One-line task description, verb first" }),
				status: Type.Optional(StringEnum(["pending", "in_progress", "completed"] as const)),
				checkpoint: Type.Optional(
					// Required in effect since 0.4: action=write REFUSES the whole write when a
					// tracked (pending/in_progress) item omits this or declares it without both
					// types. The schema stays lenient so every rejection returns a readable tool
					// message (see validateCheckpointForWrite) instead of a raw schema error.
					Type.Object(
						{
							signal: Type.Optional(
								Type.Object({
									kind: StringEnum(["tool", "command", "pattern"] as const, {
										description: "'tool' | 'command' | 'pattern' — the boundary signal: what the model treats as this item's completion edge",
									}),
									value: Type.String({ minLength: 1, maxLength: 120, description: "tool name / command substring / output regex" }),
								}),
							),
							fallback: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "count bound: turns without a real change before the watch fires once" })),
							afterMs: Type.Optional(Type.Integer({ minimum: AFTER_MS_MIN, maximum: AFTER_MS_MAX, description: "count bound: wall-clock ms without a real change before the watch fires once" })),
						},
						{ description: "REQUIRED (enforced on write): one boundary signal + at least one count bound (fallback turns and/or afterMs)" },
					),
				),
			}),
			{ description: "Complete list for action=write; missing status means pending; every tracked item must declare a full checkpoint (signal + fallback and/or afterMs) or the write is refused" },
		),
	),
	updates: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.Integer({ minimum: 1, description: "Item id from action=list" }),
				status: StringEnum(["pending", "in_progress", "completed"] as const),
			}),
			{ description: "Status-only changes for action=update; text and timing are preserved" },
		),
	),
	id: Type.Optional(
		Type.Integer({ minimum: 1, description: "Item id to complete, from action=list (action=complete only)" }),
	),
	ids: Type.Optional(
		Type.Array(Type.Integer({ minimum: 1 }), {
			description: "Item ids to complete in ONE action=complete call; use id for a single item. Evidence, if given, is attached to each completed id.",
		}),
	),
	auto_next: Type.Optional(
		Type.Boolean({
			description:
				"action=complete: after finishing, promote the lowest-id pending item to in_progress so subsequent tool calls stay attributed (default true; pass false to disable)",
		}),
	),
	evidence: Type.Optional(
		Type.Object(
			{
				text: Type.Optional(Type.String({ description: "Free-text evidence body — what was verified, how, and the result" })),
				commit: Type.Optional(Type.String({ description: "Example field: commit hash a reviewer can check" })),
				exitCode: Type.Optional(Type.Integer({ description: "Example field: test process exit code" })),
			},
			{
				description:
					"Optional evidence package. Free text is the point; commit/exitCode are example prompts only, not required. Written atomically with completion and locked at completion — it cannot be added or changed later.",
			},
		),
	),
});

function fmtDur(ms: number | undefined): string {
	if (!ms || ms < 0) return "0s";
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

/** Elapsed for one item: accumulated + the stretch still running. */
function itemElapsedMs(t: Todo, now = Date.now()): number {
	const base = t.elapsedMs || 0;
	return t.status === "in_progress" && t.startedAt ? base + (now - t.startedAt) : base;
}

/**
 * The one place a status change opens or closes a timing stretch. `write`,
 * `update` and `complete` all go through it, so they cannot drift into two
 * different meanings.
 *
 * E5 guard: `completed` is terminal. Once closed, a stretch cannot be reopened —
 * neither `update → in_progress` nor a `write` that re-sends the same text with a
 * lower status. This is the lock that stops a model (deepseek in particular)
 * from silently reopening finished work. Re-sending `completed` is a no-op and
 * is allowed, so appending to the list by re-sending it whole still works.
 *
 * Returns false when the guard refused the change (the item is untouched).
 */
function applyStatus(item: Todo, status: TodoStatus, now: number): boolean {
	if (item.status === "completed" && status !== "completed") return false;
	// leaving in_progress: close the running stretch
	if (item.status === "in_progress" && item.startedAt && status !== "in_progress") {
		item.elapsedMs = (item.elapsedMs || 0) + Math.max(0, now - item.startedAt);
		item.startedAt = undefined;
	}
	// entering in_progress: open a stretch
	if (status === "in_progress" && !item.startedAt) item.startedAt = now;
	// rolling back to pending keeps the timing: history is for review
	item.status = status;
	return true;
}

/** Ids are join keys, so recovery falls back to max+1, never to length+1. */
function maxIdOf(todos: Todo[]): number {
	return todos.reduce((m, t) => Math.max(m, t.id), 0);
}

/**
 * Wrap footer status text in the same faint intensity pi applies to its own footer line, so the
 * todo status reads like the journal status beside it. `ctx.ui.setStatus()` has no theme accessor
 * and pi does not dim extension statuses, so we carry the sequence `theme.fg("dim", …)` emits
 * (SGR 2 … 22;39). Only \r\n\t are stripped and ANSI is ignored for width, so layout is unaffected.
 */
const faint = (text: string): string => `\x1b[2m${text}\x1b[22;39m`;

function summarize(todos: Todo[], now = Date.now()): string {
	if (todos.length === 0) return "todo list is empty";
	const done = todos.filter((t) => t.status === "completed").length;
	const active = todos.find((t) => t.status === "in_progress");
	const total = todos.reduce((acc, t) => acc + itemElapsedMs(t, now), 0);
	const head = `${done}/${todos.length} done · ${fmtDur(total)} accumulated`;
	return active ? `${head} · in progress: ${active.text} (${fmtDur(itemElapsedMs(active, now))})` : head;
}

function listText(todos: Todo[], now = Date.now()): string {
	if (todos.length === 0) return "todo list is empty";
	const icon = (s: TodoStatus) => (s === "completed" ? "x" : s === "in_progress" ? ">" : "o");
	const evNote = (t: Todo) => {
		if (t.status !== "completed") return "";
		if (!t.evidence) return " [no evidence]";
		const leads = [
			t.evidence.commit ? t.evidence.commit.slice(0, 7) : "",
			t.evidence.exitCode !== undefined ? `exit ${t.evidence.exitCode}` : "",
			t.evidence.textChars > 0 ? `${t.evidence.textChars}c` : "",
		].filter(Boolean);
		return ` [evidence${leads.length ? ": " + leads.join(" ") : ""}]`;
	};
	const lines = todos.map((t) => {
		const el = itemElapsedMs(t, now);
		return `${icon(t.status)} ${t.text}${el ? ` (${fmtDur(el)})` : ""}${evNote(t)}`;
	});
	lines.push(summarize(todos, now));
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_WORKFEED_TODO_OFF === "1") return;

	let todos: Todo[] = [];
	let nextId = 1;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let lastCtx: ExtensionContext | undefined;
	/** signature of the state last published; equality means "nothing changed" */
	let lastSig = "";
	/** monotonic snapshot counter; consumers can drop duplicates by it */
	let rev = 0;
	/** process-local checkpoint watch state per item id (counters die with the process; the checkpoints themselves persist) */
	const watch = new Map<number, Watch>();
	/** last checkpoint signature per item, so lifecycle rows are written only on real changes */
	const lastCheckpointSig = new Map<number, string>();
	/** last per-item state signature, so a real change re-arms only the item(s) actually touched (Narrow A) */
	const lastItemSig = new Map<number, string>();

	const watchOf = (id: number): Watch => {
		let w = watch.get(id);
		if (!w) {
			w = { roundsSinceUpdate: 0, signalSeen: false, fires: 0, armed: true, lastRespondedAt: Date.now() };
			watch.set(id, w);
		}
		return w;
	};

	/** One `t:"checkpoint"` lifecycle row via the shared sink (never throws, never notifies twice). */
	const journalCheckpoint = (op: "create" | "modify" | "deactivate" | "fire" | "rearm", item: Todo | undefined, extra: Record<string, unknown> = {}) => {
		sink.write(
			{
				t: "checkpoint",
				op,
				...(item ? { itemId: item.id } : {}),
				...(item
					? {
							signal: item.checkpoint.signal,
							...(item.checkpoint.fallback != null ? { fallback: item.checkpoint.fallback } : {}),
							...(item.checkpoint.afterMs != null ? { afterMs: item.checkpoint.afterMs } : {}),
						}
					: {}),
				...extra,
			},
			3,
		);
	};

	/**
	 * Re-arm one item's own watch — the model's response to a fire ("not done yet, keep
	 * watching"). Emits a `rearm` row only on a real paused→armed transition, so the digest's
	 * re-armed count measures re-declares after a fire, not routine rewrites. (Narrow A: call
	 * this only for the item(s) a change actually touched.)
	 */
	const rearmWatch = (item: Todo) => {
		const w = watchOf(item.id);
		const wasPaused = !w.armed;
		w.armed = true;
		w.roundsSinceUpdate = 0;
		w.signalSeen = false;
		w.lastRespondedAt = Date.now();
		if (wasPaused) journalCheckpoint("rearm", item);
	};

	const checkpointSigOf = (item: Todo): string => JSON.stringify(item.checkpoint);

	/**
	 * Retire an item's checkpoint: one deactivate row + drop the process-local watch.
	 * Called wherever an item LEAVES the active set — completion (whatever action did
	 * it), clear, or a write that drops it.
	 */
	const retireCheckpoint = (item: Todo) => {
		journalCheckpoint("deactivate", item);
		watch.delete(item.id);
		lastCheckpointSig.delete(item.id);
	};

	/** What consumers care about: ids, texts, statuses and closed timing stretches. */
	const sigOf = () =>
		JSON.stringify({ n: nextId, t: todos.map((t) => [t.id, t.text, t.status, t.startedAt ?? 0, t.elapsedMs]) });

	/** An empty list is the resting state, not a change: startup stays silent. */
	lastSig = sigOf();

	/**
	 * Publish state so the journal can attribute events to an item.
	 * Emits only when the state actually changed — the consumer's view is exactly
	 * what was last emitted, so an identical snapshot would only add a duplicate
	 * line. Branch replay goes through the same rule.
	 */
	/** one item's state signature — the tuple that publish compares to decide "this item changed". */
	const itemSigOf = (t: Todo): string => JSON.stringify([t.text, t.status, t.startedAt ?? 0, t.elapsedMs]);

	const publish = (ctx: ExtensionContext) => {
		const sig = sigOf();
		if (sig === lastSig) return;
		lastSig = sig;
		rev += 1;
		// Narrow A (0.4): a real change is the model's response, but only for the
		// item(s) the change actually touched. Re-arm and restart the watch for a
		// still-active item whose own state changed; leave other paused checkpoints
		// paused and other counting watches counting. Touching item A must not revive
		// a reminder for item B that the model has not addressed.
		const seen = new Set<number>();
		for (const t of todos) {
			seen.add(t.id);
			const isig = itemSigOf(t);
			const changed = lastItemSig.get(t.id) !== isig;
			lastItemSig.set(t.id, isig);
			if (t.status === "in_progress" && changed) {
				rearmWatch(t);
			}
		}
		// forget state for items no longer in the list so a removed id cannot inherit an old signature
		for (const id of [...lastItemSig.keys()]) if (!seen.has(id)) lastItemSig.delete(id);
		pi.events.emit("workfeed:todo", { todos: todos.map((t) => ({ ...t })), nextId, rev, sessionId: ctx.sessionManager.getSessionId?.() });
	};

	const persist = () => {
		pi.appendEntry(CUSTOM_TYPE, { todos: todos.map((t) => ({ ...t })), nextId });
	};

	/**
	 * Rebuild from the active branch. Custom entries outrank tool details once
	 * they exist, because compaction drops messages but keeps custom entries.
	 * Checkpoints are normalized on the way in. Entries written before the two-type
	 * redesign may carry no checkpoint (or no bound); normalizeCheckpoint gives them a safe
	 * turn bound so the watch still works, while new writes are enforced strictly.
	 */
	const reconstruct = (ctx: ExtensionContext) => {
		// A `/new` (or fork) in the same process builds a fresh list: the per-id watch
		// counters and checkpoint signatures of the OLD list must not survive it, or the
		// next list's item #1 inherits stale rounds and its `create` is misread as
		// `modify`. Clear both, then reseed from what was actually rebuilt.
		watch.clear();
		lastCheckpointSig.clear();
		lastItemSig.clear();
		todos = [];
		nextId = 1;
		const branch = ctx.sessionManager.getBranch();
		for (const entry of branch) {
			if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
				const d = entry.data as { todos?: Todo[]; nextId?: number } | undefined;
				if (d?.todos) {
					todos = d.todos.map((t) => ({ ...t, elapsedMs: t.elapsedMs || 0, checkpoint: normalizeCheckpoint(t.checkpoint) }));
					nextId = d.nextId ?? maxIdOf(todos) + 1;
				}
				continue;
			}
			if (entry.type !== "message") continue;
			const msg = entry.message as { role?: string; toolName?: string; details?: unknown };
			if (msg.role !== "toolResult" || (msg.toolName !== "workfeed_todo" && msg.toolName !== "todo")) continue;
			const d = msg.details as TodoDetails | undefined;
			if (d?.todos) {
				todos = d.todos.map((t) => ({ ...t, elapsedMs: t.elapsedMs || 0, checkpoint: normalizeCheckpoint(t.checkpoint) }));
				nextId = d.nextId ?? maxIdOf(todos) + 1;
			}
		}
		renderStatus(ctx);
		// seed the checkpoint signatures so the first write after a restart does not
		// replay `create` rows for checkpoints that already exist on disk
		for (const t of todos) lastCheckpointSig.set(t.id, checkpointSigOf(t));
		publish(ctx);
	};

	/** UI only: repaint the status line. Runs every 2s, so it must never emit events. */
	const renderStatus = (ctx: ExtensionContext | undefined) => {
		if (!ctx) return;
		if (ctx.hasUI) {
			if (todos.length === 0) {
				ctx.ui.setStatus("workfeed-todo", "");
			} else {
				const done = todos.filter((t) => t.status === "completed").length;
				const active = todos.find((t) => t.status === "in_progress");
				const parts = [`${done}/${todos.length}`];
				if (active) parts.push(`> ${active.text.slice(0, 28)} ${fmtDur(itemElapsedMs(active))}`);
				ctx.ui.setStatus("workfeed-todo", faint(parts.join(" · ")));
			}
		}
	};

	const startTicker = (ctx: ExtensionContext) => {
		lastCtx = ctx;
		if (ticker || !ctx.hasUI) return;
		ticker = setInterval(() => renderStatus(lastCtx), 2000);
	};

	const stopTicker = () => {
		if (ticker) clearInterval(ticker);
		ticker = undefined;
	};

	pi.on("session_start", async (_event, ctx) => {
		reconstruct(ctx);
		startTicker(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => {
		reconstruct(ctx);
	});
	pi.on("session_shutdown", async () => {
		stopTicker();
	});

	// ---- checkpoint watch (wire v3, 0.4 semantics) ----
	// Signals are observed from the same pi events the journal sees. Only the
	// in_progress, still-armed checkpoints watch: the signal is the boundary trigger,
	// and once a checkpoint fires it disarms until the model re-arms it by acting on
	// the item (see the three-source gate in turn_end and rearmWatch in publish/write).

	const activeItems = () => todos.filter((t) => t.status === "in_progress");

	pi.on("tool_call", async (event) => {
		const e = event as { toolName?: string; input?: unknown };
		for (const item of activeItems()) {
			const sig = item.checkpoint.signal;
			if (!sig) continue;
			if (!watchOf(item.id).armed) continue;
			if (sig.kind === "tool" && e.toolName === sig.value) watchOf(item.id).signalSeen = true;
			if (sig.kind === "command" && (e.toolName === "bash" || e.toolName === "powershell")) {
				const cmd = (e.input as { command?: string } | undefined)?.command ?? "";
				if (typeof cmd === "string" && cmd.includes(sig.value)) watchOf(item.id).signalSeen = true;
			}
		}
	});

	pi.on("tool_execution_end", async (event) => {
		if (!CONTENT_OK) return;
		const e = event as { result?: { content?: Array<{ type?: string; text?: string }> } };
		const out = (e.result?.content ?? [])
			.filter((c) => c?.type === "text" && typeof c.text === "string")
			.map((c) => c.text as string)
			.join("\n");
		if (!out) return;
		for (const item of activeItems()) {
			const sig = item.checkpoint.signal;
			if (!sig || sig.kind !== "pattern") continue;
			if (!watchOf(item.id).armed) continue;
			try {
				if (new RegExp(sig.value).test(out)) watchOf(item.id).signalSeen = true;
			} catch {
				/* an invalid pattern was already rejected at declaration; never throw here */
			}
		}
	});

	pi.on("turn_end", async () => {
		for (const item of activeItems()) {
			const w = watchOf(item.id);
			if (!w.armed) continue; // already fired this round; re-arms only when the model acts on the item
			w.roundsSinceUpdate += 1;
			// One-shot, three sources (0.4). A checkpoint fires ONCE per armed period, then
			// DISARMS. Boundary type: the declared signal was reached (`signal`). Count type:
			// the turn bound (`turns`) or the wall-clock bound (`time`) was crossed with no real
			// change. Fire means "stop and check whether this work is done" — not "you forgot to
			// update the list". A real response re-arms it (see publish / write); silence is quiet.
			const bySignal = w.signalSeen && !!item.checkpoint.signal;
			const byTurns = item.checkpoint.fallback != null && w.roundsSinceUpdate >= item.checkpoint.fallback;
			const elapsedMs = Date.now() - w.lastRespondedAt;
			const byTime = item.checkpoint.afterMs != null && elapsedMs >= item.checkpoint.afterMs;
			if (!bySignal && !byTurns && !byTime) continue;
			const trigger = bySignal ? "signal" : byTurns ? "turns" : "time";
			w.fires += 1;
			journalCheckpoint("fire", item, { trigger, rounds: w.roundsSinceUpdate, elapsedMs });
			if (!CHECKPOINT_OFF && typeof pi.sendMessage === "function") {
				try {
					const why =
						trigger === "signal"
							? "its boundary signal was reached"
							: trigger === "turns"
								? `it ran ${w.roundsSinceUpdate} turn(s) with no change to the item`
								: `it sat ${fmtDur(elapsedMs)} with no change to the item`;
					// 12-17 probe: sendMessage WITHOUT options injects into the current turn's
					// pending messages; deliverAs:"nextTurn" would wait for the next user prompt.
					pi.sendMessage({
						customType: "workfeed:checkpoint",
						content: `checkpoint: item #${item.id} "${item.text}" — ${why}. Check the work: if it is DONE, finish it with workfeed_todo action=complete (add evidence if useful); if NOT done, re-declare this checkpoint in workfeed_todo (or make any real change to the item) to re-arm the watch. It has fired once and is now paused — it will not remind again until you re-arm it.`,
						display: false,
					});
				} catch {
					/* a failed reminder must not break the turn */
				}
			}
			// disarm: one reminder per armed period; re-arms only on a real response (see rearmWatch).
			w.armed = false;
			w.roundsSinceUpdate = 0;
			w.signalSeen = false;
		}
	});

	pi.registerTool({
		name: "workfeed_todo",
		label: "Todo",
		description:
			"Maintain the task list and time each item automatically. action=write replaces the whole list (timing is kept for items whose text matches); action=update changes only the status of existing items by id and CANNOT finish one — marking completed there is refused; action=complete (with an id, or an ids array to finish several at once) is the only way to finish an item and may carry an evidence package; action=list is read-only; action=clear empties it. Completed items are locked and cannot be reopened. Keep at most one item in_progress; after a complete closes the last active item, the next pending one is auto-advanced to in_progress so later tool calls stay attributed (pass auto_next:false to stop it). Item ids keep counting up for the whole session and are never reused, so they stay unique join keys. Every tracked item MUST declare a checkpoint of TWO types — a boundary signal (tool name / command substring / output regex) plus a count bound (fallback turns and/or afterMs) — or the write is REFUSED. A checkpoint fires ONCE when its signal is reached, its turn bound elapses, or its time bound elapses with no real change, then PAUSES. Read a fire as 'is this work done?': finish with action=complete, or if not done re-declare the checkpoint (any real change to the item) to re-arm it. A fired checkpoint never nags until you re-arm it.",
		promptSnippet: "Track work in a task list with per-item timing and one-shot checkpoints; record completion evidence",
		promptGuidelines: [
			"Use workfeed_todo with action=write for any work with more than one step — set up the list before you start, not after. To change progress, call action=update with the item id to move it between pending and in_progress; keep exactly one item in_progress. action=update cannot finish an item: marking it completed there is refused.",
			"Every tracked item MUST carry a full checkpoint or action=write is refused: one boundary signal matching a real step of that item (tool name, command substring, or output regex) PLUS a count bound (fallback turns and/or afterMs milliseconds). A checkpoint fires ONCE — on the signal, or after the turn/time bound with no real change — then pauses. Treat the fire as a check: if the work is done, action=complete it; if not, re-declare the checkpoint (or make any real change to the item) to re-arm it. It will not nag again until re-armed.",
			"Write the list in a turn of its own, before the tools it tracks. A tool call made while no item is in_progress is recorded with no item, so bundling the todo write with a bash/read call in the same turn costs that call its attribution and lowers the digest's attribution rate.",
			"Call workfeed_todo again after each meaningful step so progress is visible. To finish an item, call action=complete with its id (or ids=[...] to finish several in one call) — never mark completion via action=update. Completing the last in_progress item auto-advances the next pending one so timing and attribution keep running; pass auto_next:false only if you will set the next item yourself. Verify the result first.",
			"Pass evidence with action=complete in the SAME call that finishes the item: free text in evidence.text describing what was checked and the result, plus optional commit / exitCode fields if useful. Evidence is recorded and locked at completion — it cannot be added or changed afterwards. Completing without evidence is allowed; evidence packages are optional and their absence is neutral, not a failure.",
		],
		parameters: Params,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const action = params.action;
			const now = Date.now();

			if (action === "update") {
				const changes = params.updates ?? [];
				if (changes.length === 0) {
					return {
						content: [{ type: "text", text: `error: action=update needs a non-empty updates array — field "updates": [{ id, status, ... }] (received: ${JSON.stringify(params.updates ?? null).slice(0, 80)})` }],
						details: { action, todos: [...todos], nextId, error: "empty updates" } as TodoDetails,
					};
				}
				const byId = new Map(todos.map((t) => [t.id, t]));
				const unresolvedIds: number[] = [];
				const lockedIds: number[] = [];
				const refusedCompletedIds: number[] = [];
				for (const change of changes) {
					const item = byId.get(change.id);
					if (!item) {
						unresolvedIds.push(change.id);
						continue;
					}
					// B (0.3.1): update is status-only progress tracking, never a finish.
					// Closing an open item here silently bypassed action=complete and its
					// evidence lock, so the audit chain broke (the reports' P0-1). Refuse it
					// and point at the one compliant path. Re-sending `completed` on an
					// already-completed item stays a harmless no-op below.
					if (change.status === "completed" && item.status !== "completed") {
						refusedCompletedIds.push(change.id);
						continue;
					}
					const wasCompleted = item.status === "completed";
					if (!applyStatus(item, change.status, now)) lockedIds.push(change.id);
					// Wire v3 lifecycle: an update that closes an item retires its checkpoint
					// too — the deactivate row must not depend on which action did the close.
					else if (change.status === "completed" && !wasCompleted) retireCheckpoint(item);
				}
				persist();
				renderStatus(ctx as ExtensionContext);
				publish(ctx as ExtensionContext);
				const warn = unresolvedIds.length
					? `\n(note: unknown item id${unresolvedIds.length === 1 ? "" : "s"}: ${unresolvedIds.join(", ")})`
					: "";
				const lockNote = lockedIds.length
					? `\n(note: item ${lockedIds.join(", ")} ${lockedIds.length === 1 ? "is" : "are"} completed and cannot be reopened)`
					: "";
				const refuseNote = refusedCompletedIds.length
					? `\n(refused: ${refusedCompletedIds.map((i) => `#${i}`).join(", ")} ${refusedCompletedIds.length === 1 ? "cannot" : "can"} be finished via action=update — use action=complete id=${refusedCompletedIds[0]}${refusedCompletedIds.length === 1 ? "" : " (or ids=[...])"} so completion is recorded with its evidence)`
					: "";
				return {
					content: [{ type: "text", text: `${listText(todos, now)}${warn}${lockNote}${refuseNote}` }],
					details: {
						action,
						todos: [...todos],
						nextId,
						unresolvedIds,
						...(lockedIds.length ? { lockedIds } : {}),
						...(refusedCompletedIds.length ? { refusedCompletedIds } : {}),
					} as TodoDetails,
				};
			}

			if (action === "list") {
				renderStatus(ctx as ExtensionContext);
				return {
					content: [{ type: "text", text: listText(todos, now) }],
					details: { action, todos: [...todos], nextId } as TodoDetails,
				};
			}

			if (action === "complete") {
				// H (0.3.1): complete accepts a single id OR an ids[] batch, so a model that
				// finishes several items in one turn no longer round-trips per item (and no
				// longer reaches for the now-refused action=update side door).
				const targetIds: number[] = Array.isArray(params.ids) && params.ids.length ? params.ids : params.id ? [params.id] : [];
				if (targetIds.length === 0) {
					return {
						content: [{ type: "text", text: `error: action=complete needs "id" (number) or "ids" (non-empty array) — run action=list first (received: id=${JSON.stringify(params.id ?? null)}, ids=${JSON.stringify(params.ids ?? null).slice(0, 60)})` }],
						details: { action, todos: [...todos], nextId, error: "missing id" } as TodoDetails,
					};
				}

				const rawEvidence = params.evidence as EvidenceInput | undefined;
				const hasBody = !!(rawEvidence && rawEvidence.text !== undefined);
				const hasCheckable = !!(
					rawEvidence &&
					((rawEvidence.commit !== undefined && rawEvidence.commit !== "") || rawEvidence.exitCode !== undefined)
				);
				const evidenceFor = (id: number) =>
					hasBody || hasCheckable
						? {
								item: id,
								textChars: rawEvidence?.text !== undefined ? Buffer.byteLength(rawEvidence.text, "utf8") : 0,
								...(rawEvidence?.text !== undefined ? { text: rawEvidence.text } : {}),
								...(rawEvidence?.commit ? { commit: rawEvidence.commit } : {}),
								...(rawEvidence?.exitCode !== undefined ? { exitCode: rawEvidence.exitCode } : {}),
							}
						: undefined;

				const unresolvedIds: number[] = [];
				const alreadyCompleted: number[] = [];
				const evidenceIds: number[] = [];
				const unattributedIds: number[] = [];
				const failedIds: number[] = [];
				let lastError: string | undefined;

				for (const id of targetIds) {
					const item = todos.find((t) => t.id === id);
					if (!item) {
						unresolvedIds.push(id);
						continue;
					}
					// Idempotent: completing an already-completed item is a no-op; a locked
					// evidence package cannot be rewritten by calling complete again.
					if (item.status === "completed") {
						alreadyCompleted.push(id);
						continue;
					}
					// A (0.3.1): a pending item has no in_progress stretch, so its elapsed
					// cannot be attributed. Record it so the gap is visible instead of a
					// silent 0s (the reports' 5/6-items-0s cliff).
					const wasPending = item.status === "pending";
					const evidenceFields = evidenceFor(id);
					// applyStatus owns the timing close; keep a copy so a failed write can be
					// rolled back without leaving a stretched clock behind.
					const before = { ...item };
					if (!applyStatus(item, "completed", now)) continue;

					// Build the snapshot AFTER the status change, so the atomic todo row carries
					// the completed state (and the closed timing stretch), not the pre-complete
					// one. It matches what publish() would emit, so the sink de-dups publish's row.
					const snapshotForJournal = {
						todos: todos.map((t) => ({ ...t })),
						nextId,
						// publish() increments rev once for this state change; mirror it so the
						// row written here and the row the journal would derive agree.
						rev: rev + 1,
						sessionId: (ctx as ExtensionContext).sessionManager.getSessionId?.(),
					};

					try {
						sink.writeComplete(snapshotForJournal, evidenceFields);
					} catch (err) {
						// Disk failed: undo the in-memory change so the todo is NOT marked
						// completed, and say so plainly. The model can retry.
						Object.assign(item, before);
						// wire v3: leave a trace where the failure used to vanish. The row was
						// not written, so this append is the ONLY record that a completion was
						// even attempted — digest counts it, and the retry story becomes checkable.
						sink.writeEvidenceFailed({ item: id, reason: `completion not persisted: ${(err as Error).message}` });
						failedIds.push(id);
						lastError = (err as Error).message;
						continue;
					}

					// wire v3 lifecycle: the checkpoint retires ONLY after the todo row actually
					// landed. A rollback above leaves no deactivate row — otherwise the log
					// would claim a closed checkpoint beside an item that is still open.
					retireCheckpoint(item);
					if (evidenceFields) {
						// Lock the checkable leads onto the item once — the body stays only in the
						// evidence row. This is what action=list reads (B2); there is no later path
						// that mutates it (completed is terminal, re-complete is a no-op), so it is
						// effectively immutable.
						item.evidence = {
							textChars: evidenceFields.textChars,
							...(evidenceFields.commit ? { commit: evidenceFields.commit } : {}),
							...(evidenceFields.exitCode !== undefined ? { exitCode: evidenceFields.exitCode } : {}),
						};
						evidenceIds.push(id);
					}
					if (wasPending) unattributedIds.push(id);
				}

				// A (0.3.1): the root of the attribution cliff. Once the last in_progress item
				// closes, nothing is active, so every later tool call is recorded with no item
				// (sink.setEnvelope → item undefined). Auto-advance keeps the chain alive: the
				// next pending item opens a real stretch, and both timing and attribution
				// recover. Disable with auto_next:false when the model wants to control it.
				let advancedTo: number | undefined;
				if (params.auto_next !== false && !todos.some((t) => t.status === "in_progress")) {
					const nextPending = todos.filter((t) => t.status === "pending").sort((a, b) => a.id - b.id)[0];
					if (nextPending) {
						applyStatus(nextPending, "in_progress", now);
						advancedTo = nextPending.id;
					}
				}

				persist();
				renderStatus(ctx as ExtensionContext);
				// publish() only emits when the signature changed (it did); the journal's
				// todo handler re-derives the same line and the sink de-dups it away.
				publish(ctx as ExtensionContext);

				let text = listText(todos, now);
				if (evidenceIds.length === 1) text += "\n(evidence recorded and locked at completion)";
				else if (evidenceIds.length > 1) text += `\n(evidence recorded and locked for ${evidenceIds.map((i) => `#${i}`).join(", ")})`;
				if (unattributedIds.length)
					text += `\n(⚠ ${unattributedIds.map((i) => `#${i}`).join(", ")} ${unattributedIds.length === 1 ? "was" : "were"} completed from pending — no in_progress interval, elapsed not attributed)`;
				if (advancedTo !== undefined) text += `\n(advanced to #${advancedTo} — now in_progress, so later tool calls stay attributed)`;
				if (alreadyCompleted.length) text += `\n(already completed, skipped: ${alreadyCompleted.map((i) => `#${i}`).join(", ")})`;
				if (unresolvedIds.length) text += `\n(no item with id${unresolvedIds.length === 1 ? "" : "s"}: ${unresolvedIds.join(", ")})`;
				if (failedIds.length)
					text += `\n(error: completion was not recorded for ${failedIds.map((i) => `#${i}`).join(", ")} — ${lastError}. ${failedIds.length === 1 ? "The item is" : "The items are"} still open; retry action=complete.)`;

				return {
					content: [{ type: "text", text }],
					details: {
						action,
						todos: [...todos],
						nextId,
						...(evidenceIds.length ? { evidenceRecorded: true } : {}),
						...(unresolvedIds.length ? { unresolvedIds } : {}),
						...(unattributedIds.length ? { unattributedIds } : {}),
						...(advancedTo !== undefined ? { advancedTo } : {}),
						...(failedIds.length ? { error: `evidence write failed: ${lastError}` } : {}),
					} as TodoDetails,
				};
			}

			if (action === "clear") {
				const count = todos.length;
				// wire v3 lifecycle: every open item's checkpoint deactivates (one row each;
				// lifecycle truth beats row-count frugality). Already-retired (completed)
				// items must not deactivate twice.
				for (const t of todos) {
					if (t.status !== "completed") retireCheckpoint(t);
					else {
						lastCheckpointSig.delete(t.id);
						watch.delete(t.id);
					}
				}
				todos = [];
				// `nextId` deliberately survives a clear: item ids are join keys, so they
				// must never be reused inside one session (a second list's #1 would
				// collide with the first list's #1 in the journal).
				persist();
				renderStatus(ctx as ExtensionContext);
				publish(ctx as ExtensionContext);
				return {
					content: [{ type: "text", text: `cleared ${count} item(s)` }],
					details: { action, todos: [], nextId } as TodoDetails,
				};
			}

			const incoming = params.todos ?? [];
			if (incoming.length === 0) {
				return {
					content: [{ type: "text", text: "error: write needs a non-empty todos array (use clear to empty the list)" }],
					details: { action, todos: [...todos], nextId, error: "empty todos" } as TodoDetails,
				};
			}

			// 0.4 blocking contract: every TRACKED item (pending or in_progress) must declare a
			// full checkpoint — a boundary signal AND at least one count bound (fallback turns
			// and/or afterMs). We do not default it away: the point of the redesign is that the
			// model owns the boundary/time decision. An incomplete set REFUSES the whole write
			// (nothing is applied) so the model fixes every item and retries. Completed items are
			// exempt — an item born closed has no active watch.
			const cpRejections: string[] = [];
			for (const raw of incoming) {
				const rtext = raw.text.trim();
				if (!rtext) continue;
				if ((raw.status ?? "pending") === "completed") continue;
				const vres = validateCheckpointForWrite(raw.checkpoint);
				if (!vres.ok) cpRejections.push(`"${rtext}" — ${vres.reason}`);
			}
			if (cpRejections.length > 0) {
				return {
					content: [
						{
							type: "text",
							text: `error: every tracked item needs a full checkpoint — one boundary signal {kind,value} plus at least one count bound (fallback turns and/or afterMs). ${cpRejections.length} item(s) rejected, NOTHING was written:\n- ${cpRejections.join("\n- ")}`,
						},
					],
					details: { action, todos: [...todos], nextId, error: "checkpoint required" } as TodoDetails,
				};
			}

			const prevByText = new Map(todos.map((t) => [t.text, t]));
			// A partial list is still applied (backward compatible), but it is never
			// silent: report exactly what this write dropped so the next status change
			// can use action=update instead of re-sending a reworded whole list.
			const dropped = todos.filter((t) => !incoming.some((raw) => raw.text.trim() === t.text));
			const next: Todo[] = [];
			for (const raw of incoming) {
				const text = raw.text.trim();
				if (!text) continue;
				const status: TodoStatus = raw.status ?? "pending";
				const prev = prevByText.get(text);
				// 0.4: the checkpoint was validated above (the write is refused otherwise), so
				// reuse that strict result; normalizeCheckpoint is only the defensive fallback.
				const vres = validateCheckpointForWrite(raw.checkpoint);
				const checkpoint = vres.ok ? vres.checkpoint : normalizeCheckpoint(raw.checkpoint);
				const item: Todo = prev ? { ...prev, checkpoint } : { id: nextId++, text, status, elapsedMs: 0, checkpoint };
				const wasActive = !!prev && item.status !== "completed";
				applyStatus(item, status, now);
				next.push(item);
				// Wire v3 lifecycle: a write that closes a previously ACTIVE item retires the
				// checkpoint (same rule as update and complete). An item born completed never
				// had an active checkpoint — retiring it would fabricate a deactivate row.
				if (status === "completed" && wasActive) retireCheckpoint(item);
			}

			// wire v3 lifecycle: create for new items, modify when an existing item's
			// checkpoint actually changed, deactivate for items dropped by this write.
			// Completed items are skipped here: their checkpoint was already retired above
			// (and its signature removed), so re-journaling would fabricate a `create`.
			for (const item of next) {
				if (item.status === "completed") continue;
				const sig = checkpointSigOf(item);
				const before = lastCheckpointSig.get(item.id);
				if (before === undefined) journalCheckpoint("create", item);
				else if (before !== sig) journalCheckpoint("modify", item);
				// Re-declaring the item's checkpoint is the model's "not done yet, re-set the
				// watch" response to a one-shot fire — it re-arms this item only (Narrow A).
				// Re-arm counts as a `rearm` row only if the watch was actually paused, so an
				// identical rewrite of a still-armed watch stays quiet while a fired one revives.
				if (item.status === "in_progress") rearmWatch(item);
				lastCheckpointSig.set(item.id, sig);
			}
			for (const gone of dropped) {
				// an item that was already retired (completed) must not deactivate twice
				if (gone.status !== "completed") retireCheckpoint(gone);
				else {
					lastCheckpointSig.delete(gone.id);
					watch.delete(gone.id);
				}
			}

			const actives = next.filter((t) => t.status === "in_progress");
			todos = next;
			persist();
			renderStatus(ctx as ExtensionContext);
			publish(ctx as ExtensionContext);

			const warn = actives.length > 1 ? `\n(note: ${actives.length} items are in_progress; keep one)` : "";
			const droppedNote = dropped.length
				? `\n(warning: ${dropped.length} old item${dropped.length === 1 ? "" : "s"} omitted from this write — ${dropped.map((t) => `#${t.id} ${t.text}`).join("; ")}. They were removed. Use action=update to change status without re-sending the list.)`
				: "";
			return {
				content: [{ type: "text", text: `${listText(todos, now)}${warn}${droppedNote}` }],
				details: {
					action,
					todos: [...todos],
					nextId,
					...(dropped.length
						? { dropped: dropped.map((t) => ({ id: t.id, text: t.text, elapsedMs: itemElapsedMs(t, now) })) }
						: {}),
				} as TodoDetails,
			};
		},

		renderCall(args, theme) {
			let s = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", args.action);
			if (args.todos?.length) s += theme.fg("dim", ` (${args.todos.length} items)`);
			return new Text(s, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const d = result.details as TodoDetails | undefined;
			if (d?.error) return new Text(theme.fg("error", `error: ${d.error}`), 0, 0);
			if (!d?.todos) {
				const t = result.content[0];
				return new Text(t?.type === "text" ? t.text : "", 0, 0);
			}
			const now = Date.now();
			const done = d.todos.filter((t) => t.status === "completed").length;
			const active = d.todos.find((t) => t.status === "in_progress");
			const head =
				theme.fg("success", `${done}/${d.todos.length}`) +
				(active ? " " + theme.fg("accent", `> ${active.text}`) : "") +
				" " +
				theme.fg("dim", `${fmtDur(d.todos.reduce((a, t) => a + itemElapsedMs(t, now), 0))} accumulated`);
			const show = expanded ? d.todos : d.todos.slice(-3);
			const lines = show.map((t) => {
				const glyph = t.status === "completed" ? theme.fg("success", "x") : t.status === "in_progress" ? theme.fg("accent", ">") : theme.fg("dim", "o");
				const el = itemElapsedMs(t, now) ? theme.fg("dim", ` ${fmtDur(itemElapsedMs(t, now))}`) : "";
				const txt = t.status === "completed" ? theme.fg("dim", t.text) : theme.fg("muted", t.text);
				return `${glyph} ${theme.fg("accent", `#${t.id}`)} ${txt}${el}`;
			});
			return new Text([head, ...lines].join("\n"), 0, 0);
		},
	});

	pi.registerCommand("wf-todos", {
		description: "Show the task list with per-item timing",
		handler: async (_args, ctx) => {
			// branch navigation can leave memory stale; replay before showing
			reconstruct(ctx);
			ctx.ui.notify(listText(todos), "info");
		},
	});
}
