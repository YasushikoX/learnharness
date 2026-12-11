"use client";

import { useState } from "react";
import Link from "next/link";
import { CheckIcon, ChevronRightIcon, LockIcon, Loader2Icon } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { ShortList, shortRows } from "@/components/ui/short-list";
import { ErrorNotice } from "@/components/ui/error-notice";
import { COURSE_MODE_LABEL, DEPTH_LABELS, dayLabel, type CourseMode, type CourseView, type Pace } from "@/src/core";
import type { HeavyGap, LectureProgress, LectureSessionRef, LecturesProgressView, StudyFocusView, TopicProgress, TopicStatus, WeightTier } from "@/src/core";
import { continueText, lectureDisplayName, resumableWalkOf, sessionsOfGroup } from "@/src/core";
import { HEAD_COUNT, PAGE_HEAD } from "@/components/section-heads";
import { SHORT_QUESTION } from "@/components/course-modes";
import { WeightChip } from "@/components/weight-chip";
import { cn } from "@/lib/utils";

/**
 * The class page's centre when the server sends the lectures-first view (lectures first, 2026-12-11; owner: "when I look
 * back I see what lectures I have covered and what topics I covered in those lectures"; core/lecture-progress.ts):
 *
 *   FocusBlock     the top of the Next up card: the mode line ("Following the lectures" / "Midterm in 9 days: heaviest
 *                  gaps first") and the page's ONE primary action, Continue.
 *   HeaviestGaps   the five examined topics that matter most and are not "got", each with Learn / Practice. Without exam
 *                  weights it says so once ("Exam weights appear after Read exams") with the Read exams action.
 *   LectureTimeline the main list: a row per lecture (label, title, date, got/total topics, weight tier, where the class
 *                  is), opening to its topics (status, weight, depth needed vs shown, Learn / Practice that file the
 *                  session under the lecture), Study this lecture (a walk through every not-got topic), Practice this
 *                  lecture, and the sessions had on it. "Other topics" and "Other sessions" close the list.
 *   RecentStrip    the last three sessions, so a walk in progress is one click from the top.
 *
 * Every field it reads is optional on the course view: with `lecturesProgress` and `studyFocus` absent the page keeps its
 * earlier layout (course-page.tsx decides). Pure helpers are exported for tests. Desktop first; phones only must not break.
 */

const SMALL = buttonVariants({ variant: "secondary", size: "sm" });
const HERO_BTN = buttonVariants({ className: "lh-touch" });
const HERO_TITLE = "text-lg leading-[22px] font-semibold";

// ─── pure helpers ───────────────────────────────────────────────────────────

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What the learner starts from this page: a topic (`skillId`), a set (`skillIds`), or the whole
 *  lecture as a walk (`lectureWalk`), filed under `lectureId` (request body fields of POST /api/courses/:id/sessions). */
export interface StartOptions {
	skillId?: string;
	skillIds?: string[];
	lectureId?: string;
	lectureWalk?: boolean;
	/** Where the start was asked for (Astra review, finding 10): its failure shows there. Not sent to the server. */
	from?: StartOrigin;
}

/** The page sections a lecture-first start can come from; each shows its own start error. */
export type StartOrigin = "focus" | "gaps" | "timeline";

/** The lecture each topic is mapped to: the earliest lecture that teaches it (Astra review, finding 2: a topic's start
 *  from ANY row of the page is filed there). Pure. */
export function topicLectures(view: Pick<LecturesProgressView, "lectures"> | undefined): Map<string, string> {
	const out = new Map<string, string>();
	for (const l of view?.lectures ?? []) for (const t of l.topics) if (!out.has(t.skillId)) out.set(t.skillId, l.lectureId);
	return out;
}

/** The section's own start error (Astra review, finding 10): `startError` names the section it came from (a bare
 *  string: the timeline). A page without the timeline (no lectures) shows a timeline-origin error at the gaps. Pure. */
export function startErrorFor(startError: string | { from?: StartOrigin; message: string } | null | undefined, section: StartOrigin, hasTimeline = true): string | null {
	if (startError == null) return null;
	const from = typeof startError === "string" ? "timeline" : (startError.from ?? "timeline");
	const message = typeof startError === "string" ? startError : startError.message;
	if (from === section) return message;
	if (section === "gaps" && from === "timeline" && !hasTimeline) return message;
	return null;
}

/** Answers that race (Astra review, finding 11): `begin()` takes a ticket, `isLatest(ticket)` says whether no later
 *  request has begun since, so an older, slower answer is dropped. */
export function latestOnly(): { begin: () => number; isLatest: (ticket: number) => boolean } {
	let last = 0;
	return { begin: () => ++last, isLatest: (ticket) => ticket === last };
}

/** The POST /api/courses/:id/sessions body for a start from a lecture: `lectureId` and `lectureWalk` are the contract's
 *  request fields (S1 validates them: a live lecture of the class; a walk is Learn only). Pure. */
