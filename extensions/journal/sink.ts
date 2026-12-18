/**
 * pi-workfeed · shared log sink
 *
 * One module, imported by both the journal and the todo extension. The append path
 * and the envelope baseline (logPath / sid / task / item) live HERE rather than in
 * either extension's closure. That is what lets `action=complete` persist the todo
 * row and an optional evidence row in ONE appendFileSync and learn the result
 * synchronously — no event bus, no ack object in a payload, no cross-extension
 * function call.
 *
 * The mutable state below hangs off `globalThis[Symbol.for(...)]`, NOT module-level
 * variables. pi's extension loader gives every extension its own jiti instance with
 * `moduleCache: false`, so `sink.ts` is instantiated once per extension and a plain
 * module-level `let ctx` would be two unrelated variables — journal binds one, todo
 * reads the other, and every `action=complete` fails with "no log bound". The
 * symbol key makes the state a process-wide singleton regardless of how many module
 * graphs load this file. (Regression test: test/sink-isolated-graphs.test.mjs.)
 *
 * Two write primitives, deliberately different failure policies:
 *   write(event)                  ordinary row; a failure notifies once and never throws
 *                                 (the 11 pre-existing event types keep their old semantics)
 *   writeComplete(snapshot, ev)   todo row + optional evidence row in one syscall; throws
 *                                 on failure so the caller can leave the todo uncommitted
 *                                 and report the error (evidence must never vanish silently)
 *
 * This module imports no pi API — it is plain filesystem work, so it is testable
 * with the same stubs the rest of the suite uses.
 */

import { appendFileSync, chmodSync } from "node:fs";

const FILE_MODE = 0o600;
const CONTENT = process.env.PI_WORKFEED_CONTENT !== "0";

/**
 * Credentials inside free text are redacted even in content mode. Best effort,
 * not a guarantee — see the same routine's note in journal/index.ts.
 */
export function stripSecrets(text: string): string {
	return text
		.replace(/\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1<redacted>:<redacted>@")
		.replace(/(--?[a-z0-9_-]*(?:token|secret|passw(?:or)?d|api[-_]?key|auth|credential)[a-z0-9_-]*\s*[= ]\s*)("[^"]*"|'[^']*'|[^\s;|&]+)/gi, "$1<redacted>")
		.replace(/((?:[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|DATABASE_URL|DB_URL|DSN)[A-Za-z0-9_]*)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;|&]+)/gi, "$1<redacted>")
		.replace(/((?:authorization|bearer)\s*[:=]?\s*)([A-Za-z0-9._~+/=-]{8,})/gi, "$1<redacted>")
		.replace(/((?:api[_-]?key|secret|token|passw(?:or)?d)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;|&]+)/gi, "$1<redacted>")
		.replace(/((?:^|\s)-u\s+)[^\s:]+:[^\s]+/g, "$1<redacted>:<redacted>")
		.replace(/\b(?:sk|ghp|gho|ghs|xox[baprs])[-_]?[A-Za-z0-9_-]{16,}/g, "<redacted-token>")
		.replace(/\bAKIA[0-9A-Z]{16}\b/g, "<redacted-token>")
		.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "<redacted-token>")
		.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<redacted-private-key>");
}

export interface SinkContext {
	logPath: string;
	digestPath: string;
	sid: string;
	cwd: string;
	task: number;
	item?: number;
	/** writing process id; defaults to process.pid when unset (wire v3 envelope) */
	pid?: number;
}

const emptyContext = (): SinkContext => ({ logPath: "", digestPath: "", sid: "unknown", cwd: "", task: 0 });

interface SinkState {
	ctx?: SinkContext;
	events: number;
	warned: boolean;
	notifyFn?: (msg: string) => void;
	/** signature of the last todo row written, shared by both writers for de-dup */
	lastTodoLine: string;
}

const SINK_KEY = Symbol.for("pi-workfeed.sink");
/** Process-wide singleton; see the header comment for why this must not be module-level. */
const state: SinkState = ((globalThis as Record<symbol, SinkState | undefined>)[SINK_KEY] ??= {
	events: 0,
	warned: false,
	lastTodoLine: "",
});

/** Bind or re-bind the whole context (journal's ensureFiles owns the paths). */
export function setContext(patch: Partial<SinkContext>): void {
	state.ctx = { ...(state.ctx ?? emptyContext()), ...patch };
}

/** Advance just the envelope baseline (task counter / in-progress item). */
export function setEnvelope(patch: { task?: number; item?: number }): void {
	if (!state.ctx) return;
	if (patch.task !== undefined) state.ctx.task = patch.task;
	if ("item" in patch) state.ctx.item = patch.item;
}

export function getContext(): Readonly<SinkContext> | undefined {
	return state.ctx;
}

export function getEventCount(): number {
	return state.events;
}

export function setNotify(fn: (msg: string) => void): void {
	state.notifyFn = fn;
}

const restrict = () => {
	if (!state.ctx?.logPath) return;
	try {
		chmodSync(state.ctx.logPath, FILE_MODE);
	} catch {
		/* Windows honours this partially; never let permissions break logging */
	}
};

/**
 * The join keys, identical to the producer's original inlined envelope, plus ONE
 * conditional field: `pid` rides only on v=3 lines. The v1/v2 wire contracts are
 * frozen — a producer must not grow new envelope fields onto lines it labels v1
 * or v2, so a mixed log stays exactly what its labels promise.
 */
