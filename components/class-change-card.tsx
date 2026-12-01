"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { buttonVariants } from "@/components/ui/button";
import { conditionsLines, conditionsSummary, dayLabel, DEPTH_LABELS, difficultyInfo, isClassMaterial, isDifficulty, KIND_LABELS, MATERIAL_LABELS, modeLabel, STANCE_LABELS, WEIGHT_LABELS, type Assessment, type ClassPosition, type Depth, type ExamConditions, type Lecture, type SkillWeightValue, type TeachingNoteMode } from "@/src/core";
import { RotateCcwIcon } from "lucide-react";
import { useNotifyHub } from "@/components/server-events";
import { useSettingsSaved } from "@/components/settings-signal";
import { cn } from "@/lib/utils";

/**
 * A Short question change, in the transcript (WP8, 2026-11-25; WP9: lectures, the class position, skill weights and class
 * settings): what the agent wrote when the learner stated a fact about the class (an assessment or a lecture added,
 * changed or removed; where the class is; how much the exams use a skill; the class's title, language, pace or folder)
 * or about themselves (a self-report), as one compact card in the
 * transcript's card style (the lesson-result card's), with Undo. Undo reverts exactly that change and is offered only
 * while the class still holds it (GET /api/chats/[id]/class-changes; the server reads the change from the record, never
 * from this card).
 */

const BTN = buttonVariants({ variant: "secondary", size: "sm" });

/** The change as the tool result's details carry it (agent/tools/class-facts.ts ClassChange). */
export type ClassChangeData =
	| { kind: "assessment"; courseId: string; action: "added" | "updated" | "removed"; before: Assessment | null; after: Assessment | null; skillNames: string[] }
	| { kind: "self-report"; courseId: string; report: { stance: "know" | "shaky" | "dont_know"; note: string; at: string }; skillNames: string[] }
	| { kind: "lecture"; courseId: string; action: "added" | "updated" | "removed"; before: Lecture | null; after: Lecture | null; fromFiles?: true; skillNames: string[] }
	| { kind: "position"; courseId: string; before: ClassPosition | null; after: ClassPosition | null; label: string | null; beforeLabel: string | null }
	| { kind: "weights"; courseId: string; before: Record<string, { w: number } | null>; after: Record<string, { w: number } | null>; names: Record<string, string> }
	| { kind: "setting"; courseId: string; field: "title" | "language" | "pace" | "folder" | "material" | "difficulty"; before: string | null; after: string | null; session?: { chatId: string; before: string | null; after: string | null } }
	// WP9 review 1, finding 13
	| { kind: "self-report-retract"; courseId: string; before: Array<{ stance: "know" | "shaky" | "dont_know"; skillIds: string[] }>; skillNames: string[] }
	| { kind: "note"; courseId: string; noteId: string; before: { title: string; date: string }; after: { title: string; date: string } }
	// WP11: a class teaching note (Short question, a session's tutor, a session's Feedback), and focus / skip
	| { kind: "teaching-note"; courseId: string; action: "added" | "updated" | "removed"; before: { text: string; mode?: TeachingNoteMode } | null; after: { text: string; mode?: TeachingNoteMode } | null }
	| { kind: "focus"; courseId: string; before: Record<string, "focus" | "skip" | null>; after: Record<string, "focus" | "skip" | null>; names: Record<string, string> }
	// WP11 review 1, finding 11: a skill-map re-draft with the learner's words (Undo cancels it or restores the earlier proposal)
	| { kind: "redraft"; courseId: string; requestId: string; instruction: string; previous: { createdAt: string } | null }
	// class redesign phase 1 (S5): how deep a skill is needed, and how an assessment is sat
	| { kind: "depth"; courseId: string; assessmentId?: string; assessmentTitle?: string; before: Record<string, DepthEntry | null>; after: Record<string, DepthEntry | null>; names: Record<string, string>; addedToScope?: string[]; scopeWasUnmapped?: true; lowered?: Array<{ skillId: string; exams: Depth; reason?: string }> }
	| { kind: "conditions"; courseId: string; assessmentId?: string; assessmentTitle?: string; before: ExamConditions | null; after: ExamConditions | null }
	// class redesign phase 1 (S4, feedback changes anything): this session's own pace or problem size, and a line of the
	// learner's general profile
	| { kind: "session-setting"; courseId: string; chatId: string; field: "pace" | "difficulty" | "language"; before: string | null; after: string | null; followsClass?: true }
	| { kind: "profile"; courseId: string; line: string; before: string | null; after: string | null };