export function lectureSessionBody(mode: CourseMode, opts: StartOptions, pace?: Pace): Record<string, unknown> {
	return {
		mode,
		...(opts.skillId ? { skillId: opts.skillId } : {}),
		...(opts.skillIds && opts.skillIds.length > 0 ? { skillIds: opts.skillIds } : {}),
		...(opts.lectureId ? { lectureId: opts.lectureId } : {}),
		...(opts.lectureWalk ? { lectureWalk: true } : {}),
		...(pace ? { pace } : {}),
	};
}

/** The figure of a lecture row, in its unit of meaning (Astra review, product): "0/2 got · 1 shaky" (shaky only when
 *  there is one); a lecture with no placed topics says so. Pure. */
export function countsLabel(counts: LectureProgress["counts"]): string {
	if (counts.total === 0) return "No topics yet";
	return `${counts.got}/${counts.total} got${counts.shaky > 0 ? ` · ${counts.shaky} shaky` : ""}`;
}

/** The breakdown behind it, for the opened lecture and the figure's tooltip: "3 got · 1 shaky · 1 not yet". Pure. */
export function countsBreakdown(counts: LectureProgress["counts"]): string {
	return [`${counts.got} got`, counts.shaky > 0 ? `${counts.shaky} shaky` : "", counts.notYet > 0 ? `${counts.notYet} not yet` : ""].filter(Boolean).join(" · ");
}

/** A lecture's name for rows and buttons: "Lecture 5: Diagonalization". The stored title often already starts with the
 *  label ("Lecture 5: …"); it is then not repeated. Pure. */
export const lectureName = lectureDisplayName;

export const STATUS_LABELS: Record<TopicStatus, string> = { got: "Got it", shaky: "Shaky", not_yet: "Not yet" };

/** A topic's depth line: "needs Derive · shown Apply", or whichever half is known; null when neither. Pure. */
export function depthLine(t: Pick<TopicProgress, "depthNeeded" | "depthShown">): string | null {
	const parts = [t.depthNeeded ? `needs ${DEPTH_LABELS[t.depthNeeded]}` : "", t.depthShown ? `shown ${DEPTH_LABELS[t.depthShown]}` : ""].filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : null;
}

/** Can the lecture be walked ("Study this lecture"), and if not, why. A topic the learner skipped is left out. Pure. */
export function walkState(l: LectureProgress, skipped: ReadonlySet<string> = new Set()): { enabled: boolean; reason?: string } {
	const topics = l.topics.filter((t) => !skipped.has(t.skillId));
	if (topics.length === 0) return { enabled: false, reason: "No topics are placed in this lecture yet." };
	if (topics.every((t) => t.status === "got")) return { enabled: false, reason: `Everything in ${l.label} is done: practice or review it instead.` };
	return { enabled: true };
}

/** Practice this lecture: the topics learned (got or shaky). Disabled with a reason when none is. Pure. */
export function practiceState(l: LectureProgress, skipped: ReadonlySet<string> = new Set()): { enabled: boolean; skillIds: string[]; reason?: string } {
	const skillIds = l.topics.filter((t) => t.status !== "not_yet" && !skipped.has(t.skillId)).map((t) => t.skillId);
	return skillIds.length > 0 ? { enabled: true, skillIds } : { enabled: false, skillIds, reason: "Learn something in this lecture first." };
}

/** The walk the learner can pick up again: the newest one on this lecture that is not finished. Pure. */
export function resumableWalk(sessions: readonly LectureSessionRef[] | undefined): LectureSessionRef | undefined {
	return resumableWalkOf(sessions);
}

/** A course view session row as a lecture's session reference. Pure. */
export function sessionRef(s: CourseView["sessions"][number]): LectureSessionRef {
	return { id: s.id, title: s.title, mode: s.mode, updatedAt: s.updatedAt, ...(s.finished !== undefined ? { finished: s.finished } : {}), ...(s.lectureWalk ? { walk: true } : {}), skillIds: s.skillIds ?? [] };
}

/** The sessions of a lecture (or of "Other") from the payload: its own rows, else its ids resolved against the course
 *  view's flat `sessions` (Astra review, finding 12). Pure. */
export function groupSessions(group: { sessions?: readonly LectureSessionRef[]; sessionIds?: readonly string[] }, rows: ReadonlyMap<string, CourseView["sessions"][number]>): LectureSessionRef[] {
	return sessionsOfGroup(group, rows, sessionRef);
}

function daysPhrase(days: number): string {
	return days > 1 ? `in ${days} days` : days === 1 ? "tomorrow" : "today";
}

/** The page's small mode line (Astra review, finding 9: "heaviest" only with exam weights; an imminent test whose scope
 *  is not mapped is named beside the lecture order, with why). Pure. */
