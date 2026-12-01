"use client";

import { useCallback, useEffect, useState } from "react";
import { buttonVariants } from "@/components/ui/button";
import { conditionsLines, conditionsSummary, dayLabel, DEPTH_LABELS, difficultyInfo, isClassMaterial, isDifficulty, KIND_LABELS, MATERIAL_LABELS, modeLabel, STANCE_LABELS, WEIGHT_LABELS, type Assessment, type ClassPosition, type Depth, type ExamConditions, type Lecture, type SkillWeightValue, type TeachingNoteMode } from "@/src/core";
import { RotateCcwIcon } from "lucide-react";
import { useNotifyHub } from "@/components/server-events";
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
	| { kind: "setting"; courseId: string; field: "title" | "language" | "pace" | "folder" | "material" | "difficulty"; before: string | null; after: string | null }
	// WP9 review 1, finding 13
	| { kind: "self-report-retract"; courseId: string; before: Array<{ stance: "know" | "shaky" | "dont_know"; skillIds: string[] }>; skillNames: string[] }
	| { kind: "note"; courseId: string; noteId: string; before: { title: string; date: string }; after: { title: string; date: string } }
	// WP11: a class teaching note (Short question, a session's tutor, a session's Feedback), and focus / skip
	| { kind: "teaching-note"; courseId: string; action: "added" | "updated" | "removed"; before: { text: string; mode?: TeachingNoteMode } | null; after: { text: string; mode?: TeachingNoteMode } | null }
	| { kind: "focus"; courseId: string; before: Record<string, "focus" | "skip" | null>; after: Record<string, "focus" | "skip" | null>; names: Record<string, string> }
	// WP11 review 1, finding 11: a skill-map re-draft with the learner's words (Undo cancels it or restores the earlier proposal)
	| { kind: "redraft"; courseId: string; requestId: string; instruction: string; previous: { createdAt: string } | null }
	// class redesign phase 1 (S5): how deep a skill is needed, and how an assessment is sat
	| { kind: "depth"; courseId: string; assessmentId?: string; assessmentTitle?: string; before: Record<string, DepthEntry | null>; after: Record<string, DepthEntry | null>; names: Record<string, string>; addedToScope?: string[]; scopeWasUnmapped?: true }
	| { kind: "conditions"; courseId: string; assessmentId?: string; assessmentTitle?: string; before: ExamConditions | null; after: ExamConditions | null };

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
		return { eyebrow: FIELD_LABELS[change.field], title: settingValue(change.field, change.after), lines: [`Was: ${settingValue(change.field, change.before)}`] };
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

export function ClassChangeCard({ chatId, toolCallId, change }: { chatId: string; toolCallId: string; change: ClassChangeData }) {
	const { status, busy, error, undo } = useClassChange(chatId, toolCallId);
	return <ClassChangeView change={change} status={status} busy={busy} error={error} onUndo={() => void undo()} />;
}

/** A change card's status and Undo, by its key (a tool call id, or a Feedback marker's id: WP11). */
export function useClassChange(chatId: string, toolCallId: string) {
	const [status, setStatus] = useState<"applied" | "changed" | "undone" | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const load = useCallback(() => {
		fetch(`/api/chats/${encodeURIComponent(chatId)}/class-changes`, { cache: "no-store" })
			.then((r) => (r.ok ? (r.json() as Promise<Record<string, "applied" | "changed">>) : null))
			.then((all) => {
				if (all && all[toolCallId]) setStatus((s) => (s === "undone" ? s : all[toolCallId]!));
			})
			.catch(() => {});
	}, [chatId, toolCallId]);
	useEffect(() => load(), [load]);
	const hub = useNotifyHub();
	useEffect(() => {
		if (!hub) return;
		const offs = [hub.subscribe("turn-settled", () => load()), hub.subscribe("courses-changed", () => load())];
		return () => offs.forEach((off) => off());
	}, [hub, load]);
	const undo = async () => {
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/class-changes/${encodeURIComponent(toolCallId)}`, { method: "POST" });
			if (res.ok) setStatus("undone");
			else {
				setError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Could not undo");
				load();
			}
		} catch {
			setError("Could not reach the server — try again.");
		} finally {
			setBusy(false);
		}
	};
	return { status, busy, error, undo };
}
