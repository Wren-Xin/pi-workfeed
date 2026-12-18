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
 * Checkpoints (wire v3): every item carries one — mandatory, not optional. A
 * checkpoint is `{signal?: {kind: tool|command|pattern, value}, fallback: N}`.
 * The checkpoint fires a reminder when the item's todo state has gone N turns
 * without an update (fallback), or as soon as a matching signal is observed and
 * the todo still was not updated (the "item #1 ran for 90% of the session while
 * the list claimed progress" pathology). Fire → reminder → re-arm, and every
 * lifecycle step (create/modify/deactivate/fire) lands in the JSONL as a
 * `t:"checkpoint"` row via the shared sink. Digest-side metrics read those rows.
 *
 * Environment:
 *   PI_WORKFEED_TODO_OFF=1        disable this extension
 *   PI_WORKFEED_CHECKPOINT_OFF=1  keep checkpoints mandatory but never fire
 *                                 (lifecycle rows are still written)
 *   PI_WORKFEED_CHECKPOINT_ROUNDS default fallback rounds when a checkpoint is
 *                                 created without one (default 3)
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import * as sink from "../journal/sink.ts";

type TodoStatus = "pending" | "in_progress" | "completed";

/** A progress signal the checkpoint watches for. Absent ⇒ fallback-only. */
interface CheckpointSignal {
	kind: "tool" | "command" | "pattern";
	value: string;
}

interface Checkpoint {
	signal?: CheckpointSignal;
	/** turn upper bound: this many turns without a todo update fires the reminder */
	fallback: number;
}

interface Todo {
	id: number;
	text: string;
	status: TodoStatus;
	/** start of the current in_progress stretch (ms), cleared when it ends */
	startedAt?: number;
	/** accumulated in_progress time (ms) */
	elapsedMs: number;
	/** mandatory since wire v3; filled with the default when the model omits it */
	checkpoint: Checkpoint;
}

/** Process-local watch state per item id; reconstructed checkpoints survive restarts, counters do not. */
interface Watch {
	/** turns since the last todo state change while this item was active */
	roundsSinceUpdate: number;
	/** a matching signal was observed since the last update/fire */
	signalSeen: boolean;
	/** number of times this checkpoint fired (digest counts lifecycle rows, not this) */
	fires: number;
}

interface TodoDetails {
	action: "write" | "update" | "list" | "clear" | "complete";
	todos: Todo[];
	nextId: number;
	error?: string;
	/** Items omitted by a partial write. The write was still applied; this is a warning, not a rejection. */
	dropped?: Array<{ id: number; text: string; elapsedMs: number }>;
	/** ids passed to action=update that no longer exist in the list */
	unresolvedIds?: number[];
	/** id passed to action=complete that was not in the list */
	unresolvedId?: number;
	/** true when a complete carried evidence and it was persisted atomically with the todo row */
	evidenceRecorded?: boolean;
	/** ids whose status change was refused by the completed-is-terminal guard */
	lockedIds?: number[];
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
	signal: Type.Optional(
		Type.Object(
			{
				kind: StringEnum(["tool", "command", "pattern"] as const, {
					description:
						"'tool' = a tool call with this name marks progress; 'command' = a bash/powershell command containing this substring; 'pattern' = tool output matching this regex (up to 120 chars)",
				}),
				value: Type.String({ minLength: 1, maxLength: 120, description: "the tool name, command substring or regex to watch for" }),
			},
			{ description: "progress signal to watch for; omit for fallback-only (fire after N turns without an update)" },
		),
	),
	fallback: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 20, description: "turns without a todo update before the reminder fires; omit for the default" }),
	),
});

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

function normalizeCheckpoint(raw: unknown): Checkpoint {
	const c = raw as { signal?: unknown; fallback?: number } | undefined;
	return {
		...(normalizeSignal(c?.signal) ? { signal: normalizeSignal(c?.signal) } : {}),
		fallback: Math.max(1, Math.min(20, Number(c?.fallback ?? FALLBACK_ROUNDS) || FALLBACK_ROUNDS)),
	};
}