export function modeLine(focus: Pick<StudyFocusView, "mode" | "assessmentTitle" | "daysLeft" | "weighed" | "unmappedTest">): string {
	if (focus.mode === "exam" && focus.assessmentTitle && focus.daysLeft !== undefined) return `${focus.assessmentTitle} ${daysPhrase(focus.daysLeft)}: ${focus.weighed ? "heaviest gaps first" : "topics on it first"}`;
	const u = focus.unmappedTest;
	if (u) return `Following the lectures · ${u.title} ${daysPhrase(u.daysLeft)}, but what it covers is not mapped yet`;
	return "Following the lectures";
}

/** The Continue action's words (the server's own, studyFocus.continue.text: "Resume Lecture 3: …", "Practice
 *  Glycolysis"), and the tier of the topic it names. null: nothing to continue. Pure. */
export function continueTitle(focus: StudyFocusView, lectures: readonly LectureProgress[] = []): { text: string; tier?: WeightTier } | null {
	const c = focus.continue;
	if (!c) return null;
	if (c.kind === "lecture") {
		if (c.text) return { text: c.text };
		const l = lectures.find((x) => x.lectureId === c.lectureId);
		return { text: continueText(c.action ?? "study", l ? lectureName(l) : c.label) };
	}
	const tier = c.tier ?? focus.heaviestGaps.find((g) => g.skillId === c.skillId)?.tier;
	return { text: c.text ?? continueText(c.action ?? "learn", c.name), ...(tier && tier !== "unweighed" ? { tier } : {}) };
}

/** The lecture row open on arrival: where the class is, else the one Continue names, else the first not finished. Pure. */
export function defaultOpenLecture(view: LecturesProgressView, focus?: StudyFocusView): string | undefined {
	const at = view.lectures.find((l) => l.classAt);
	if (at) return at.lectureId;
	const c = focus?.continue;
	const named = c?.lectureId;
	if (named && view.lectures.some((l) => l.lectureId === named)) return named;
	return (view.lectures.find((l) => l.counts.got < l.counts.total) ?? view.lectures[0])?.lectureId;
}

/** Rows the timeline shows before "Show all": a window that starts two lectures before the current one, so the recent
 *  past and what is next are in view; lectures the learner opened stay. Pure. */
export const TIMELINE_ROWS = 8;
export function timelineRows(lectures: readonly LectureProgress[], currentId: string | undefined, open: ReadonlySet<string>): { items: LectureProgress[]; preview: LectureProgress[] } {
	const at = currentId ? lectures.findIndex((l) => l.lectureId === currentId) : -1;
	const rows = lectures.map((l) => ({ ...l, id: l.lectureId }));
	const { items, preview } = shortRows(rows, undefined, Math.max(0, at - 2), TIMELINE_ROWS);
	const keep = new Set(preview.map((p) => p.id));
	return { items, preview: items.filter((l) => keep.has(l.id) || open.has(l.id)) };
}

/** How many sessions the Recent strip shows (the rest are under their lectures). */
export const RECENT_STRIP = 3;

// ─── small parts ────────────────────────────────────────────────────────────

/** ✓ got / ~ shaky / · not yet, always with its word for assistive tech. */
export function StatusMark({ status }: { status: TopicStatus }) {
	return (
		<span className="flex size-4 shrink-0 items-center justify-center" role="img" aria-label={STATUS_LABELS[status]} title={STATUS_LABELS[status]} data-status={status}>
			{status === "got" ? (
				<CheckIcon className="size-4 text-success" strokeWidth={2} aria-hidden />
			) : status === "shaky" ? (
				<span aria-hidden className="text-body font-semibold leading-none text-warning">
					~
				</span>
			) : (
				<span aria-hidden className="size-1.5 rounded-full bg-muted-foreground" />
			)}
		</span>
	);
}

/** Where the class is relative to a lecture: here (accent), had it (filled, quiet), still ahead (hollow). */
function PositionDot({ l }: { l: Pick<LectureProgress, "classAt" | "classCovered"> }) {
	const label = l.classAt ? "The class is at this lecture" : l.classCovered ? "The class has had this lecture" : "The class has not had this lecture yet";
	return (
		<span
			role="img"
			aria-label={label}
			title={label}
			data-position={l.classAt ? "here" : l.classCovered ? "covered" : "ahead"}
			className={cn("size-2 shrink-0 rounded-full", l.classAt ? "bg-[color:var(--lh-accent)] ring-4 ring-[color-mix(in_srgb,var(--lh-accent)_20%,transparent)]" : l.classCovered ? "bg-muted-foreground" : "border border-muted-foreground")}
		/>
	);
}