type DepthEntry = { depth: Depth; source: "estimated" | "exams" | "learner"; reason?: string };

const FIELD_LABELS: Record<"title" | "language" | "pace" | "folder" | "material" | "difficulty", string> = { title: "Class name", language: "Class language", pace: "Class pace", folder: "Folder", material: "Class material", difficulty: "Problem size" };
const LANGUAGE_NAMES: Record<string, string> = { en: "English", nb: "Norwegian" };
const settingValue = (field: string, v: string | null): string =>
	v === null ? (field === "folder" ? "no folder" : field === "material" ? "Mixed" : "default") : field === "language" ? (LANGUAGE_NAMES[v] ?? v) : field === "material" && isClassMaterial(v) ? MATERIAL_LABELS[v] : field === "difficulty" && isDifficulty(v) ? difficultyInfo(v).label : v;

/** "You said: unsure" (the one self-report wording, SPEC §9). */
const STANCE = (s: "know" | "shaky" | "dont_know") => `You said: ${STANCE_LABELS[s]}`;

/** The card's lines. Pure. */
export function classChangeLines(change: ClassChangeData, now: number = Date.now()): { eyebrow: string; title: string; lines: string[] } {
	const day = (d: string) => dayLabel(d, now);
	if (change.kind === "self-report") {
		return {
			eyebrow: "Noted",
			title: `${STANCE(change.report.stance)} · ${change.skillNames.join(", ")}`,
			lines: [change.report.stance === "know" ? "A short check comes up soon; practice results count over this." : change.report.stance === "dont_know" ? "It comes first in Next up or comes back for review." : "Its review comes sooner."],
		};
	}
	if (change.kind === "lecture") {
		const l = change.after ?? change.before!;
		const verb = change.action === "added" ? "Added" : change.action === "updated" ? "Changed" : "Removed";
		const moved = change.action === "updated" && change.before && change.before.date !== l.date ? ` (was ${change.before.date ? day(change.before.date) : "no date"})` : "";
		return {
			eyebrow: `${verb} · Lecture`,
			title: l.title,
			lines: [`${l.date ? day(l.date) : "no date"}${moved}`, ...(l.topics ? [l.topics] : []), ...(change.skillNames.length > 0 ? [`Skills: ${change.skillNames.join(", ")}`] : [])],
		};
	}
	if (change.kind === "position") {
		if (!change.after) return { eyebrow: "Class position", title: "Follows the lecture dates", lines: change.beforeLabel ? [`Was: ${change.beforeLabel}`] : [] };
		return {
			eyebrow: "Class position",
			title: change.label ? `Class is at ${change.label}` : `Class covered ${change.after.coveredThrough ?? "…"}`,
			lines: [...(change.label && change.after.coveredThrough ? [`Covered ${change.after.coveredThrough}`] : []), ...(change.after.note ? [change.after.note] : []), ...(change.beforeLabel && change.beforeLabel !== change.label ? [`Was: ${change.beforeLabel}`] : [])],
		};
	}
	if (change.kind === "weights") {
		const entries = Object.entries(change.after);
		return {
			eyebrow: "Exam weights",
			title: entries.map(([id]) => change.names[id] ?? id).join(", "),
			lines: entries.map(([id, e]) => `${change.names[id] ?? id}: ${e ? WEIGHT_LABELS[e.w as SkillWeightValue] ?? `weight ${e.w}` : "back to the default"}${change.before[id] && e && change.before[id]!.w !== e.w ? ` (was ${change.before[id]!.w})` : ""}`),
		};
	}
	if (change.kind === "setting") {
		return { eyebrow: FIELD_LABELS[change.field], title: settingValue(change.field, change.after), lines: [`Was: ${settingValue(change.field, change.before)}`, ...(change.session ? ["This session follows it now too"] : [])] };
	}
	if (change.kind === "session-setting") {
		const label = change.field === "pace" ? "Pace" : change.field === "language" ? "Language" : "Problem size";
		if (change.followsClass) return { eyebrow: `${label} · This session`, title: settingValue(change.field, change.after), lines: [`Was: ${settingValue(change.field, change.before)}`, "Now as the class has it"] };
		return { eyebrow: `${label} · This session only`, title: settingValue(change.field, change.after), lines: [`Was: ${settingValue(change.field, change.before)}`, "The class keeps its own"] };
	}
	if (change.kind === "profile") {
		return { eyebrow: "How I learn best · Every class", title: change.line, lines: ["Added to your profile in Settings → Learner; each class's own settings and notes still come first"] };
	}
	if (change.kind === "self-report-retract") {
		const was = [...new Set(change.before.map((r) => STANCE_LABELS[r.stance]))];
		return { eyebrow: "Taken back", title: change.skillNames.join(", "), lines: [`You had said: ${was.join("; ")}`, "Your practice results decide it again."] };
	}
	if (change.kind === "teaching-note") {
		const n = change.after ?? change.before!;
		const verb = change.action === "added" ? "Saved to class notes" : change.action === "updated" ? "Changed · Teaching note" : "Removed · Teaching note";
		// WP11 review 1, finding 15: a removed note's scope is in the past tense (the class no longer follows it)
		const scope = change.action === "removed"
			? n.mode ? `Was followed ${modeLabel(n.mode)}; no session follows it now` : "Sessions of this class no longer follow it"
			: n.mode ? `Followed ${modeLabel(n.mode)}` : "Every session of this class follows it";
		return { eyebrow: verb, title: n.text, lines: [scope] };
	}
	if (change.kind === "redraft") {
		return {
			eyebrow: "Skill map · Re-draft",
			title: change.instruction,
			// class redesign phase 1: the new map activates as it lands, so Undo can only stop it while it drafts
			lines: [change.previous ? "Replaces the proposal that was waiting; Undo puts it back" : "Becomes the class's map as soon as it is ready (Skill map); Undo stops it while it drafts"],
		};
	}
	if (change.kind === "focus") {
		const entries = Object.entries(change.after);
		const word = (s: "focus" | "skip" | null) => (s === "skip" ? "Skipped" : s === "focus" ? "First in Next up" : "Back to normal");
		return { eyebrow: "What is taught", title: entries.map(([id]) => change.names[id] ?? id).join(", "), lines: [...new Set(entries.map(([, s]) => word(s)))] };
	}
	if (change.kind === "depth") {
		const entries = Object.entries(change.after);
		const word = (e: DepthEntry | null) => (!e ? "Back to the exams" : e.source === "learner" ? DEPTH_LABELS[e.depth] : `Back to the exams: ${DEPTH_LABELS[e.depth]}`);
		const wasWord = (e: DepthEntry | null | undefined) => (e ? DEPTH_LABELS[e.depth] : null);
		// CR1 review fix 10: the skills the change put on the assessment, which did not cover them
		const added = change.addedToScope ?? [];
		const scopeLine = added.length > 0 ? [`Added to ${change.assessmentTitle ?? "the assessment"}'s skills: ${added.map((id) => change.names[id] ?? id).join(", ")}${change.scopeWasUnmapped ? " (it listed none before)" : ""}`] : [];
		return {
			eyebrow: change.assessmentTitle ? `Depth · ${change.assessmentTitle}` : "Depth",
			title: entries.map(([id]) => change.names[id] ?? id).join(", "),
			lines: [
				...entries.map(([id, e]) => {
					const was = wasWord(change.before[id]);
					return `${change.names[id] ?? id}: ${word(e)}${was && (!e || e.depth !== change.before[id]!.depth) ? ` (was ${was})` : ""}`;
				}),
				...scopeLine,
				// S4, owner rule: lowered below what the exams ask, said plainly
				...(change.lowered ?? []).map((l) => `The exams ask for ${DEPTH_LABELS[l.exams]} on ${change.names[l.skillId] ?? l.skillId}${l.reason ? ` (${l.reason})` : ""}`),
			],
		};
	}
	if (change.kind === "conditions") {
		const lines = conditionsLines(change.after);
		return {
			eyebrow: change.assessmentTitle ? `How it is sat · ${change.assessmentTitle}` : "How exams are sat",
			title: change.after ? conditionsSummary(change.after) || "No conditions" : "Conditions removed",
			lines: change.after ? lines : change.before ? [`Was: ${conditionsSummary(change.before) || "nothing"}`] : [],
		};
	}
	if (change.kind === "note") {
		const moved = change.before.date !== change.after.date ? [`Was ${day(change.before.date)}`] : [];
		return { eyebrow: "Lecture note", title: change.after.title, lines: [day(change.after.date), ...(change.before.title !== change.after.title ? [`Was: ${change.before.title}`] : []), ...moved] };
	}
	const a = change.after ?? change.before!;
	const verb = change.action === "added" ? "Added" : change.action === "updated" ? "Changed" : "Removed";
	const when = a.date ? day(a.date) : "no date";
	const moved = change.action === "updated" && change.before && change.before.date !== a.date ? ` (was ${change.before.date ? day(change.before.date) : "no date"})` : "";
	return {
		eyebrow: `${verb} · ${KIND_LABELS[a.kind]}`,
		title: a.title,
		lines: [`${when}${moved}`, ...(a.topics ? [a.topics] : []), ...(change.skillNames.length > 0 ? [`Skills: ${change.skillNames.join(", ")}`] : [])],
	};
}