function envelope(event: Record<string, unknown>, v: number, ts: number): string {
	if (!state.ctx) throw new Error("workfeed sink is not bound to a log");
	return JSON.stringify({
		v,
		ts,
		sid: state.ctx.sid,
		task: state.ctx.task,
		...(v === 3 ? { pid: state.ctx.pid ?? process.pid } : {}),
		...(state.ctx.item ? { item: state.ctx.item } : {}),
		...event,
	});
}

/** Ordinary single-row write. Failure notifies once and never throws. */
export function write(event: Record<string, unknown>, v = 1): void {
	if (!state.ctx?.logPath) return;
	state.events += 1;
	try {
		appendFileSync(state.ctx.logPath, envelope(event, v, Date.now()) + "\n", { encoding: "utf8", mode: FILE_MODE });
		restrict();
	} catch (err) {
		if (!state.warned) {
			state.warned = true;
			state.notifyFn?.(`workfeed: cannot write log: ${(err as Error).message}`);
		}
	}
}

/** Turn a todo snapshot into the de-identified items array logged on a `todo` row. */
export function todoItems(snapshot: unknown, now = Date.now()): { items: Array<Record<string, unknown>>; activeItem?: number } {
	const s = snapshot as {
		todos?: Array<{ id?: number; text?: string; status?: string; elapsedMs?: number; startedAt?: number }>;
	} | undefined;
	if (!s?.todos) return { items: [] };
	const items = s.todos.map((t, i) => {
		const base = t.elapsedMs ?? 0;
		const running = t.status === "in_progress" && t.startedAt ? base + Math.max(0, now - t.startedAt) : base;
		return {
			id: t.id ?? i + 1,
			status: String(t.status ?? "pending"),
			elapsedMs: running,
			...(CONTENT ? { text: stripSecrets(String(t.text ?? "")).slice(0, 120) } : { textChars: String(t.text ?? "").length }),
		};
	});
	return { items, activeItem: items.find((it) => it.status === "in_progress")?.id as number | undefined };
}

export interface EvidenceFields {
	/** work item the evidence belongs to (the item that just completed) */
	item: number;
	/** body length in characters; always recorded, even in metadata-only mode (4B) */
	textChars: number;
	/** body text — recorded only when PI_WORKFEED_CONTENT != 0, redacted */
	text?: string;
	/** checkable example fields — kept even in metadata-only mode (L1 decision 7) */
	commit?: string;
	exitCode?: number;
}

/**
 * The journal's `workfeed:todo` handler uses this ordinary write. It keeps the
 * shared de-dup signature and the in-progress item baseline in one place, so the
 * atomic complete writer and the ordinary writer can never disagree on either.
 * Returns the active item so the journal can mirror it for its own status line.
 */
export function writeTodo(snapshot: unknown): number | undefined {
	const { items, activeItem } = todoItems(snapshot);
	setEnvelope({ item: activeItem });
	const line = JSON.stringify(items);
	if (line === state.lastTodoLine) return activeItem;
	state.lastTodoLine = line;
	// the producer's write version (wire v3): ordinary rows carry the pid envelope
	write({ t: "todo", rev: (snapshot as { rev?: number } | undefined)?.rev, items }, 3);
	return activeItem;
}

/**
 * Atomic complete write: the todo snapshot row and an OPTIONAL independent
 * `t:"evidence"` row (wire v2) are appended in ONE syscall. Throws on failure —
 * the caller must leave the todo state uncommitted and surface the error.
 * Two rows, one `v`, one timestamp: there is no window where the todo row is on
 * disk but its evidence is not.
 */
export function writeComplete(snapshot: unknown, evidence?: EvidenceFields): void {
	if (!state.ctx?.logPath) throw new Error("workfeed: no log bound — cannot persist evidence");
	const { items, activeItem } = todoItems(snapshot);
	const ts = Date.now();
	const rev = (snapshot as { rev?: number } | undefined)?.rev;
	const todoRow = envelope({ t: "todo", rev, items }, 3, ts);
	const lines = [todoRow];
	if (evidence) {
		lines.push(
			envelope(
				{
					t: "evidence",
					item: evidence.item,
					textChars: evidence.textChars,
					...(CONTENT && evidence.text !== undefined ? { text: stripSecrets(evidence.text).slice(0, 3000) } : {}),
					...(evidence.commit ? { commit: stripSecrets(evidence.commit).slice(0, 100) } : {}),
					...(evidence.exitCode !== undefined ? { exitCode: evidence.exitCode } : {}),
				},
				2,
				ts,
			),
		);
	}
	appendFileSync(state.ctx.logPath, lines.join("\n") + "\n", { encoding: "utf8", mode: FILE_MODE });
	restrict();
	state.events += lines.length;
	// keep the de-dup signature in step with the ordinary writer
	state.lastTodoLine = JSON.stringify(items);
	setEnvelope({ item: activeItem });
}

/**
 * Wire v3: record that a completion FAILED to persist. Called from the todo
 * extension's `action=complete` catch path — the todo row was NOT written and
 * the item stays open. Best effort by design: if the append itself just failed
 * once it will probably fail again, so this write never throws and never
 * notifies twice; its only job is to leave a trace where the ordinary failure
 * path previously vanished ("the model said retry" with no evidence at all).
 */
export function writeEvidenceFailed(fields: { item?: number; reason: string }): void {
	if (!state.ctx?.logPath) return;
	try {
		write(
			{
				t: "evidence_failed",
				...(fields.item !== undefined ? { item: fields.item } : {}),
				reason: stripSecrets(fields.reason).slice(0, 300),
			},
			3,
		);
	} catch {
		/* the trace must never break the error path it serves */
	}
}