function SessionRow({ s }: { s: LectureSessionRef }) {
	return (
		<Link
			href={`/chat/${s.id}`}
			data-testid={`lecture-session-${s.id}`}
			className={cn(
				"flex min-h-9 items-center gap-3 rounded-sm px-2 py-1.5 text-body outline-none transition-colors duration-(--lh-duration-hover) ease-(--lh-ease) hover:bg-raised focus-visible:ring-2 focus-visible:ring-focus",
				s.finished && "text-muted-foreground",
			)}
		>
			<span className="min-w-0 flex-1 truncate">{s.title}</span>
			{s.walk && <span className="shrink-0 rounded-sm bg-secondary px-1.5 text-meta text-muted-foreground">Whole lecture</span>}
			{s.walk && !s.finished && <span className="shrink-0 text-meta font-medium text-[color:var(--lh-accent)]">In progress</span>}
			<span className="shrink-0 text-meta text-muted-foreground">{s.mode === "ask" ? SHORT_QUESTION : COURSE_MODE_LABEL[s.mode]}</span>
			<span className="w-24 shrink-0 text-right text-meta tabular-nums text-muted-foreground">{dayLabel(s.updatedAt)}</span>
			<span className="flex size-4 shrink-0 items-center justify-center">{s.finished && <CheckIcon className="size-3.5 text-muted-foreground" aria-label="Finished" />}</span>
		</Link>
	);
}

/** A short list of sessions (the newest three, the rest behind "Show all"). */
function SessionList({ sessions, storageKey, testid }: { sessions: readonly LectureSessionRef[]; storageKey: string; testid: string }) {
	const { items, preview } = shortRows(sessions.map((s) => ({ ...s, id: s.id })), undefined, 0, 3);
	return <ShortList items={items} preview={preview} keyOf={(s) => s.id} render={(s) => <SessionRow s={s} />} noun="sessions" storageKey={storageKey} unbounded testid={testid} rowsClassName="-mx-2" />;
}

// ─── the topic row ──────────────────────────────────────────────────────────

function TopicRow({ t, lectureId, skipped, actions }: { t: TopicProgress; lectureId?: string; skipped: boolean; actions: TimelineActions }) {
	const depth = depthLine(t);
	return (
		<div className="flex min-h-11 items-center gap-3 py-1.5" data-testid={`topic-${lectureId ?? "other"}-${t.skillId}`} data-status={t.status}>
			<StatusMark status={t.status} />
			<span className="min-w-0 flex-1">
				<span className={cn("block truncate text-body", t.status === "got" && "text-muted-foreground")} title={t.name}>
					{t.name}
				</span>
				{(depth || skipped || t.locked) && (
					<span className="flex items-center gap-1.5 text-meta text-muted-foreground">
						{skipped && <span>Skipped</span>}
						{skipped && (depth || t.locked) && <span aria-hidden>·</span>}
						{depth && <span>{depth}</span>}
						{t.locked && (
							<span className="inline-flex items-center gap-1" title="Builds on a topic you have not learned yet. You can still start it.">
								{depth && <span aria-hidden>·</span>}
								<LockIcon className="size-3" aria-hidden />
								Builds on something not learned
							</span>
						)}
					</span>
				)}
			</span>
			<WeightChip tier={t.tier} testid={`topic-tier-${t.skillId}`} />
			{!skipped && (
				<span className="flex shrink-0 items-center gap-1.5">
					<button type="button" className={cn(SMALL, "lh-touch")} disabled={actions.busy} data-testid={`lecture-learn-${t.skillId}`} onClick={() => actions.topic("learn", t.skillId, lectureId)}>
						{t.status === "not_yet" || t.notLearned ? "Learn" : "Relearn"}
					</button>
					<button type="button" className={cn(SMALL, "lh-touch")} disabled={actions.busy} data-testid={`lecture-practice-${t.skillId}`} onClick={() => actions.topic("practice", t.skillId, lectureId)}>
						Practice
					</button>
				</span>
			)}
		</div>
	);
}

/** A lecture's topics: whole rows, six before "Show all". */
function TopicList({ topics, lectureId, skipped, actions, storageKey }: { topics: readonly TopicProgress[]; lectureId?: string; skipped: ReadonlySet<string>; actions: TimelineActions; storageKey: string }) {
	const { items, preview } = shortRows(topics.map((t) => ({ ...t, id: t.skillId })), undefined, 0, 6);
	return (
		<ShortList
			items={items}
			preview={preview}
			keyOf={(t) => t.skillId}
			render={(t) => <TopicRow t={t} lectureId={lectureId} skipped={skipped.has(t.skillId)} actions={actions} />}
			text={(t) => t.name}
			noun="topics"
			storageKey={storageKey}
			unbounded
			testid={`topics-${lectureId ?? "other"}`}
			rowsClassName="divide-y divide-border"
		/>
	);
}

// ─── the lecture row ────────────────────────────────────────────────────────