/** The card's body, separate from the fetch so it renders in tests. `status`: applied = Undo offered; changed = undone or
 *  changed since; null = not known yet. */
export function ClassChangeView({ change, status, busy = false, error, onUndo }: { change: ClassChangeData; status: "applied" | "changed" | "undone" | null; busy?: boolean; error?: string | null; onUndo: () => void }) {
	const { eyebrow, title, lines } = classChangeLines(change);
	return (
		<div data-testid="class-change" data-status={status ?? "unknown"} className="my-3 rounded-xl border bg-card px-4 py-3">
			<div className="lh-eyebrow text-muted-foreground">{eyebrow}</div>
			<div className={cn((status === "undone" || status === "changed") && "opacity-60")}>
				<div className={cn("text-chrome font-semibold", ((change.kind === "assessment" || change.kind === "lecture") && change.action === "removed") || status === "undone" ? "line-through decoration-muted-foreground" : null)}>{title}</div>
				{lines.map((l, i) => (
					<div key={i} className="text-meta text-muted-foreground">
						{l}
					</div>
				))}
			</div>
			{/* UI round 8: the state change is a line of its own where Undo was, not small grey text in a corner */}
			{(status === "undone" || status === "changed") && (
				<p className="mt-2 flex items-center gap-1.5 rounded-md bg-raised px-2 py-1 text-meta text-foreground" data-testid="class-change-status">
					<RotateCcwIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
					{status === "undone" ? "Undone." : "Undone or changed since, so it can't be undone from here."}
				</p>
			)}
			{status === "applied" && (
				<div className="mt-2">
					<button type="button" className={BTN} disabled={busy} data-testid="class-change-undo" onClick={onUndo}>
						Undo
					</button>
				</div>
			)}
			{error && <p className="mt-1 text-meta text-error">{error}</p>}
		</div>
	);
}