const Params = Type.Object({
	action: StringEnum(["write", "update", "list", "clear", "complete"] as const),
	todos: Type.Optional(
		Type.Array(
			Type.Object({
				text: Type.String({ description: "One-line task description, verb first" }),
				status: Type.Optional(StringEnum(["pending", "in_progress", "completed"] as const)),
				checkpoint: Type.Optional(
					// Mandatory in effect: omitted ⇒ the default fallback-only checkpoint.
					// The schema keeps it optional so old callers keep working.
					Type.Object(
						{
							signal: Type.Optional(
								Type.Object({
									kind: StringEnum(["tool", "command", "pattern"] as const, {
										description: "'tool' | 'command' | 'pattern' — what counts as a progress step for this item",
									}),
									value: Type.String({ minLength: 1, maxLength: 120, description: "tool name / command substring / output regex" }),
								}),
							),
							fallback: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "turns without a todo update before the reminder fires" })),
						},
						{ description: "Mandatory checkpoint (filled with the default when omitted): signal + fallback turns; see PI_WORKFEED_CHECKPOINT_ROUNDS" },
					),
				),
			}),
			{ description: "Complete list for action=write; missing status means pending; every item carries a checkpoint (defaulted when omitted)" },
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
	const lines = todos.map((t) => {
		const el = itemElapsedMs(t, now);
		return `${icon(t.status)} #${t.id} ${t.text}${el ? ` (${fmtDur(el)})` : ""}`;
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

	const watchOf = (id: number): Watch => {
		let w = watch.get(id);
		if (!w) {
			w = { roundsSinceUpdate: 0, signalSeen: false, fires: 0 };
			watch.set(id, w);
		}
		return w;
	};

	/** One `t:"checkpoint"` lifecycle row via the shared sink (never throws, never notifies twice). */
	const journalCheckpoint = (op: "create" | "modify" | "deactivate" | "fire", item: Todo | undefined, extra: Record<string, unknown> = {}) => {
		sink.write(
			{
				t: "checkpoint",
				op,
				...(item ? { itemId: item.id } : {}),
				...(item ? { signal: item.checkpoint.signal, fallback: item.checkpoint.fallback } : {}),
				...extra,
			},
			3,
		);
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
	const publish = (ctx: ExtensionContext) => {
		const sig = sigOf();
		if (sig === lastSig) return;
		lastSig = sig;
		rev += 1;
		// a real state change is exactly what a checkpoint waits for: reset the
		// watch counters for every item still in progress (the model "responded")
		for (const t of todos) {
			if (t.status === "in_progress") {
				const w = watchOf(t.id);
				w.roundsSinceUpdate = 0;
				w.signalSeen = false;
			}
		}
		pi.events.emit("workfeed:todo", { todos: todos.map((t) => ({ ...t })), nextId, rev, sessionId: ctx.sessionManager.getSessionId?.() });
	};

	const persist = () => {
		pi.appendEntry(CUSTOM_TYPE, { todos: todos.map((t) => ({ ...t })), nextId });
	};

	/**
	 * Rebuild from the active branch. Custom entries outrank tool details once
	 * they exist, because compaction drops messages but keeps custom entries.
	 * Checkpoints are normalized on the way in: entries written before wire v3
	 * have no `checkpoint` field and get the mandatory default.
	 */
	const reconstruct = (ctx: ExtensionContext) => {
		// A `/new` (or fork) in the same process builds a fresh list: the per-id watch
		// counters and checkpoint signatures of the OLD list must not survive it, or the
		// next list's item #1 inherits stale rounds and its `create` is misread as
		// `modify`. Clear both, then reseed from what was actually rebuilt.
		watch.clear();
		lastCheckpointSig.clear();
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

	// ---- checkpoint watch (wire v3) ----
	// Signals are observed from the same pi events the journal sees. Only the
	// in_progress items' checkpoints watch; a signal is "a step happened", not
	// "progress was recorded" — that distinction is the whole point.

	const activeItems = () => todos.filter((t) => t.status === "in_progress");

	pi.on("tool_call", async (event) => {
		const e = event as { toolName?: string; input?: unknown };
		for (const item of activeItems()) {
			const sig = item.checkpoint.signal;
			if (!sig) continue;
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
			w.roundsSinceUpdate += 1;
			// fire = signal observed but the todo was not updated afterwards, OR the
			// fallback round bound reached. Either way: remind, journal, re-arm.
			const bySignal = w.signalSeen && w.roundsSinceUpdate >= 1;
			const byFallback = w.roundsSinceUpdate >= item.checkpoint.fallback;
			if (!bySignal && !byFallback) continue;
			const trigger = bySignal ? "signal" : "fallback";
			w.fires += 1;
			journalCheckpoint("fire", item, { trigger, rounds: w.roundsSinceUpdate });
			if (!CHECKPOINT_OFF && typeof pi.sendMessage === "function") {
				try {
					// 12-17 probe: sendMessage WITHOUT options injects into the current turn's
					// pending messages; deliverAs:"nextTurn" would wait for the next user prompt.
					pi.sendMessage({
						customType: "workfeed:checkpoint",
						content: `checkpoint: item #${item.id} "${item.text}" has gone ${w.roundsSinceUpdate} turn(s) without a todo update (trigger: ${trigger}). Call workfeed_todo (action=update or action=complete) to record the actual progress now.`,
						display: false,
					});
				} catch {
					/* a failed reminder must not break the turn */
				}
			}
			// re-arm: same signal, fresh counters (the digest reads fire rows, not this)
			w.roundsSinceUpdate = 0;
			w.signalSeen = false;
		}
	});

	pi.registerTool({
		name: "workfeed_todo",
		label: "Todo",
		description:
			"Maintain the task list and time each item automatically. action=write replaces the whole list (timing is kept for items whose text matches); action=update changes only the status of existing items by id; action=complete (with an id) finishes an item and may carry an evidence package; action=list is read-only; action=clear empties it. Completed items are locked and cannot be reopened — always finish via action=complete, never via update or write. Item ids keep counting up for the whole session and are never reused, so they stay unique join keys. Keep at most one item in_progress. Every item carries a mandatory checkpoint: when the item goes N turns without a todo update (or a declared signal fired without an update), a reminder is injected — declare a signal that matches a real progress step of that item, or rely on the fallback.",
		promptSnippet: "Track work in a task list with per-item timing and mandatory checkpoints; record completion evidence",
		promptGuidelines: [
			"Use workfeed_todo with action=write for any work with more than one step — set up the list before you start, not after. To change progress, call action=update with the item id instead of re-sending the whole list; keep exactly one item in_progress.",
			"Every item carries a mandatory checkpoint (defaulted when omitted): declare a signal matching a real step of that item (tool name, command substring, or output regex) plus a fallback round bound. When a checkpoint fires, call workfeed_todo immediately — the reminder means your list has drifted from reality.",
			"Write the list in a turn of its own, before the tools it tracks. A tool call made while no item is in_progress is recorded with no item, so bundling the todo write with a bash/read call in the same turn costs that call its attribution and lowers the digest's attribution rate.",
			"Call workfeed_todo again after each meaningful step so progress is visible. To finish an item, call action=complete with its id — never mark completion via action=update or by re-sending the list. Verify the result first.",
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
						content: [{ type: "text", text: "error: update needs a non-empty updates array" }],
						details: { action, todos: [...todos], nextId, error: "empty updates" } as TodoDetails,
					};
				}
				const byId = new Map(todos.map((t) => [t.id, t]));
				const unresolvedIds: number[] = [];
				const lockedIds: number[] = [];
				for (const change of changes) {
					const item = byId.get(change.id);
					if (!item) {
						unresolvedIds.push(change.id);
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
					? `\n(note: item ${lockedIds.join(", ")} ${lockedIds.length === 1 ? "is" : "are"} completed and cannot be reopened; use action=complete for a finished item)`
					: "";
				return {
					content: [{ type: "text", text: `${listText(todos, now)}${warn}${lockNote}` }],
					details: { action, todos: [...todos], nextId, unresolvedIds, ...(lockedIds.length ? { lockedIds } : {}) } as TodoDetails,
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
				const id = params.id;
				if (!id) {
					return {
						content: [{ type: "text", text: "error: complete needs an id (from action=list)" }],
						details: { action, todos: [...todos], nextId, error: "missing id" } as TodoDetails,
					};
				}
				const item = todos.find((t) => t.id === id);
				if (!item) {
					return {
						content: [{ type: "text", text: `error: no item with id ${id}` }],
						details: { action, todos: [...todos], nextId, unresolvedId: id } as TodoDetails,
					};
				}
				// Idempotent: completing an already-completed item is a no-op. A locked
				// evidence package cannot be rewritten by calling complete again.
				if (item.status === "completed") {
					return {
						content: [{ type: "text", text: `item #${id} is already completed; evidence (if any) is locked${listText(todos, now)}` }],
						details: { action, todos: [...todos], nextId } as TodoDetails,
					};
				}

				const rawEvidence = params.evidence as EvidenceInput | undefined;
				const hasBody = !!(rawEvidence && rawEvidence.text !== undefined);
				const hasCheckable = !!(
					rawEvidence &&
					((rawEvidence.commit !== undefined && rawEvidence.commit !== "") || rawEvidence.exitCode !== undefined)
				);
				const evidenceFields = hasBody || hasCheckable
					? {
							item: id,
							textChars: rawEvidence?.text !== undefined ? Buffer.byteLength(rawEvidence.text, "utf8") : 0,
							...(rawEvidence?.text !== undefined ? { text: rawEvidence.text } : {}),
							...(rawEvidence?.commit ? { commit: rawEvidence.commit } : {}),
							...(rawEvidence?.exitCode !== undefined ? { exitCode: rawEvidence.exitCode } : {}),
						}
					: undefined;

				// applyStatus owns the timing close; keep a copy so a failed write can be
				// rolled back without leaving a stretched clock behind.
				const before = { ...item };
				if (!applyStatus(item, "completed", now)) {
					return {
						content: [{ type: "text", text: `error: item #${id} could not be completed` }],
						details: { action, todos: [...todos], nextId, lockedIds: [id] } as TodoDetails,
					};
				}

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
					return {
						content: [{ type: "text", text: `error: completion was not recorded — ${(err as Error).message}. The item is still open; retry action=complete.` }],
						details: { action, todos: [...todos], nextId, error: `evidence write failed: ${(err as Error).message}` } as TodoDetails,
					};
				}

				// wire v3 lifecycle: the checkpoint retires ONLY after the todo row actually
				// landed. A rollback above leaves no deactivate row — otherwise the log
				// would claim a closed checkpoint beside an item that is still open.
				retireCheckpoint(item);

				persist();
				renderStatus(ctx as ExtensionContext);
				// publish() only emits when the signature changed (it did); the journal's
				// todo handler re-derives the same line and the sink de-dups it away.
				publish(ctx as ExtensionContext);

				return {
					content: [{ type: "text", text: `${listText(todos, now)}${evidenceFields ? "\n(evidence recorded and locked at completion)" : ""}` }],
					details: {
						action,
						todos: [...todos],
						nextId,
						...(evidenceFields ? { evidenceRecorded: true } : {}),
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

			const prevByText = new Map(todos.map((t) => [t.text, t]));
			// A partial list is still applied (backward compatible), but it is never
			// silent: report exactly what this write dropped so the next status change
			// can use action=update instead of re-sending a reworded whole list.
			const dropped = todos.filter((t) => !incoming.some((raw) => raw.text.trim() === t.text));
			const degradedIds: number[] = [];
			const next: Todo[] = [];
			for (const raw of incoming) {
				const text = raw.text.trim();
				if (!text) continue;
				const status: TodoStatus = raw.status ?? "pending";
				const prev = prevByText.get(text);
				// checkpoints are mandatory since wire v3: an omitted checkpoint gets the
				// default (fallback-only, PI_WORKFEED_CHECKPOINT_ROUNDS rounds)
				const checkpoint = normalizeCheckpoint(raw.checkpoint);
				const item: Todo = prev ? { ...prev, checkpoint } : { id: nextId++, text, status, elapsedMs: 0, checkpoint };
				const wasActive = !!prev && item.status !== "completed";
				applyStatus(item, status, now);
				next.push(item);
				// Wire v3 lifecycle: a write that closes a previously ACTIVE item retires the
				// checkpoint (same rule as update and complete). An item born completed never
				// had an active checkpoint — retiring it would fabricate a deactivate row.
				if (status === "completed" && wasActive) retireCheckpoint(item);
				// Honest degradation: the model DECLARED a pattern signal that did not
				// survive normalization (PI_WORKFEED_CONTENT=0, invalid regex, or empty
				// value). Say so in the tool result — silence here would look like the
				// signal is watching when it never can.
				const rawSig = (raw.checkpoint as { signal?: { kind?: string } } | undefined)?.signal;
				if (rawSig?.kind === "pattern" && !item.checkpoint.signal) degradedIds.push(item.id);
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
			const degradeNote = degradedIds.length
				? `\n(warning: the pattern signal${degradedIds.length === 1 ? "" : "s"} of item${degradedIds.length === 1 ? "" : "s"} ${degradedIds.map((id) => `#${id}`).join(", ")} were NOT usable — PI_WORKFEED_CONTENT=0 suppresses content or the regex was invalid; those checkpoints degrade to fallback-only and will fire on the turn bound alone)`
				: "";
			const droppedNote = dropped.length
				? `\n(warning: ${dropped.length} old item${dropped.length === 1 ? "" : "s"} omitted from this write — ${dropped.map((t) => `#${t.id} ${t.text}`).join("; ")}. They were removed. Use action=update to change status without re-sending the list.)`
				: "";
			return {
				content: [{ type: "text", text: `${listText(todos, now)}${warn}${degradeNote}${droppedNote}` }],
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