export interface TimelineActions {
	busy: boolean;
	/** One topic's Learn or Practice, filed under the lecture it was started from. */
	topic: (mode: "learn" | "practice", skillId: string, lectureId?: string) => void;
	/** Study this lecture: a Learn session that walks every not-got topic in lecture order. */
	studyLecture: (lectureId: string) => void;
	/** Practice this lecture: one practice session on its learned topics (the server picks and weights them from the
	 *  lecture: only `lectureId` is sent). */
	practiceLecture: (lectureId: string) => void;
}

/** The timeline's and the Continue action's starts, as the request options the page posts (lectureSessionBody): ONE
 *  place that maps each button to the server's fields. `continue` takes studyFocus.continue and does what its words say:
 *  "Resume …" opens the walk's own chat (`openChat`; never a second walk), "Study …" starts the walk, "Practice X"
 *  practises the topic, "Learn / Relearn X" learns it. `from`: the section the buttons sit in (its errors show there).
 *  Pure. */
export function lectureStarts(
	start: (mode: CourseMode, opts: StartOptions) => void,
	busy: boolean,
	opts: { from?: StartOrigin; openChat?: (chatId: string) => void } = {},
): TimelineActions & { continue: (c: StudyFocusView["continue"]) => void } {
	const from = opts.from ? { from: opts.from } : {};
	return {
		busy,
		topic: (mode, skillId, lectureId) => start(mode, { skillId, ...(lectureId ? { lectureId } : {}), ...from }),
		studyLecture: (lectureId) => start("learn", { lectureId, lectureWalk: true, ...from }),
		practiceLecture: (lectureId) => start("practice", { lectureId, ...from }),
		continue: (c) => {
			if (!c) return;
			if (c.kind === "lecture") {
				if (c.action === "resume" && c.chatId && opts.openChat) opts.openChat(c.chatId);
				else start("learn", { lectureId: c.lectureId, lectureWalk: true, ...from });
				return;
			}
			start(c.action === "practice" ? "practice" : "learn", { skillId: c.skillId, ...(c.lectureId ? { lectureId: c.lectureId } : {}), ...from });
		},
	};
}

const SUB_HEAD = "pb-1 pt-3 text-meta font-medium text-muted-foreground";

function LectureBody({ l, sessions, courseId, skipped, actions }: { l: LectureProgress; sessions: readonly LectureSessionRef[]; courseId: string; skipped: ReadonlySet<string>; actions: TimelineActions }) {
	const walk = walkState(l, skipped);
	const practice = practiceState(l, skipped);
	// one walk action (manager note 1, Astra finding 1): an unfinished walk is resumed in its own chat; Study is not offered
	const resume = resumableWalk(sessions);
	// the reason a button is disabled is visible text, not a tooltip (SPEC §9); a lecture without topics needs one sentence
	const reason = l.topics.length === 0 ? walk.reason : [!walk.enabled && !resume ? walk.reason : "", !practice.enabled ? practice.reason : ""].filter(Boolean).join(" ");
	return (
		<div id={`lecture-body-${l.lectureId}`} className="space-y-1 border-t border-border px-3 pb-3 pt-3" data-testid={`lecture-body-${l.lectureId}`}>
			<div className="flex flex-wrap items-center gap-2">
				{resume ? (
					<Link href={`/chat/${resume.id}`} className={cn(SMALL, "lh-touch")} data-testid={`lecture-resume-${l.lectureId}`}>
						Resume the walk
					</Link>
				) : (
					<button type="button" className={cn(SMALL, "lh-touch")} disabled={actions.busy || !walk.enabled} data-testid={`lecture-study-${l.lectureId}`} onClick={() => actions.studyLecture(l.lectureId)}>
						Study this lecture
					</button>
				)}
				<button type="button" className={cn(SMALL, "lh-touch")} disabled={actions.busy || !practice.enabled} data-testid={`lecture-practice-all-${l.lectureId}`} onClick={() => actions.practiceLecture(l.lectureId)}>
					Practice this lecture
				</button>
				{l.counts.total > 0 && <span className="ml-auto text-meta text-muted-foreground">{countsBreakdown(l.counts)}</span>}
			</div>
			{reason && (
				<p className="text-meta text-muted-foreground" data-testid={`lecture-reason-${l.lectureId}`}>
					{reason}
				</p>
			)}
			{l.topics.length > 0 ? (
				<>
					<div className={SUB_HEAD}>Topics</div>
					<TopicList topics={l.topics} lectureId={l.lectureId} skipped={skipped} actions={actions} storageKey={`${courseId}:topics:${l.lectureId}`} />
				</>
			) : (
				<p className="pt-2 text-meta text-muted-foreground" data-testid={`lecture-no-topics-${l.lectureId}`}>
					{l.topicsText ? `${l.topicsText}. ` : ""}No skills are placed in this lecture yet.
				</p>
			)}
			{sessions.length > 0 && (
				<>
					<div className={SUB_HEAD}>Sessions</div>
					<SessionList sessions={sessions} storageKey={`${courseId}:sessions:${l.lectureId}`} testid={`lecture-sessions-${l.lectureId}`} />
				</>
			)}
		</div>
	);
}

