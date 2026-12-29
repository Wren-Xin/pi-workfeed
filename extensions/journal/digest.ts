/**
 * Digest builder — a pure function, no pi API, no I/O.
 *
 * The digest is derived data: it holds aggregate facts only, never advice.
 * It is rebuilt from `workfeed-<sid>.jsonl`; deleting every digest file must be
 * harmless, because that log is the truth.
 */

export interface TokenBuckets {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

export interface TaskStats {
	/** 1-based user-instruction index, same value as the `task` field in events */
	index: number;
	/** wall clock from prompt to agent_settled, ms */
	ms: number;
	turns: number;
	tools: number;
	tokens: TokenBuckets;
	aborted: boolean;
	/** sum of turn.end durMs for this task: where the wall clock actually went */
	turnMs?: number;
	/** sum of tool.end durMs attributed to this task: the part that was commands running, not the model waiting */
	toolMs?: number;
	/** turn.end rows that failed: outcome=error, or outcome=aborted carrying a failed-turn diagnostic; the per-turn cause is on the JSONL turn.end `error` rows */
	errorTurns?: number;
	/** of those, the rows the user or a kill aborted rather than the endpoint erroring */
	abortedTurns?: number;
	/** wall time spent inside those error turns */
	errorMs?: number;
	/** model the task's turns ran on (from turn.start rows; a mid-task switch is not visible per turn) */
	model?: string;
}

export interface ToolRecord {
	name: string;
	task: number;
	item?: number;
	ts: number;
	/** monotonic duration reported by pi, ms (may be absent for blocked calls) */
	durMs?: number;
	/** wall clock from tool_call to tool_execution_end, ms */
	wallMs?: number;
	isError: boolean;
	exitCode?: number;
	outBytes?: number;
	/** first line of the output (content mode only) */
	outFirst?: string;
	/** last non-empty line of the output (content mode only) — the failure reason usually lives here, not on the first line */
	outTail?: string;
}

export interface TodoItem {
	id: number;
	text: string;
	status: string;
	elapsedMs: number;
	/** true when a later snapshot dropped the item (e.g. `clear`): kept, never zeroed */
	dropped?: boolean;
}

/**
 * A4-a: one observed status move of a work item, folded read-only from the `todo` snapshots
 * already in the JSONL (no wire field, no event type). An unseen item enters at `pending` (the
 * model's start state), so an item first listed directly as `in_progress` still records one
 * move; an unfinished item cleared from the list folds as a single `→ dropped`. Purely derived.
 */
export interface ItemTransition {
	id: number;
	from: string;
	to: string;
	ts: number;
	task: number;
}

/**
 * A4-b: the file footprint of one work item, folded read-only from the `args` recorded on tool
 * START rows (`args` lives there, never on the end row). `writes` = write/edit paths, `reads` =
 * read/grep/ls paths, each with a call count. `writeCalls` / `readCalls` count EVERY such call
 * whether or not a path survived, so a session recorded with `PI_WORKFEED_ARGS=off|shape` or
 * `PI_WORKFEED_CONTENT=0` can be shown as "not collected" instead of "touched no files" — the
 * absence is a recording policy, not zero work (protocol I8).
 */
export interface ItemFiles {
	/** work item id; 0 = file-tool calls with no item attribution */
	item: number;
	writes: Array<{ path: string; count: number }>;
	reads: Array<{ path: string; count: number }>;
	/** write/edit calls whose end row reported failure: attempted on this path, not changed */
	failed: Array<{ path: string; count: number }>;
	writeCalls: number;
	readCalls: number;
}

/**
 * One completion evidence package, aggregated from `t:"evidence"` lines (wire v2).
 * The body is intentionally NOT part of this record: the digest carries only a
 * length and checkable leads. The full body, when present, stays in the JSONL.
 */
export interface EvidenceRecord {
	/** work item the evidence was attached to */
	item?: number;
	/** body length in characters (metadata-only mode keeps just this) */
	textChars: number;
	commit?: string;
	exitCode?: number;
	ts: number;
	task?: number;
}

/** Coverage of completion evidence — counts only packages that were actually submitted. */
export interface EvidenceStats {
	/** evidence packages collected in this session */
	records: EvidenceRecord[];
	/** packages carrying a commit hash or a test exit code */
	checkable: number;
	/** E (0.3.3): packages carrying a commit hash — checkable against the repo */
	commitBacked?: number;
	/** packages carrying only a bare exit code — shows a command ran, not that it checked the requirement */
	exitOnly?: number;
}

/**
 * What a replay could not use, and why. Skipping a bad line is acceptable;
 * skipping it silently is not — the digest has to state how much of the file it
 * could read, or a clean-looking digest hides a hole in the middle of history.
 */
export interface LogIntegrity {
	/** non-empty lines seen */
	lines: number;
	/** 1-based line number of an unparsable *final* line (a killed append), else null */
	tornTail: number | null;
	/** 1-based line numbers that failed to parse in the middle of the file */
	corrupt: number[];
	/** lines that parsed but violate the envelope (wrong `v`, missing/typed-wrong key) */
	badEnvelope: Array<{ line: number; reason: string }>;
	/** event types this version does not know: tolerated, but reported */
	unknown: Array<{ line: number; t: string }>;
}

export interface DigestInput {
	sid: string;
	date: string;
	generatedAt: number;
	model?: string;
	provider?: string;
	/** models seen on turn.start rows, in first-seen order (switch points matter) */
	modelsSeen?: string[];
	/** when each switch happened (turn.start rows); the substrate for tying a restart or an aborted turn to a model change */
	switches?: Array<{ ts: number; model: string; provider?: string }>;
	/** providers that actually answered, in first-seen order; absent when there was only one */
	providersSeen?: string[];
	/** prompt tokens actually sent per turn (input + cacheRead + cacheWrite); no window limit is known from the log, so no share of it is claimed */
	context?: { turns: number; first: number; last: number; peak: number; peakTs: number; peakTask?: number; peakTurn?: number };
	cwd: string;
	/** pi session file, home-collapsed to `~` by the reader; absent when the log has no such row */
	sessionFile?: string;
	events: number;
	tasks: TaskStats[];
	tools: ToolRecord[];
	todos: TodoItem[];
	/** A4-a: observed status moves, folded read-only from the todo snapshots; absent when none */
	transitions?: ItemTransition[];
	/** A4-b: per-work-item file footprint, folded read-only from recorded tool args; absent when no file-tool call */
	filesByItem?: ItemFiles[];
	/** completion evidence packages collected; absent when none were submitted */
	evidence?: EvidenceStats;
	/** prompt→settle timeline facts: task-time sum vs real span, and overlapping pairs */
	timeline?: {
		/** first prompt → last settle, ms; undefined when either endpoint is missing */
		spanMs?: number;
		/** settled-task interval pairs that overlap in wall clock */
		overlaps: Array<{ a: number; b: number; ms: number }>;
	};
	/** cost is unknown when the log carries tokens but no endpoint ever reported one */
	costNote?: string;
	/** wire v3: writer process ids when more than one process wrote this file */
	pids?: number[];
	/** wire v3: per-writer time window, ordered by first activity — separates a sequential restart from concurrent writers */
	writers?: Array<{ pid: number; first: number; last: number }>;
	/** every distinct failed-turn cause (v3 turn.end rows) with how many turns carried it; absent when no turn failed */
	errorCauses?: Array<{ cause: string; count: number; aborted: boolean }>;
	/** session idle estimate (K): wall time between one settled task and the next instruction; `busyGaps`/`busyMs` say how much of that window was actually taken by a task that never settled */
	idle?: { ms: number; maxMs: number; gaps: number; busyGaps?: number; busyMs?: number };
	/** wire v3 checkpoint lifecycle counts; absent when no checkpoint row exists */
	checkpoints?: {
		create: number;
		modify: number;
		deactivate: number;
		fire: number;
		/** 0.4: times a paused (already-fired) watch was re-armed by a real response */
		rearm: number;
		fires: Array<{ trigger?: string; itemId?: number; ts: number; task?: number }>;
		/** timestamps of every todo row, for fire→update response accounting */
		todoRowTs: number[];
		/** 0.4 feedback loop: distinct items that declared a boundary signal, and how many were ever reached by that signal */
		declared?: number;
		kinds?: Array<{ kind: string; n: number }>;
		signalMatched?: number;
		/** deactivated items whose signal never fired at all — a boundary that was declared but unreachable */
		deactivatedNeverFired?: number;
	};
	/** wire v3 completions that failed to persist; absent when none */
	evidenceFailed?: { count: number; lastReason?: string };
	/** how much of the raw stream the tables above actually cover */
	quality?: {
		/** calls that emitted a start line */
		started: number;
		/** calls that emitted both start and end */
		calls: number;
		/** start lines with no matching end line: crash, kill or abort */
		unfinished: number;
		/** finished calls carrying an `item` attribution */
		attributed: number;
		/** calls made after the session's first todo list, and how many of those carry an item; absent when every call was after a list existed */
		afterList?: { calls: number; attributed: number };
		/** settled tasks whose token total is non-zero */
		tasksWithTokens: number;
		/** user prompts seen (one per task) */
		prompts?: number;
		/** prompts with no settle: killed, crashed, or still running */
		unsettled?: number;
		/** compaction runs seen; absent when none happened (no fabricated zero) */
		compaction?: {
			runs: number;
			failed: number;
			/** aborted, or "nothing to compact": an empty answer, not a failure */
			skipped: number;
		lastError?: string;
		lastSkip?: string;
		/** timestamps of compaction runs, for reading against the context-size curve */
		at?: number[];
		};
		/** what the parser had to drop, and why */
		integrity?: LogIntegrity;
	};
}

const pct = (part: number, whole: number): string =>
	whole > 0 ? `${Math.round((part / whole) * 100)}%` : "-";

/**
 * Duration formatting for a human reading the digest.
 *
 * A floor-to-seconds formatter turns a whole column into `0s`, which is worse than
 * useless: "which tool was slow" is the question this digest exists to answer, and
 * every sub-second call then looks identical. So: milliseconds below one second, one
 * decimal below ten seconds, whole seconds above it.
 */
export const fmtDur = (ms: number | undefined): string => {
	if (!ms || ms < 0) return "0s";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const secs = ms / 1000;
	if (secs < 10) {
		const one = secs.toFixed(1);
		return `${one.endsWith(".0") ? one.slice(0, -2) : one}s`;
	}
	const s = Math.round(secs);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h${String(m % 60).padStart(2, "0")}m`;
};

const clip = (text: string, n: number): string => (text.length <= n ? text : text.slice(0, n - 1) + "…");

const fmtTokens = (t: TokenBuckets): string => {
	if (!t || t.total === 0) return "0";
	const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
	const cached = t.cacheRead + t.cacheWrite;
	// "in" used to fold cacheRead in, so 145k fresh input and 145k + 4M cache hits read
	// the same. Fresh input is the number that costs prefill time; cache hits are the
	// number that says the endpoint is doing its job. They must not share a column.
	return `${k(t.input)} in${cached > 0 ? ` (+${k(cached)} cached)` : ""} / ${k(t.output)} out / ${k(t.total)} total`;
};

/** a bare token count, formatted like the buckets above (used by the context-size section) */
const fmtK = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** Slowest tool calls, in duration order (monotonic duration wins over wall clock). */
export function slowestTools(tools: ToolRecord[], n = 5): ToolRecord[] {
	return tools
		.filter((t) => t.durMs !== undefined)
		.slice()
		.sort((a, b) => (b.durMs ?? 0) - (a.durMs ?? 0))
		.slice(0, n);
}

/** Tool calls grouped by name, ordered by total time spent. */
export function toolRollup(tools: ToolRecord[], n = 8): Array<{ name: string; count: number; total: number; max: number; failed: number }> {
	const map = new Map<string, { name: string; count: number; total: number; max: number; failed: number }>();
	for (const t of tools) {
		const e = map.get(t.name) ?? { name: t.name, count: 0, total: 0, max: 0, failed: 0 };
		e.count += 1;
		e.total += t.durMs ?? 0;
		e.max = Math.max(e.max, t.durMs ?? 0);
		e.failed += t.isError ? 1 : 0;
		map.set(t.name, e);
	}
	return [...map.values()].sort((a, b) => b.total - a.total).slice(0, n);
}

/** Retry storm: consecutive same-name failed calls, ordered by ts. A run of ≥3 is a storm. */
export function retryStorms(tools: ToolRecord[]): Array<{ name: string; run: number }> {
	const ordered = tools.slice().sort((a, b) => a.ts - b.ts);
	const storms: Array<{ name: string; run: number }> = [];
	let run = 0;
	let name: string | undefined;
	for (const t of ordered) {
		if (t.isError && t.name === name) run += 1;
		else {
			if (name && run >= 3) storms.push({ name, run });
			name = t.isError ? t.name : undefined;
			run = t.isError ? 1 : 0;
		}
	}
	if (name && run >= 3) storms.push({ name, run });
	return storms;
}

export function buildDigest(input: DigestInput): string {
	const { tasks, tools, todos } = input;
	const lines: string[] = [];

	lines.push("# workfeed digest");
	lines.push("");
	const coverLines = input.quality?.integrity?.lines;
	lines.push(
		`> derived from workfeed-${input.sid}.jsonl — covers events through ${new Date(input.generatedAt).toISOString()}${coverLines ? ` (${coverLines} lines; if the JSONL has more, this digest is stale — rebuild it)` : ""}. Regenerate, do not hand-edit.`,
	);
	lines.push("");
	lines.push(`- session: ${input.sid}`);
	lines.push(`- date: ${input.date}`);
	// A mid-session /model switch used to be invisible: the header kept one model and the
	// slowest task's latency got attributed to the wrong one. turn.start rows know better.
	if (input.modelsSeen && input.modelsSeen.length > 1) {
		lines.push(`- models: ${input.modelsSeen.join(" → ")} (${input.modelsSeen.length - 1} switch)`);
	} else {
		lines.push(`- model: ${input.model ?? "?"}${input.provider ? ` (${input.provider})` : ""}`);
	}
	// A model chain is not a cost chain: two models can share one endpoint, and one session can
	// answer from a self-hosted box and a billed API. Name the providers when more than one answered.
	if (input.providersSeen && input.providersSeen.length > 1) {
		lines.push(`- providers: ${input.providersSeen.join(" → ")}`);
	}
	lines.push(`- cwd: ${input.cwd}`);
	if (input.sessionFile) lines.push(`- session file: ${input.sessionFile}`);
	lines.push(`- events: ${input.events}`);
	if (input.costNote) lines.push(`- ${input.costNote}`);
	lines.push("");

	// ---- data quality: what the tables below cannot tell you ----
	if (input.quality) {
		const q = input.quality;
		const pctAttr = q.calls > 0 ? `${Math.round((q.attributed / q.calls) * 100)}%` : "-";
		lines.push("## data quality");
		lines.push("");
		lines.push(`- tool calls: ${q.calls} finished${q.unfinished > 0 ? `, ${q.unfinished} started without an end line (crash, kill or abort)` : ""}`);
		// The overall share is a mix of two populations: calls made while a list existed and calls
		// made in sessions that never declared one. Stating the restricted rate keeps a low number
		// from reading as "the tool fails to attribute" when half the calls had no list to belong to.
		const al = q.afterList;
		const alNote = al ? ` · after the first list: ${al.attributed}/${al.calls} (${Math.round((al.attributed / al.calls) * 100)}%)` : "";
		lines.push(`- item attribution: ${q.attributed}/${q.calls} calls carry an item (${pctAttr})${alNote}`);
		if (todos.length === 0 && q.calls >= 3) {
			// No todo line means either the extension never loaded or the model never
			// built a list. The digest cannot tell which, so state only what is visible.
			lines.push("- task tracking: no task list was recorded in this session — item attribution is unavailable");
		}
		lines.push(`- token totals: ${q.tasksWithTokens}/${tasks.length} tasks report a non-zero total`);
		const errTurns = tasks.reduce((a, t) => a + (t.errorTurns ?? 0), 0);
		const errMs = tasks.reduce((a, t) => a + (t.errorMs ?? 0), 0);
		if (errTurns > 0) {
			const abTurns = tasks.reduce((a, t) => a + (t.abortedTurns ?? 0), 0);
			const split = abTurns > 0 ? ` (${errTurns - abTurns} error, ${abTurns} aborted)` : "";
			const cs = input.errorCauses ?? [];
			// Turns that failed without any diagnostic on the row are counted but have no cause to
			// show; the difference is stated instead of quietly vanishing from the list.
			const silent = errTurns - cs.reduce((a, c) => a + c.count, 0);
			const silentLabel = silent > 0 ? `, ${silent} without a recorded cause` : "";
			// One distinct cause keeps the old wording; several are all listed with counts, because a
			// single slot used to be overwritten and the earlier failure simply disappeared.
			const causeLabel =
				cs.length === 0
					? "cause on the JSONL turn.end rows"
					: cs.length === 1
						? `cause: ${clip(cs[0].cause, 120)}${cs[0].count > 1 ? ` (${cs[0].count}×)` : ""}${silentLabel}`
						: `causes: ${cs
								.slice(0, 3)
								.map((c) => `${c.count}× ${clip(c.cause, 80)}`)
								.join(", ")}${cs.length > 3 ? ` +${cs.length - 3} more` : ""}${silentLabel}`;
			lines.push(`- error turns: ${errTurns}${split} · ${fmtDur(errMs)} total · ${causeLabel}`);
		}
		if (tasks.length > 0 && (!input.evidence || input.evidence.records.length === 0)) {
			lines.push("- completion evidence: 0 packages (nothing was submitted; absence is neutral, not a failure)");
		}
		if (q.prompts !== undefined) {
			const open = q.unsettled ?? 0;
			lines.push(
				`- task coverage: ${tasks.length}/${q.prompts} prompts have a settle${open > 0 ? ` — ${open} ${open === 1 ? "was" : "were"} killed or ${open === 1 ? "is" : "are"} still open, so ${open === 1 ? "its" : "their"} duration and tokens are unknown, not zero` : ""}`,
			);
		}
		if (input.idle && input.idle.gaps > 0) {
			const busy = input.idle.busyGaps ?? 0;
			lines.push(
				`- session idle: ${fmtDur(input.idle.ms)} across ${input.idle.gaps} gap${input.idle.gaps === 1 ? "" : "s"} between settled tasks (max ${fmtDur(input.idle.maxMs)})` +
					(busy > 0
						? ` — ${busy === 1 ? "one gap contains" : `${busy} gaps contain`} activity of a task with no settle (≈${fmtDur(input.idle.busyMs ?? 0)}), so this window is waiting with unfinished work inside it, not proven idle`
						: " — the agent had finished and waited for the next instruction, not working"),
			);
		}
		// A failed or aborted compaction is invisible in the tables: no task or tool row
		// changes shape, the context just never shrank. Report it instead of letting a
		// clean-looking digest imply the compaction happened.
		if (q.compaction) {
			const c = q.compaction;
			const skipped = c.skipped > 0 ? `${c.skipped} skipped` : undefined;
			// Failures speak first; if there are none, the skipped reason is still worth
			// saying, because "nothing to compact" on a small session is the normal answer.
			const why = c.lastError
				? ` — last: ${clip(c.lastError, 120)}`
				: c.lastSkip
					? ` — skipped: ${clip(c.lastSkip, 120)}`
					: "";
			const parts = [`${c.runs} completed`, `${c.failed} failed`];
			if (skipped) parts.push(skipped);
			lines.push(`- compaction: ${parts.join(", ")}${why}`);
		}
		const integ = q.integrity;
		if (integ) {
			const dropped = integ.corrupt.length + integ.badEnvelope.length;
			lines.push(
				`- log integrity: ${integ.lines} lines, ${dropped} dropped${dropped > 0 ? ` (${integ.corrupt.length} unparsable, ${integ.badEnvelope.length} violating the envelope)` : ""}, ${integ.unknown.length} of unknown type`,
			);
			if (integ.tornTail !== null) {
				lines.push(`- torn tail: line ${integ.tornTail} was an interrupted append; everything before it was used`);
			}
			if (integ.corrupt.length > 0) {
				lines.push(`- corrupt lines: ${integ.corrupt.join(", ")} — facts around them survive, but any ordering near them is lost`);
			}
			for (const bad of integ.badEnvelope.slice(0, 3)) {
				lines.push(`- rejected line ${bad.line}: ${bad.reason}`);
			}
			if (integ.badEnvelope.length > 3) {
				lines.push(`- rejected lines: ${integ.badEnvelope.length} total, first 3 shown`);
			}
			if (integ.unknown.length > 0) {
				lines.push(`- unknown event types: ${[...new Set(integ.unknown.map((u) => u.t))].join(", ")} (ignored; the format is forward compatible)`);
			}
		}
		lines.push("");
	}

	// ---- anomalies: the one-glance section. Data quality explains the reading; this
	// section answers "did anything go wrong". Everything here is derived from the
	// truth layer; a clean session prints one line so the reader never has to guess
	// whether the section was forgotten.
	{
		const anomalyLines: string[] = [];
		const totalTurns = tasks.reduce((a, t) => a + t.turns, 0);
		const errTurns = tasks.reduce((a, t) => a + (t.errorTurns ?? 0), 0);
		const errMs = tasks.reduce((a, t) => a + (t.errorMs ?? 0), 0);
		if (errTurns > 0) {
			const abTurns = tasks.reduce((a, t) => a + (t.abortedTurns ?? 0), 0);
			anomalyLines.push(`- error turns: ${errTurns}/${totalTurns} (${pct(errTurns, totalTurns)} of turns) · ${fmtDur(errMs)} wall time${abTurns > 0 ? ` · ${errTurns - abTurns} error, ${abTurns} aborted` : ""}`);
		}
		const overlaps = input.timeline?.overlaps ?? [];
		if (overlaps.length > 0) {
			const pairs = overlaps.map((o) => `task ${o.a} ↔ task ${o.b} ${fmtDur(o.ms)}`).join("; ");
			anomalyLines.push(`- task overlap: ${pairs} (two processes wrote one file — see pid attribution)`);
		}
		if (input.modelsSeen && input.modelsSeen.length > 1) {
			// Times, not just names: a switch is usually the moment something broke, and without a
			// clock the reader cannot tell whether the restart, the abort and the switch are one
			// event or three.
			const at = (input.switches ?? []).map((s) => new Date(s.ts).toISOString().slice(11, 19) + "Z").join(", ");
			anomalyLines.push(`- model switches: ${input.modelsSeen.join(" → ")}${at ? ` (at ${at})` : ""}`);
		}
		if (input.writers && input.writers.length > 1) {
			// Distinguish the two shapes the old single line conflated: pids that ran
			// one after another (a restart — a gap between windows) vs pids that were
			// active at the same time (concurrent writers — durations must not be summed).
			const w = input.writers;
			let sequential = true;
			for (let i = 0; i < w.length - 1; i += 1) {
				if (w[i + 1].first < w[i].last) {
					sequential = false;
					break;
				}
			}
			if (sequential) {
				// Tie the two events that usually come together: a restart is often followed (or
				// preceded) by a /model change while the user recovers from a hang. Saying it on the
				// restart line saves the reader from cross-reading two lines by hand.
				const parts = w.slice(1).map((b, i) => {
					const from = w[i].last;
					const to = b.first + 60_000;
					const sw = (input.switches ?? []).find((s) => s.ts >= from && s.ts <= to);
					const tail = sw ? ` — model → ${sw.model} ${sw.ts <= b.first ? "at" : "just after"} the restart` : "";
					return `pid ${w[i].pid}→${b.pid} at ${new Date(b.first).toISOString().slice(11, 19)}Z (gap ${fmtDur(b.first - w[i].last)})${tail}`;
				});
				anomalyLines.push(`- writer restarts: ${parts.join("; ")}`);
			} else {
				anomalyLines.push(`- concurrent writers: pids ${w.map((x) => x.pid).join(", ")} wrote overlapping windows (do not sum durations)`);
			}
		} else if (input.pids && input.pids.length > 1) {
			anomalyLines.push(`- multiple writers: pids ${input.pids.join(", ")} appended to this file`);
		}
		if (input.quality && input.quality.unfinished > 0) {
			anomalyLines.push(`- unfinished tool calls: ${input.quality.unfinished} start line${input.quality.unfinished === 1 ? "" : "s"} without an end`);
		}
		const storms = retryStorms(tools);
		if (storms.length > 0) {
			anomalyLines.push(`- retry storms: ${storms.map((s) => `${s.name} ×${s.run}`).join("; ")}`);
		}
		if (input.checkpoints) {
			const c = input.checkpoints;
			const fires = c.fires.slice().sort((a, b) => a.ts - b.ts);
			const byTrigger = (t: string) => fires.filter((f) => f.trigger === t).length;
			const sig = byTrigger("signal");
			// 0.4: the turn trigger was renamed "fallback"→"turns"; count either spelling so a
			// digest over an older log still reports it, and a newer one reports "turns".
			const turns = byTrigger("turns") + byTrigger("fallback");
			const time = byTrigger("time");
			// Response accounting: a fire "responded" when at least one todo row landed
			// after it and before the next fire (or the end of the log). Fires and todo
			// rows are both truth-layer facts; nothing here is judged, only counted.
			let responded = 0;
			for (let i = 0; i < fires.length; i += 1) {
				const nextFireTs = fires[i + 1]?.ts ?? Number.MAX_SAFE_INTEGER;
				if (c.todoRowTs.some((ts) => ts > fires[i].ts && ts < nextFireTs)) responded += 1;
			}
			const ignored = c.fire - responded;
			const trig = sig + turns + time > 0 ? ` (signal ${sig}, turns ${turns}${time > 0 ? `, time ${time}` : ""})` : "";
			// 0.4 made the boundary signal mandatory but gave no feedback on whether it ever worked:
			// a declared signal naming a tool that never runs looks identical to one that simply was
			// not reached. Say which it is, and only when there is something to say.
			const declared = c.declared ?? 0;
			const matched = c.signalMatched ?? 0;
			const kindNote = (c.kinds ?? []).filter((k) => k.n > 0).map((k) => `${k.kind} ${k.n}`).join(", ");
			const declaredNote = declared > 0 && matched < declared ? ` · signals ${declared} declared${kindNote ? ` (${kindNote})` : ""}, ${matched} reached` : "";
			const neverFired = c.deactivatedNeverFired ?? 0;
			const neverNote = neverFired > 0 ? ` · ${neverFired} deactivated without firing` : "";
			anomalyLines.push(
				`- checkpoints: ${c.create} created, ${c.rearm} re-armed, ${c.deactivate} deactivated; fired ${c.fire}${trig}, responded ${responded}, ignored ${ignored}${declaredNote}${neverNote}`,
			);
		}
		if (input.evidenceFailed) {
			const ef = input.evidenceFailed;
			anomalyLines.push(`- completions failed to persist: ${ef.count}${ef.lastReason ? ` — last: ${clip(ef.lastReason, 120)}` : ""}`);
		}
		lines.push("## anomalies");
		lines.push("");
		if (anomalyLines.length === 0) lines.push("- none recorded");
		else lines.push(...anomalyLines);
		lines.push("");
	}

	// ---- tasks ----
	const totalMs = tasks.reduce((a, t) => a + t.ms, 0);
	const span = input.timeline?.spanMs;
	// The old "wall clock" label invited readers to sum taskMs across a restart overlap;
	// the sum and the real span are now both stated, and an overlap line follows the
	// table when two settled tasks shared wall-clock minutes.
	const sumLabel = `task time sum ${fmtDur(totalMs)}`;
	const spanLabel = span !== undefined ? `first prompt → last settle ${fmtDur(span)}` : undefined;
	lines.push(`## tasks (${tasks.length}, ${spanLabel ? `${sumLabel}; ${spanLabel}` : sumLabel})`);
	lines.push("");
	if (tasks.length === 0) {
		lines.push("_none yet_");
	} else {
		lines.push("| # | time | model | turns | turn time | tool time (calls) | tokens | out tok/s | status |");
		lines.push("|---|---|---|---|---|---|---|---|---|");
		for (const t of tasks) {
				const ab = t.abortedTurns ?? 0;
				const turns = `${t.turns}${t.errorTurns ? (ab > 0 ? ` (${t.errorTurns - ab} err, ${ab} abort)` : ` (${t.errorTurns} err)`) : ""}`;
				// Turn time and tool time answer different questions: one is the model thinking,
				// the other is commands running. Merged, a 75-minute task looks like slow tooling.
				// A missing value stays a dash — never 0 (no tool row does not mean no waiting).
				const toolCell = `${t.toolMs !== undefined ? fmtDur(t.toolMs) : "—"} (${t.tools})`;
				const rate =
					t.turnMs !== undefined && t.turnMs > 0 && t.tokens.output > 0
						? (t.tokens.output / (t.turnMs / 1000)).toFixed(1)
						: "—";
			lines.push(
				`| ${t.index} | ${fmtDur(t.ms)} | ${t.model ?? "—"} | ${turns} | ${t.turnMs !== undefined ? fmtDur(t.turnMs) : "—"} | ${toolCell} | ${fmtTokens(t.tokens)} | ${rate} | ${t.aborted ? "aborted" : "ok"} |`,
			);
		}
	}
	const overlaps = input.timeline?.overlaps ?? [];
	if (overlaps.length > 0) {
		// A restart can leave two processes writing the same file side by side; their
		// taskMs sums then double-count the shared minutes. Say so where the sum is shown.
		const pairs = overlaps.map((o) => `task ${o.a} ↔ task ${o.b} ${fmtDur(o.ms)}`).join("; ");
		lines.push("");
		lines.push(`- overlap: ${pairs} — the sums above double-count it`);
	}
	lines.push("");

	// ---- tools ----
	const done = tools.filter((t) => t.durMs !== undefined || t.isError);
	const fails = done.filter((t) => t.isError).length;
	lines.push(`## tools (${tools.length} ${tools.length === 1 ? "call" : "calls"}, ${fails} failed)`);
	lines.push("");
	const rollup = toolRollup(tools);
	if (rollup.length === 0) {
		lines.push("_none yet_");
	} else {
		lines.push("| tool | calls | total | avg | max | failed |");
		lines.push("|---|---|---|---|---|---|");
		for (const r of rollup) {
			const avg = r.count > 0 ? r.total / r.count : 0;
			lines.push(`| ${r.name} | ${r.count} | ${fmtDur(r.total)} | ${fmtDur(avg)} | ${fmtDur(r.max)} | ${r.failed} |`);
		}
	}
	// This rollup counts every recorded call, including calls inside a task that never settled,
	// while the tasks table omits that task on purpose. Without a line here the two sections
	// simply disagree and the reader has to diff them against the JSONL to learn why — the same
	// "state the gap, don't smooth it away" rule the overlap note above already follows.
	{
		const settledIdx = new Set(tasks.map((t) => t.index));
		const orphanCalls = tools.filter((t) => typeof t.task === "number" && !settledIdx.has(t.task)).length;
		if (orphanCalls > 0) {
			const open = Math.max(1, input.quality?.unsettled ?? 0);
			const openLabel = open === 1 ? "a task" : `${open} tasks`;
			lines.push(
				`_${orphanCalls} of these calls sit in ${openLabel} with no settle; ${open === 1 ? "that task is" : "those tasks are"} absent from the table above by design (${open === 1 ? "its" : "their"} duration is unknown, not zero), so this section is meant to exceed the per-task sums._`,
			);
		}
	}
	lines.push("");

	const slow = slowestTools(tools, 5);
	if (slow.length > 0) {
		lines.push("slowest calls");
		lines.push("");
		for (const t of slow) {
			lines.push(`- ${fmtDur(t.durMs)} · ${t.name} · task ${t.task}${t.item ? ` · item ${t.item}` : ""}${t.isError ? " · FAILED" : ""}`);
		}
		lines.push("");
	}

	const failed = tools.filter((t) => t.isError).slice(-5);
	if (failed.length > 0) {
		lines.push("last failures");
		lines.push("");
		for (const t of failed) {
			const code = t.exitCode !== undefined ? ` · exit ${t.exitCode}` : "";
			// A failure with no reason text sends the reader back to the JSONL for the one
			// thing they need. Prefer the last output line — for chained commands and test
			// runners the reason is at the tail, and the first line can read as if it passed.
			const failLine = t.outTail ?? t.outFirst;
			const why = failLine ? ` · ${clip(failLine, 90)}` : "";
			lines.push(`- ${t.name} · task ${t.task}${code}${why} · ${new Date(t.ts).toISOString().slice(11, 19)}Z`);
		}
		lines.push("");
	}

	// ---- context size ----
	// What the model was actually handed each turn: input + cacheRead + cacheWrite from the usage
	// rows, i.e. a measurement, not an estimate. Growth is the session filling its window, and the
	// compaction timestamps let a reader see what it hit before shrinking. Deliberately absent: any
	// share-of-window figure — the limit belongs to the model and changes with it, and the log does
	// not carry it. Printing "78% used" would put an invented number where a real one ends.
	if (input.context) {
		const c = input.context;
		const when = (ts: number) => new Date(ts).toISOString().slice(11, 19) + "Z";
		lines.push("## context size");
		lines.push("");
		lines.push(`- prompt sent: first ${fmtK(c.first)} → last ${fmtK(c.last)} over ${c.turns} turn${c.turns === 1 ? "" : "s"}`);
		lines.push(`- peak: ${fmtK(c.peak)} (task ${c.peakTask ?? "?"} · turn ${c.peakTurn ?? "?"} · ${when(c.peakTs)})`);
		const cmp = input.quality?.compaction?.at ?? [];
		if (cmp.length > 0) {
			lines.push(`- compaction ran at: ${cmp.map(when).join(", ")}`);
		}
		lines.push("_prompt size only; the model's window limit is not recorded in the log, so no share of it is claimed_");
		lines.push("");
	}

	// ---- completion evidence ----
	// Derived from the truth layer only. Counts submitted packages; an item with
	// no evidence is NOT collected, which is a neutral state — not a failure, not
	// an incomplete task, not a compliance breach. No score is computed: evidence is
	// self-reported at completion and locked, so it is a lead for verification, not
	// verification itself (a consumer must not read a number as "verified").
	if (input.evidence && input.evidence.records.length > 0) {
		const e = input.evidence;
		lines.push("## completion evidence");
		lines.push("");
		lines.push(`- collected: ${e.records.length} evidence package${e.records.length === 1 ? "" : "s"}`);
		const strong = e.commitBacked ?? e.records.filter((r) => r.commit !== undefined).length;
		const weak = e.exitOnly ?? e.records.filter((r) => r.commit === undefined && r.exitCode !== undefined).length;
		const textOnly = e.records.length - strong - weak;
		lines.push(
			`- lead strength: ${strong} commit-backed (checkable against the repo) · ${weak} exit-code-only (a command ran, not proof it checked the requirement) · ${textOnly} text only`,
		);
		lines.push(
			"- note: self-reported at completion and locked; a lead for verification, not verification itself. Items without evidence are simply not collected — not failed, incomplete, or non-compliant.",
		);
		lines.push("");
		lines.push("| item | evidence | checkable | recorded |");
		lines.push("|---|---|---|---|");
		for (const rec of e.records) {
			const lead = rec.commit
				? `commit ${clip(rec.commit, 16)}`
				: rec.exitCode !== undefined
					? `exit ${rec.exitCode}`
					: "—";
			lines.push(
				`| ${rec.item ?? "—"} | ${rec.textChars} chars | ${lead} | ${new Date(rec.ts).toISOString().slice(11, 19)}Z |`,
			);
		}
		lines.push("");
	}

	// ---- todo ----
	lines.push(`## todo items (${todos.length})`);
	lines.push("");
	if (todos.length === 0) {
		lines.push("_none_");
	} else {
		const doneCount = todos.filter((t) => t.status === "completed").length;
		const droppedCount = todos.filter((t) => t.dropped).length;
		const elapsedTotal = todos.reduce((a, t) => a + t.elapsedMs, 0);
		lines.push(
			`${doneCount}/${todos.length} completed · accumulated in-progress time ${fmtDur(elapsedTotal)}${droppedCount > 0 ? ` · ${droppedCount} dropped from the list (timing kept)` : ""}`,
		);
		lines.push("");
		lines.push("| id | status | elapsed | share | text |");
		lines.push("|---|---|---|---|---|");
		for (const t of todos) {
			const status = t.dropped ? `${t.status} · dropped` : t.status;
			// `0s` here never meant "no work happened": it means the item was flipped in one
			// snapshot and never had a measured in_progress interval. An em dash reads as
			// "unmeasured", which is what it is.
			const elapsed = t.elapsedMs > 0 ? fmtDur(t.elapsedMs) : "—";
			lines.push(`| ${t.id} | ${status} | ${elapsed} | ${pct(t.elapsedMs, elapsedTotal)} | ${clip(t.text.replace(/\|/g, "\\|"), 60)} |`);
		}
		lines.push("");
		lines.push("_elapsed is wall-clock time while the item was in_progress — model, tool and human wait all count, and it may span several tasks. A \"—\" row had no measured in_progress interval (typically a batch status flip), not zero work._");
	}
	lines.push("");

	// ---- item transitions (A4-a) ----
	// Read-only fold of the todo snapshots: when each work item's status actually moved, so the
	// reader sees progress over time without re-merging snapshots. An item enters at "pending";
	// dropping an unfinished item is a "→ dropped" move. Derived from rows already in the log.
	const transitions = input.transitions ?? [];
	if (transitions.length > 0) {
		const shown = transitions.slice(-20);
		lines.push(`## item transitions (${transitions.length})`);
		lines.push("");
		lines.push("| item | transition | at | task |");
		lines.push("|---|---|---|---|");
		for (const tr of shown) {
			lines.push(`| ${tr.id} | ${tr.from} → ${tr.to} | ${new Date(tr.ts).toISOString().slice(11, 19)}Z | ${tr.task} |`);
		}
		lines.push("");
		if (transitions.length > shown.length) {
			lines.push(`_showing the last ${shown.length} of ${transitions.length} moves_`);
			lines.push("");
		}
	}

	// ---- files by item (A4-b) ----
	// Read-only fold of `args.path` from tool START rows, grouped by work item, then compressed:
	// paths are made relative to the session cwd when they fall under it, repeated calls fold to
	// "×N", the first 5 write and 5 read paths per item are listed (writes first), and a call
	// whose args were not recorded is shown as "未采集" rather than dropped — absence of a path is
	// a recording policy, not "no file was touched". Marks: `+` write, `~` read, `!` a write that
	// its END row reported as failed (attempted, not changed — the path lives only on the start
	// row, so the outcome can only be reconciled when the end row arrives). This surfaces captured
	// data only; it adds no way to edit or reconstruct what was not written.
	const filesByItem = input.filesByItem ?? [];
	if (filesByItem.length > 0) {
		const cwd = (input.cwd || "").replace(/[\\/]+$/, "");
		const rel = (p: string): string =>
			cwd && (p.startsWith(cwd + "/") || p.startsWith(cwd + "\\")) ? p.slice(cwd.length + 1) : p;
		const cap = (arr: Array<{ path: string; count: number }>, mark: string, more: string): string[] => {
			const top = arr.slice(0, 5);
			const overflow = arr.length - top.length;
			const parts = top.map((f) => `${mark}${clip(f.path.replace(/\|/g, "\\|"), 48)}${f.count > 1 ? `×${f.count}` : ""}`);
			if (overflow > 0) parts.push(`(+${overflow}${more})`);
			return parts;
		};
		const ordered = [...filesByItem].sort((a, b) => a.item - b.item);
		const shownItems = ordered.slice(0, 8);
		lines.push(`## files by item (${filesByItem.length} ${filesByItem.length === 1 ? "item" : "items"})`);
		lines.push("");
		for (const fi of shownItems) {
			const label = fi.item === 0 ? "_(unattributed)_" : `#${fi.item}`;
			const knownW = fi.writes.reduce((a, x) => a + x.count, 0);
			const knownR = fi.reads.reduce((a, x) => a + x.count, 0);
			const knownF = (fi.failed ?? []).reduce((a, x) => a + x.count, 0);
			const missW = Math.max(0, fi.writeCalls - knownW - knownF);
			const missR = Math.max(0, fi.readCalls - knownR);
			const parts = [
				...cap(fi.writes.map((w) => ({ path: rel(w.path), count: w.count })), "+", " w)"),
				...cap((fi.failed ?? []).map((w) => ({ path: rel(w.path), count: w.count })), "!", " failed w)"),
				...cap(fi.reads.map((r) => ({ path: rel(r.path), count: r.count })), "~", " r)"),
			];
			if (missW > 0) parts.push(`_(w not collected ${missW})_`);
			if (missR > 0) parts.push(`_(r not collected ${missR})_`);
			lines.push(`- ${label} (${fi.writeCalls}w ${fi.readCalls}r): ${parts.join(" ")}`);
		}
		lines.push("");
		if (ordered.length > shownItems.length) {
			lines.push(`_showing ${shownItems.length} of ${ordered.length} items by id_`);
			lines.push("");
		}
	}

	return lines.join("\n");
}