/** S4: what one feedback changed, as ONE card: "Applied 3 changes", each change a row with its own Undo, and "Undo all"
 *  while every change still holds (the server reads them from the record: keys `<toolCallId>` and `<toolCallId>.<n>`). */
export function FeedbackChangesView({ changes, status, rowStatus, busy = false, error, onUndoAll, onUndoRow }: {
	changes: readonly ClassChangeData[];
	/** The whole group: applied = "Undo all" offered. */
	status: "applied" | "changed" | "undone" | null;
	rowStatus: ReadonlyArray<"applied" | "changed" | "undone" | null>;
	busy?: boolean;
	error?: string | null;
	onUndoAll: () => void;
	onUndoRow: (i: number) => void;
}) {
	const n = changes.length;
	return (
		<div data-testid="feedback-changes" data-status={status ?? "unknown"} className="my-3 rounded-xl border bg-card px-4 py-3">
			<div className="flex items-center justify-between gap-3">
				<div className="lh-eyebrow text-muted-foreground">{status === "undone" ? `Undid ${n} changes` : `Applied ${n} changes`}</div>
				{status === "applied" && (
					<button type="button" className={BTN} disabled={busy} data-testid="feedback-changes-undo-all" onClick={onUndoAll}>
						Undo all
					</button>
				)}
			</div>
			<ul className="mt-2 divide-y divide-border">
				{changes.map((change, i) => {
					const { eyebrow, title, lines } = classChangeLines(change);
					const row = status === "undone" ? "undone" : rowStatus[i] ?? null;
					return (
						<li key={i} className="flex items-start justify-between gap-3 py-2" data-testid="feedback-change-row" data-status={row ?? "unknown"}>
							<div className={cn("min-w-0", (row === "undone" || row === "changed") && "opacity-60")}>
								<div className="text-meta text-muted-foreground">{eyebrow}</div>
								<div className={cn("text-chrome font-semibold", row === "undone" && "line-through decoration-muted-foreground")}>{title}</div>
								{lines.map((l, j) => (
									<div key={j} className="text-meta text-muted-foreground">
										{l}
									</div>
								))}
								{(row === "undone" || row === "changed") && <div className="text-meta text-foreground">{row === "undone" ? "Undone." : "Undone or changed since."}</div>}
							</div>
							{row === "applied" && (
								<button type="button" className={cn(BTN, "shrink-0")} disabled={busy} data-testid="feedback-change-undo" onClick={() => onUndoRow(i)}>
									Undo
								</button>
							)}
						</li>
					);
				})}
			</ul>
			{error && <p className="mt-1 text-meta text-error">{error}</p>}
		</div>
	);
}