/** One row of the timeline: a button that opens it (no button inside it). */
function RowHead({ open, onToggle, controls, testid, children }: { open: boolean; onToggle: () => void; controls: string; testid: string; children: React.ReactNode }) {
	return (
		<button
			type="button"
			aria-expanded={open}
			aria-controls={controls}
			onClick={onToggle}
			data-testid={testid}
			className="lh-touch flex min-h-11 w-full items-center gap-3 px-3 text-left outline-none transition-colors duration-(--lh-duration-hover) ease-(--lh-ease) hover:bg-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
		>
			<ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-(--lh-duration-hover) ease-(--lh-ease)", open && "rotate-90")} strokeWidth={1.75} />
			{children}
		</button>
	);
}

function LectureRow({ l, sessions, open, onToggle, courseId, skipped, actions }: { l: LectureProgress; sessions: readonly LectureSessionRef[]; open: boolean; onToggle: () => void; courseId: string; skipped: ReadonlySet<string>; actions: TimelineActions }) {
	const done = l.counts.total > 0 && l.counts.got === l.counts.total;
	return (
		<div data-testid={`lecture-${l.lectureId}`} data-open={open ? "true" : "false"} data-here={l.classAt ? "true" : undefined}>
			<RowHead open={open} onToggle={onToggle} controls={`lecture-body-${l.lectureId}`} testid={`lecture-toggle-${l.lectureId}`}>
				<PositionDot l={l} />
				<span className="min-w-0 flex-1 truncate text-body font-medium" title={lectureName(l)}>
					{lectureName(l)}
				</span>
				<span className="hidden w-28 shrink-0 text-right text-meta tabular-nums text-muted-foreground @2xl:block">{l.date ? dayLabel(l.date) : ""}</span>
				<span className={cn("w-32 shrink-0 text-right text-meta tabular-nums", done ? "text-foreground" : "text-muted-foreground")} title={countsBreakdown(l.counts)} data-testid={`lecture-counts-${l.lectureId}`}>
					{countsLabel(l.counts)}
				</span>
				<span className="flex w-28 shrink-0 justify-end">
					<WeightChip tier={l.tier} testid={`lecture-tier-${l.lectureId}`} />
				</span>
			</RowHead>
			{open && <LectureBody l={l} sessions={sessions} courseId={courseId} skipped={skipped} actions={actions} />}
		</div>
	);
}

/** "Other topics" / "Other sessions": what no lecture holds, as one quiet row each. */
function OtherRow({ id, title, count, open, onToggle, children }: { id: string; title: string; count: number; open: boolean; onToggle: () => void; children: React.ReactNode }) {
	return (
		<div data-testid={`lecture-other-${id}`} data-open={open ? "true" : "false"}>
			<RowHead open={open} onToggle={onToggle} controls={`lecture-other-body-${id}`} testid={`lecture-other-toggle-${id}`}>
				<span aria-hidden className="size-2 shrink-0" />
				<span className="min-w-0 flex-1 truncate text-body font-medium">{title}</span>
				<span className="shrink-0 text-meta tabular-nums text-muted-foreground">{count}</span>
			</RowHead>
			{open && (
				<div id={`lecture-other-body-${id}`} className="border-t border-border px-3 pb-3 pt-1">
					{children}
				</div>
			)}
		</div>
	);
}

/**
 * The Lectures timeline, the class page's main list. `skipped`: skills the learner left out of the class (they stay listed,
 * marked, with no Learn or Practice).
 */
