/**
 * pi-workfeed · todo — a todo tool with per-item timing.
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
 * Environment:
 *   PI_WORKFEED_TODO_OFF=1  disable this extension
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import * as sink from "../journal/sink.ts";

type TodoStatus = "pending" | "in_progress" | "completed";

interface Todo {
	id: number;
	text: string;
	status: TodoStatus;
	/** start of the current in_progress stretch (ms), cleared when it ends */
	startedAt?: number;
	/** accumulated in_progress time (ms) */
	elapsedMs: number;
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

const Params = Type.Object({
	action: StringEnum(["write", "update", "list", "clear", "complete"] as const),
	todos: Type.Optional(
		Type.Array(
			Type.Object({
				text: Type.String({ description: "One-line task description, verb first" }),
				status: Type.Optional(StringEnum(["pending", "in_progress", "completed"] as const)),
			}),
			{ description: "Complete list for action=write; missing status means pending" },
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
		pi.events.emit("workfeed:todo", { todos: todos.map((t) => ({ ...t })), nextId, rev, sessionId: ctx.sessionManager.getSessionId?.() });
	};

	const persist = () => {
		pi.appendEntry(CUSTOM_TYPE, { todos: todos.map((t) => ({ ...t })), nextId });
	};

	/**
	 * Rebuild from the active branch. Custom entries outrank tool details once
	 * they exist, because compaction drops messages but keeps custom entries.
	 */
	const reconstruct = (ctx: ExtensionContext) => {
		todos = [];
		nextId = 1;
		const branch = ctx.sessionManager.getBranch();
		for (const entry of branch) {
			if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
				const d = entry.data as { todos?: Todo[]; nextId?: number } | undefined;
				if (d?.todos) {
					todos = d.todos.map((t) => ({ ...t, elapsedMs: t.elapsedMs || 0 }));
					nextId = d.nextId ?? maxIdOf(todos) + 1;
				}
				continue;
			}
			if (entry.type !== "message") continue;
			const msg = entry.message as { role?: string; toolName?: string; details?: unknown };
			if (msg.role !== "toolResult" || (msg.toolName !== "workfeed_todo" && msg.toolName !== "todo")) continue;
			const d = msg.details as TodoDetails | undefined;
			if (d?.todos) {
				todos = d.todos.map((t) => ({ ...t, elapsedMs: t.elapsedMs || 0 }));
				nextId = d.nextId ?? maxIdOf(todos) + 1;
			}
		}
		renderStatus(ctx);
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

	pi.registerTool({
		name: "workfeed_todo",
		label: "Todo",
		description:
			"Maintain the task list and time each item automatically. action=write replaces the whole list (timing is kept for items whose text matches); action=update changes only the status of existing items by id; action=complete (with an id) finishes an item and may carry an evidence package; action=list is read-only; action=clear empties it. Completed items are locked and cannot be reopened — always finish via action=complete, never via update or write. Item ids keep counting up for the whole session and are never reused, so they stay unique join keys. Keep at most one item in_progress.",
		promptSnippet: "Track work in a task list with per-item timing; record completion evidence",
		promptGuidelines: [
			"Use workfeed_todo with action=write for any work with more than one step — set up the list before you start, not after. To change progress, call action=update with the item id instead of re-sending the whole list; keep exactly one item in_progress.",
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
					if (!applyStatus(item, change.status, now)) lockedIds.push(change.id);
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
			const next: Todo[] = [];
			for (const raw of incoming) {
				const text = raw.text.trim();
				if (!text) continue;
				const status: TodoStatus = raw.status ?? "pending";
				const prev = prevByText.get(text);
				const item: Todo = prev ? { ...prev } : { id: nextId++, text, status, elapsedMs: 0 };
				applyStatus(item, status, now);
				next.push(item);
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