/** S4: a feedback_apply result in the transcript: one change is the usual card; several are one grouped card. */
export function FeedbackChangesCard({ chatId, toolCallId, changes }: { chatId: string; toolCallId: string; changes: readonly ClassChangeData[] }) {
	const group = useClassChanges(chatId, [toolCallId, ...changes.map((_, i) => `${toolCallId}.${i}`)]);
	if (changes.length === 1) return <ClassChangeView change={changes[0]!} status={group.status[0] ?? null} busy={group.busy} error={group.error} onUndo={() => void group.undo(0)} />;
	return <FeedbackChangesView changes={changes} status={group.status[0] ?? null} rowStatus={group.status.slice(1)} busy={group.busy} error={group.error} onUndoAll={() => void group.undo(0)} onUndoRow={(i) => void group.undo(i + 1)} />;
}

export function ClassChangeCard({ chatId, toolCallId, change }: { chatId: string; toolCallId: string; change: ClassChangeData }) {
	const { status, busy, error, undo } = useClassChange(chatId, toolCallId);
	return <ClassChangeView change={change} status={status} busy={busy} error={error} onUndo={() => void undo()} />;
}

/** A change card's status and Undo, by its key (a tool call id, or a Feedback marker's id: WP11). */
export function useClassChange(chatId: string, toolCallId: string) {
	const one = useClassChanges(chatId, [toolCallId]);
	return { status: one.status[0] ?? null, busy: one.busy, error: one.error, undo: () => one.undo(0) };
}

type CardStatus = "applied" | "changed" | "undone" | null;