export function LectureTimeline({
	courseId,
	view,
	focus,
	skipped,
	actions,
	error,
	sessions = [],
}: {
	courseId: string;
	view: LecturesProgressView;
	focus?: StudyFocusView;
	skipped: ReadonlySet<string>;
	actions: TimelineActions;
	error?: string | null;
	/** The course view's flat session rows: what each lecture's `sessionIds` name (Astra review, finding 12). */
	sessions?: CourseView["sessions"];
}) {
	const rows = new Map(sessions.map((r) => [r.id, r]));
	const current = defaultOpenLecture(view, focus);
	const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(current ? [current] : []));
	const toggle = (id: string) =>
		setOpen((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	const { items, preview } = timelineRows(view.lectures, view.lectures.find((l) => l.classAt)?.lectureId ?? current, open);
	const other = view.other;
	const otherSessions = groupSessions(other, rows);
	return (
		<section data-testid="course-lectures" className="min-w-0">
			<h2 className={cn(PAGE_HEAD, "pb-0")}>
				Lectures<span className={HEAD_COUNT}>{view.lectures.length}</span>
			</h2>
			<p className="pb-2 text-meta text-muted-foreground">What each lecture covered and where you stand on it. Open one to study it.</p>
			{error && <ErrorNotice error={error} what="Couldn't start the session." testid="course-lectures-error" />}
			<div className="@container overflow-hidden rounded-lg border border-border bg-card">
				<ShortList
					items={items}
					preview={preview}
					keyOf={(l) => l.lectureId}
					render={(l) => <LectureRow l={l} sessions={groupSessions(l, rows)} open={open.has(l.lectureId)} onToggle={() => toggle(l.lectureId)} courseId={courseId} skipped={skipped} actions={actions} />}
					text={(l) => `${l.title} ${l.label}`}
					noun="lectures"
					storageKey={`${courseId}:lecture-timeline`}
					unbounded
					testid="lecture-timeline"
					className="[&>button]:mx-0 [&>button]:mb-0 [&>button]:mt-0 [&>button]:w-full [&>button]:rounded-none [&>button]:border-t [&>button]:border-border [&>button]:px-4"
					rowsClassName="divide-y divide-border"
				/>
				{other.topics.length > 0 && (
					<div className="border-t border-border">
						<OtherRow id="topics" title="Other topics" count={other.topics.length} open={open.has("other-topics")} onToggle={() => toggle("other-topics")}>
							<TopicList topics={other.topics} skipped={skipped} actions={actions} storageKey={`${courseId}:topics:other`} />
						</OtherRow>
					</div>
				)}
				{otherSessions.length > 0 && (
					<div className="border-t border-border">
						<OtherRow id="sessions" title="Other sessions" count={otherSessions.length} open={open.has("other-sessions")} onToggle={() => toggle("other-sessions")}>
							<SessionList sessions={otherSessions} storageKey={`${courseId}:sessions:other`} testid="lecture-sessions-other" />
						</OtherRow>
					</div>
				)}
			</div>
		</section>
	);
}

// ─── Heaviest gaps ──────────────────────────────────────────────────────────

/** A gap row's second line: the lecture it is taught in, and the test it is on. Pure. */
export function gapMeta(g: Pick<HeavyGap, "lectureLabel" | "onNextTest">, focus: Pick<StudyFocusView, "assessmentTitle">): string {
	return [g.lectureLabel ?? "", g.onNextTest && focus.assessmentTitle ? `on ${focus.assessmentTitle}` : ""].filter(Boolean).join(" · ");
}

/** How many gap rows show before "Show all" (manager note 2: the timeline in the first desktop viewport). */
export const GAP_ROWS = 3;

export function HeaviestGaps({
	focus,
	actions,
	skipped,
	weigh,
	error,
	storageKey = "heaviest-gaps",
}: {
	focus: StudyFocusView;
	actions: TimelineActions;
	skipped: ReadonlySet<string>;
	/** Read exams, for a class without weights: where it stands and how to run it. */
	weigh?: { canWeigh: boolean; running: boolean; error: string | null; onWeigh: () => void };
	/** A start from a gap row failed: shown here, where it was asked for (Astra review, finding 10). */
	error?: string | null;
	storageKey?: string;
}) {
	const gaps = focus.heaviestGaps.filter((g) => !skipped.has(g.skillId));
	const { items, preview } = shortRows(gaps.map((g) => ({ ...g, id: g.skillId })), undefined, 0, GAP_ROWS);
	const gapRow = (g: HeavyGap) => {
		const meta = gapMeta(g, focus);
		return (
			<div className="flex min-h-11 items-center gap-3 py-1" data-testid={`gap-${g.skillId}`} data-status={g.status}>
				<StatusMark status={g.status} />
				<span className="min-w-0 flex-1">
					<span className="block truncate text-body font-medium" title={g.name}>
						{g.name}
					</span>
					{meta && <span className="block truncate text-meta text-muted-foreground">{meta}</span>}
				</span>
				<WeightChip tier={g.tier} testid={`gap-tier-${g.skillId}`} />
				<span className="flex shrink-0 items-center gap-1.5">
					<button type="button" className={cn(SMALL, "lh-touch")} disabled={actions.busy} data-testid={`gap-learn-${g.skillId}`} onClick={() => actions.topic("learn", g.skillId, g.lectureId)}>
						{g.status === "not_yet" || g.notLearned ? "Learn" : "Relearn"}
					</button>
					<button type="button" className={cn(SMALL, "lh-touch")} disabled={actions.busy} data-testid={`gap-practice-${g.skillId}`} onClick={() => actions.topic("practice", g.skillId, g.lectureId)}>
						Practice
					</button>
				</span>
			</div>
		);
	};
	return (
		<section data-testid="heaviest-gaps" className="min-w-0">
			<h2 className={cn(PAGE_HEAD, "pb-0")}>
				Heaviest gaps{focus.weighed && gaps.length > 0 && <span className={HEAD_COUNT}>{gaps.length}</span>}
			</h2>
			{error && <ErrorNotice error={error} what="Couldn't start the session." testid="heaviest-gaps-error" className="mb-2" />}
			{!focus.weighed ? (
				// one quiet hint, never a row of "light" labels: without weights nothing is heavier than anything else
				<div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-1" data-testid="heaviest-gaps-unweighed">
					<p className="text-body text-muted-foreground">Exam weights appear after Read exams.</p>
					{weigh && (
						<button type="button" className={SMALL} disabled={!weigh.canWeigh || weigh.running || actions.busy} aria-busy={weigh.running} data-testid="heaviest-gaps-weigh" onClick={weigh.onWeigh}>
							{weigh.running && <Loader2Icon className="animate-spin" aria-hidden />}
							{weigh.running ? "Reading the exams…" : "Read exams"}
						</button>
					)}
					{weigh?.error && <ErrorNotice error={weigh.error} testid="heaviest-gaps-weigh-error" />}
				</div>
			) : gaps.length === 0 ? (
				<p className="pt-1 text-body text-muted-foreground" data-testid="heaviest-gaps-empty">
					No gaps left in the topics the exams ask about.
				</p>
			) : (
				<>
					<p className="pb-1 text-meta text-muted-foreground">{focus.mode === "exam" ? "The topics on the next test first, heaviest first." : "The examined topics you do not have yet, heaviest first."}</p>
					<ShortList
						items={items}
						preview={preview}
						keyOf={(g) => g.skillId}
						render={(g) => gapRow(g)}
						text={(g) => g.name}
						noun="gaps"
						storageKey={storageKey}
						unbounded
						testid="heaviest-gaps-list"
						className="border-y border-border"
						rowsClassName="divide-y divide-border"
					/>
				</>
			)}
		</section>
	);
}

// ─── Continue ───────────────────────────────────────────────────────────────

/**
 * The top of the Next up card: the mode line and the page's one primary action. Continue starts what the focus names:
 * the earliest unfinished lecture as a walk, or (exam mode) the heaviest gap's topic, each filed under its lecture.
 */
export function FocusBlock({
	focus,
	lectures,
	busy,
	onContinue,
	error,
}: {
	focus: StudyFocusView;
	lectures: readonly LectureProgress[];
	busy: boolean;
	onContinue: () => void;
	/** Continue's start failed (e.g. a stale page's 409): shown under it, where it was asked for (Astra review, finding 10). */
	error?: string | null;
}) {
	const title = continueTitle(focus, lectures);
	return (
		<div className="pb-3" data-testid="study-focus" data-mode={focus.mode}>
			<p className="text-meta font-medium text-muted-foreground" data-testid="study-focus-mode" data-unmapped={focus.mode === "lectures" && focus.unmappedTest ? "true" : undefined}>
				{modeLine(focus)}
			</p>
			{title ? (
				<div className="mt-1 flex items-center justify-between gap-4">
					<span className={cn(HERO_TITLE, "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1")} data-testid="study-focus-title">
						<span className="line-clamp-2 break-words">{title.text}</span>
						{title.tier && <WeightChip tier={title.tier} testid="study-focus-tier" />}
					</span>
					<button type="button" className={HERO_BTN} disabled={busy} aria-label={title.text} data-testid="study-focus-continue" data-action={focus.continue?.action} onClick={onContinue}>
						{focus.continue?.kind === "lecture" && focus.continue.action === "resume" ? "Resume" : "Continue"}
					</button>
				</div>
			) : (
				<p className="mt-1 text-body text-muted-foreground" data-testid="study-focus-done">
					Nothing is left to learn here. Practice the heaviest topics, or review.
				</p>
			)}
			{error && <ErrorNotice error={error} what="Couldn't start the session." testid="study-focus-error" className="mt-2" />}
		</div>
	);
}

// ─── Recent strip ───────────────────────────────────────────────────────────

/** The class's last few sessions in one compact strip: a walk still in progress is one click from the top. Pure. */
export function recentStrip(sessions: CourseView["sessions"], n = RECENT_STRIP): CourseView["sessions"] {
	return sessions.slice(0, n);
}

export function RecentStrip({ sessions }: { sessions: CourseView["sessions"] }) {
	const rows = recentStrip(sessions);
	if (rows.length === 0) return null;
	return (
		<section data-testid="course-sessions" className="min-w-0">
			<h2 className={cn(PAGE_HEAD, "pb-1")}>Recent</h2>
			<ul className="-mx-2" data-testid="course-sessions-list">
				{rows.map((s) => (
					<li key={s.id}>
						<SessionRow s={{ id: s.id, title: s.title, mode: s.mode, updatedAt: s.updatedAt, ...(s.finished !== undefined ? { finished: s.finished } : {}), ...(s.lectureWalk ? { walk: true } : {}), skillIds: s.skillIds ?? [] }} />
					</li>
				))}
			</ul>
		</section>
	);
}