/** A status read landing on the cards: an Undo done here stays "undone" (a later read of "changed" is the same thing
 *  said less exactly). Pure. */
export function statusesAfterRead(prev: readonly CardStatus[], keys: readonly string[], all: Readonly<Record<string, "applied" | "changed">>): CardStatus[] {
	return keys.map((k, i) => (prev[i] === "undone" ? "undone" : (all[k] ?? prev[i] ?? null)));
}

/** S4 review 5: which status reads may land. Only the newest read started lands, none while an Undo runs (it starts a
 *  read of its own when it ends), and a second Undo while one runs is refused. Pure state, held in a ref. */
export function cardReadGate() {
	let seq = 0;
	let undoing = false;
	return {
		/** A read starts: its ticket. */
		read: () => ++seq,
		/** May this read's answer land? */
		lands: (ticket: number) => ticket === seq && !undoing,
		/** An Undo starts (false: one already runs); every read in flight is dropped. */
		beginUndo: () => {
			if (undoing) return false;
			undoing = true;
			seq++;
			return true;
		},
		endUndo: () => {
			undoing = false;
		},
	};
}

/** The cards right after Undo `i` went through (S4 review 5: optimistic, so no read in flight can re-offer it). A grouped
 *  card's keys are the group's, then `<group>.<n>` per row: "Undo all" undoes every row; a row's Undo ends "Undo all".
 *  Pure. */
export function statusesAfterUndo(prev: readonly CardStatus[], keys: readonly string[], i: number): CardStatus[] {
	const grouped = keys.length > 1 && keys.slice(1).every((k) => k.startsWith(`${keys[0]}.`));
	return prev.map((s, j) => (j === i || (grouped && i === 0) ? "undone" : grouped && j === 0 ? "changed" : s));
}

/** Several cards' (or one grouped card's rows') status and Undo, by key, from one status request. After an Undo every
 *  key is read again (undoing all of a group changes its rows; undoing a row ends the group's "Undo all"). */
export function useClassChanges(chatId: string, keys: readonly string[]) {
	const keyList = keys.join("\n");
	const [status, setStatus] = useState<CardStatus[]>(() => keys.map(() => null));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// S4 review 5: only the newest status read lands (an older one in flight never re-enables "Undo all"), none while an
	// Undo runs, and a second click while one runs does nothing
	const gate = useRef(cardReadGate()).current;
	const load = useCallback(() => {
		const mine = gate.read();
		fetch(`/api/chats/${encodeURIComponent(chatId)}/class-changes`, { cache: "no-store" })
			.then((r) => (r.ok ? (r.json() as Promise<Record<string, "applied" | "changed">>) : null))
			.then((all) => {
				if (!all || !gate.lands(mine)) return;
				setStatus((prev) => statusesAfterRead(prev, keyList.split("\n"), all));
			})
			.catch(() => {});
	}, [chatId, keyList, gate]);
	useEffect(() => load(), [load]);
	const hub = useNotifyHub();
	useEffect(() => {
		if (!hub) return;
		// S4 review 10: a session's own pace and the profile live outside the class: their writes say record-changed
		const offs = [hub.subscribe("turn-settled", () => load()), hub.subscribe("courses-changed", () => load()), hub.subscribe("record-changed", (p) => p.chatId === chatId && load())];
		return () => offs.forEach((off) => off());
	}, [hub, load, chatId]);
	useSettingsSaved((section) => {
		if (section === "lesson" || section === "learner") load();
	});
	const undo = async (i: number) => {
		const all = keyList.split("\n");
		const key = all[i];
		if (key === undefined || !gate.beginUndo()) return;
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/class-changes/${encodeURIComponent(key)}`, { method: "POST" });
			if (res.ok) {
				setStatus((prev) => statusesAfterUndo(prev, all, i));
			} else {
				setError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Could not undo");
			}
		} catch {
			setError("Could not reach the server — try again.");
		} finally {
			gate.endUndo();
			setBusy(false);
			load();
		}
	};
	return { status, busy, error, undo };
}
