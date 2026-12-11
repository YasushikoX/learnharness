/**
 * Lectures first (owner, 2026-12-11): the class page's spine is the lecture timeline. Each lecture lists its topics (the
 * skills linked to it, core/lectures.ts) with where the learner stands on each, its exam weight, and the sessions that
 * were about it. A study session can be filed under a lecture (ChatCourseLink.lectureId): "Study this lecture" walks
 * every topic of the lecture in order; a topic's own Learn / Practice from the lecture row is filed there too.
 *
 * Exam weight steers what comes next (owner, 2026-12-11): the class normally follows the lectures; within
 * EXAM_MODE_DAYS of the next dated quiz or exam it switches to "heaviest gaps first" for what that test covers. A
 * "Heaviest gaps" list is always shown. Heavier topics get more reps inside a session (more exam-style problems, a later
 * re-check); lighter topics are still fully taught (over-teach rule: nothing is skipped or taught shallower for weight).
 *
 * This file is the CONTRACT shared by the streams of this package (types, constants, the tier helper). The builders
 * (lectureProgress, studyFocus) live here too and are filled in by stream S1.
 */

import type { Assessment, SelfReportStance } from "./assessments.ts";
import { assessmentScope } from "./assessments.ts";
import type { CourseMode } from "./contracts/course.ts";
import { certifies, type Depth } from "./depth.ts";
import { DEFAULT_WEIGHT, type SkillWeightValue } from "./exam-plan.ts";
import { lecturesBySkill, lectureShortLabel, startFor, type LectureView, type PositionView } from "./lectures.ts";

/** Days before the next dated assessment at which the class switches from lecture order to heaviest gaps first. */
export const EXAM_MODE_DAYS = 14;

/** How many rows the always-visible Heaviest gaps list holds. */
export const HEAVIEST_GAPS_MAX = 5;

/**
 * Where the learner stands on one topic, as the timeline shows it:
 * - got: learned and shown at (at least) the depth the class needs, and not due for review;
 * - shaky: learned (or shown once) but below the needed depth, due/fading, said "don't get", or open missed problems;
 * - not_yet: never learned in this class.
 */
export type TopicStatus = "got" | "shaky" | "not_yet";

/**
 * A weight as the learner reads it. `unweighed`: the class has no exam weights yet (Read exams has not run or found
 * nothing), so no label is shown, never "light". `not_examined`: weight 0.
 */
export type WeightTier = "heavy" | "medium" | "light" | "not_examined" | "unweighed";

export const WEIGHT_TIER_LABELS: Record<WeightTier, string> = {
	heavy: "Heavy on exam",
	medium: "Medium",
	light: "Light",
	not_examined: "Not examined",
	unweighed: "",
};

/** The tier of a weight. `weighed`: the class has a weight entry for this skill (model or learner); a skill without an
 *  entry in a class that has weights at all reads as its default (1 → light); in a class with no weights, unweighed. */
export function weightTier(w: SkillWeightValue | undefined, classHasWeights: boolean): WeightTier {
	if (w === undefined) return classHasWeights ? "light" : "unweighed";
	return w === 3 ? "heavy" : w === 2 ? "medium" : w === 1 ? "light" : "not_examined";
}

/** One topic row under a lecture. */
export interface TopicProgress {
	skillId: string;
	name: string;
	status: TopicStatus;
	/** A shaky topic that is NOT learned yet (some evidence, e.g. a probe, but no finished lesson): its action is Learn,
	 *  never Practice or Relearn (re-check finding 4). Absent: learned, or not_yet. */
	notLearned?: true;
	/** The class weight (priority-free: the skill's own weight; absent = no entry). */
	weight?: SkillWeightValue;
	tier: WeightTier;
	/** The depth the class needs (core/depth.ts) and the deepest the learner has shown, when known. */
	depthNeeded?: Depth;
	depthShown?: Depth;
	/** ISO: the last time a session worked on it (any mode), when known. */
	lastStudied?: string;
	/** It is locked (a prerequisite is not learned). Advice only: Learn/Practice still allowed (phase 1). */
	locked?: boolean;
	/** S1 addition: the learner skipped it in this class (WP11 skillFocus). Still listed (greyed), but left out of the
	 *  lecture's counts and tier, the Heaviest gaps, Continue and every walk; Learn/Practice refuse it until un-skipped. */
	skipped?: true;
}

/** A session filed under a lecture (or under "Other"). */
export interface LectureSessionRef {
	id: string;
	title: string;
	mode: CourseMode;
	updatedAt: string;
	finished?: boolean;
	/** Whole-lecture walk ("Study this lecture") vs one topic's session. */
	walk?: boolean;
	/** The topics this session worked on (its skillIds), in its order. */
	skillIds: string[];
}

/** One lecture on the timeline. */
export interface LectureProgress {
	lectureId: string;
	/** "L5", "Lecture 5", or the date: the short label rows show. */
	label: string;
	title: string;
	n?: number;
	date?: string;
	/** The class is at this lecture (core/lectures.ts classPositionOf). */
	classAt: boolean;
	/** The class has had it (on or before the position). */
	classCovered: boolean;
	/** The lecture's topics in lecture order (Lecture.skillIds order). */
	topics: TopicProgress[];
	counts: { got: number; shaky: number; notYet: number; total: number };
	/** The heaviest topic's tier: how much this lecture matters on the exam. */
	tier: WeightTier;
	/** Sessions about this lecture, newest first. The builder always fills it; the class page's payload sends
	 *  `sessionIds` instead (compactLecturesProgress: the rows are the course view's flat `sessions`, sent once). */
	sessions?: LectureSessionRef[];
	/** Astra review, finding 12: the ids of `sessions` (newest first), resolved against the course view's `sessions`. */
	sessionIds?: string[];
	/** Free-text topics from the syllabus/learner, kept for lectures that have no linked skills yet. */
	topicsText?: string;
	/** Files of the lecture (material ids). */
	materialIds: string[];
}

/** The page's Lectures timeline. */
export interface LecturesProgressView {
	/** Timeline order (by number, then date, as core/lectures.ts orders them). */
	lectures: LectureProgress[];
	/** Topics no lecture teaches yet ("Other topics") and sessions filed under no lecture ("Other sessions"). */
	other: { topics: TopicProgress[]; sessions?: LectureSessionRef[]; sessionIds?: string[] };
}

/** What Continue does (Astra review, findings 1, 2; manager notes 1, 3): a lecture is studied as a walk, or its
 *  unfinished walk resumed (that chat opened; never a second walk); a topic is learned, relearned (learned or shown but
 *  short of the depth it needs) or practised (learned, but due, fading, doubted or missed). */
export type ContinueAction = "study" | "resume" | "learn" | "relearn" | "practice";

/** One row of the Heaviest gaps list. */
export interface HeavyGap {
	skillId: string;
	name: string;
	status: Exclude<TopicStatus, "got">;
	/** As TopicProgress.notLearned: shaky but not learned yet (its button is Learn). */
	notLearned?: true;
	weight: SkillWeightValue;
	tier: WeightTier;
	/** The lecture that teaches it, when placed. */
	lectureId?: string;
	lectureLabel?: string;
	/** On the next assessment's scope. */
	onNextTest: boolean;
}

/** What to study next, and why. */
export interface StudyFocusView {
	/** lectures: follow the lecture timeline · exam: within EXAM_MODE_DAYS of `assessmentId`, heaviest gaps first. */
	mode: "lectures" | "exam";
	assessmentId?: string;
	assessmentTitle?: string;
	daysLeft?: number;
	/**
	 * The one Continue action.
	 * lectures mode: the earliest lecture (class-covered first, then upcoming) with a topic not "got": walk it
	 * (`skillId` = its first not-got topic, for the per-topic fallback).
	 * exam mode: the top heavy gap's skill (startFor: its first startable prerequisite when it cannot start), with its lecture.
	 */
	continue:
		| { kind: "lecture"; lectureId: string; label: string; skillId?: string; action?: "study" | "resume"; chatId?: string; text?: string }
		| { kind: "skill"; skillId: string; name: string; lectureId?: string; action?: "learn" | "relearn" | "practice"; tier?: WeightTier; text?: string }
		| null;
	/** Examined topics not got, heaviest first (exam mode: only the test's scope first), at most HEAVIEST_GAPS_MAX. */
	heaviestGaps: HeavyGap[];
	/** The class has any weights (else the page hides weight labels and says Read exams has not run). */
	weighed: boolean;
	/** S1 addition: the next dated test is within EXAM_MODE_DAYS but what it covers is not known (no skills listed, not
	 *  "everything", and no lecture dated up to it or covered by the class gives any: StudyFocusInput.lectureScope), so the
	 *  class stays in lectures mode; the page can say so ("map what the Midterm covers to switch
	 *  to heaviest gaps first"). Absent otherwise. */
	unmappedTest?: { assessmentId: string; title: string; daysLeft: number };
}

// ─── builders (stream S1) ───────────────────────────────────────────────────

/** What topicStatus reads about one skill (the course view's skill data). */
export interface TopicStatusInput {
	learned: boolean;
	needsReview: boolean;
	/** Learned, and its memory fades before the assessment it is timed for (core/mastery.ts partition `fading`). */
	fading?: boolean;
	depthShown?: Depth;
	/** The learner's self-report in force (WP8). */
	selfReport?: SelfReportStance;
	/** An open missed problem names it (core/missed-problems.ts openMisses). */
	openMiss?: boolean;
}

/**
 * THE TOPIC STATUS RULE. got = learned AND shown at the depth the class needs (unknown need: learned is enough) AND not
 * due for review (nor fading, nor said "unsure"/"don't get it", nor an open miss on it). shaky = learned (or shown once:
 * a depth shown without a learned state) but short of got. not_yet = neither. Pure.
 */
export function topicStatus(t: TopicStatusInput, depthNeeded?: Depth): TopicStatus {
	if (!t.learned) return t.depthShown ? "shaky" : "not_yet";
	const deepEnough = depthNeeded === undefined || (t.depthShown !== undefined && certifies(t.depthShown, depthNeeded));
	const doubts = t.needsReview || t.fading === true || t.selfReport === "dont_know" || t.selfReport === "shaky" || t.openMiss === true;
	return deepEnough && !doubts ? "got" : "shaky";
}

const TIER_RANK: Record<WeightTier, number> = { heavy: 4, medium: 3, light: 2, not_examined: 1, unweighed: 0 };

/** The heavier of two tiers. Pure. */
export const heavierTier = (a: WeightTier, b: WeightTier): WeightTier => (TIER_RANK[a] >= TIER_RANK[b] ? a : b);

/** One class skill as the builders read it. */
export interface TopicInput extends TopicStatusInput {
	id: string;
	name: string;
	/** The class's weight entry (absent: none; reads as the default). */
	weight?: SkillWeightValue;
	depthNeeded?: Depth;
	locked?: boolean;
	skipped?: boolean;
	lastStudied?: string;
}

/** One course session as the builders read it (the course view's session rows). */
export interface SessionInput {
	id: string;
	title: string;
	mode: CourseMode;
	updatedAt: string;
	finished?: boolean;
	lectureId?: string;
	lectureWalk?: boolean;
	skillIds?: readonly string[];
}

export interface LectureProgressInput {
	/** The class's lectures in timeline order (core/lectures.ts courseLectures). */
	lectures: readonly LectureView[];
	/** The class position (core/lectures.ts classPositionOf). */
	position: PositionView | null;
	/** The class's skills, in the class's (topological) order. */
	topics: readonly TopicInput[];
	/** The class has any weight entry. */
	classHasWeights: boolean;
	sessions: readonly SessionInput[];
}

/** A lecture's short label for rows: "Lecture 5" (the title's own word when it has one), else the date, else the title. */
export function lectureLabel(l: Pick<LectureView, "n" | "title" | "date">): string {
	if (l.n !== undefined) {
		const short = lectureShortLabel(l);
		return short !== l.title ? short : `Lecture ${l.n}`;
	}
	return l.date ?? l.title;
}

/** A lecture's name for rows, buttons and Continue: "Lecture 5: Diagonalization"; a title that already starts with the
 *  label ("Lecture 5: …", "L5 …", "Week 3 …") is not repeated. Pure. */
export function lectureDisplayName(l: Pick<LectureProgress, "label" | "title">): string {
	const title = l.title.trim();
	if (!title) return l.label;
	if (!l.label || title.toLowerCase().startsWith(l.label.toLowerCase()) || /^(lecture|l|week)\s*\d/i.test(title)) return title;
	return `${l.label}: ${title}`;
}

/** The walk the learner can pick up again on a lecture: its newest walk that is not finished. Pure. */
export function resumableWalkOf(sessions: readonly LectureSessionRef[] | undefined): LectureSessionRef | undefined {
	return sessions?.find((s) => s.walk && !s.finished);
}

/** What studying a topic next means (ContinueAction): not yet → learn; shaky and short of its needed depth → relearn
 *  (the row's "Relearn"); shaky otherwise (due, fading, doubted, a missed problem) → practice. Pure. */
export function topicAction(t: Pick<TopicProgress, "status" | "depthNeeded" | "depthShown" | "notLearned">): "learn" | "relearn" | "practice" {
	if (t.status === "not_yet" || t.notLearned) return "learn";
	const deepEnough = t.depthNeeded === undefined || (t.depthShown !== undefined && certifies(t.depthShown, t.depthNeeded));
	return deepEnough ? "practice" : "relearn";
}

const ACTION_VERB: Record<ContinueAction, string> = { study: "Study", resume: "Resume", learn: "Learn", relearn: "Relearn", practice: "Practice" };

/** Continue's words: "Resume Lecture 3: Glycolysis", "Study Lecture 3: …", "Practice Glycolysis", "Learn Spectral
 *  theorem". The class page, Today and Short question all say it this way. Pure. */
export function continueText(action: ContinueAction, name: string): string {
	return `${ACTION_VERB[action]} ${name}`;
}

/** The class page's payload form of the timeline (Astra review, finding 12): each lecture's sessions as ids into the
 *  course view's flat `sessions` (sent once), not a second copy of every row. Pure. */
export function compactLecturesProgress(view: LecturesProgressView): LecturesProgressView {
	const ids = (list: readonly LectureSessionRef[] | undefined, held: readonly string[] | undefined): string[] => (held ? [...held] : (list ?? []).map((s) => s.id));
	return {
		lectures: view.lectures.map(({ sessions, sessionIds, ...l }) => ({ ...l, sessionIds: ids(sessions, sessionIds) })),
		other: { topics: view.other.topics, sessionIds: ids(view.other.sessions, view.other.sessionIds) },
	};
}

/** A lecture's (or "Other"'s) sessions, newest first, from either form: its own rows, else its ids resolved against the
 *  course view's flat rows (`rows`, converted with `toRef`). Pure. */
export function sessionsOfGroup<R extends { id: string }>(group: { sessions?: readonly LectureSessionRef[]; sessionIds?: readonly string[] }, rows: ReadonlyMap<string, R>, toRef: (r: R) => LectureSessionRef): LectureSessionRef[] {
	if (group.sessions) return [...group.sessions];
	return (group.sessionIds ?? []).flatMap((id) => ((r) => (r ? [toRef(r)] : []))(rows.get(id)));
}

function topicRow(t: TopicInput, classHasWeights: boolean): TopicProgress {
	return {
		skillId: t.id,
		name: t.name,
		status: topicStatus(t, t.depthNeeded),
		...(!t.learned && t.depthShown ? { notLearned: true as const } : {}),
		...(t.weight !== undefined ? { weight: t.weight } : {}),
		tier: weightTier(t.weight, classHasWeights),
		...(t.depthNeeded ? { depthNeeded: t.depthNeeded } : {}),
		...(t.depthShown ? { depthShown: t.depthShown } : {}),
		...(t.lastStudied ? { lastStudied: t.lastStudied } : {}),
		...(t.locked ? { locked: true } : {}),
		...(t.skipped ? { skipped: true as const } : {}),
	};
}

/** Where a session is filed: its own lecture when that lecture still exists, else the earliest lecture of its first skill;
 *  a placement test or an Ask conversation (class-wide) and a session with no placed skill go under "Other". Pure. */
export function lectureOfSession(s: Pick<SessionInput, "lectureId" | "skillIds" | "mode">, lectureIds: ReadonlySet<string>, bySkill: ReadonlyMap<string, readonly string[]>): string | undefined {
	if (s.lectureId && lectureIds.has(s.lectureId)) return s.lectureId;
	if (s.mode === "placement" || s.mode === "ask") return undefined;
	const first = s.skillIds?.[0];
	return first ? bySkill.get(first)?.[0] : undefined;
}

/**
 * THE LECTURES TIMELINE. Lectures in timeline order, each with its topics in lecture order (the class's own skills only),
 * their counts (skipped topics left out), the heaviest topic's tier, and the sessions filed under it newest first
 * (lectureOfSession). Skills no lecture teaches and sessions filed under none go to `other`. Pure.
 */
export function lectureProgress(input: LectureProgressInput): LecturesProgressView {
	const topicById = new Map(input.topics.map((t) => [t.id, t]));
	const lectureIds = new Set(input.lectures.map((l) => l.id));
	const bySkill = lecturesBySkill(input.lectures);
	const posIdx = input.position?.lectureId ? input.lectures.findIndex((l) => l.id === input.position!.lectureId) : -1;
	const newestFirst = [...input.sessions].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
	const filed = new Map<string, LectureSessionRef[]>();
	const otherSessions: LectureSessionRef[] = [];
	for (const s of newestFirst) {
		const ref: LectureSessionRef = {
			id: s.id,
			title: s.title,
			mode: s.mode,
			updatedAt: s.updatedAt,
			...(s.finished ? { finished: true } : {}),
			...(s.lectureWalk ? { walk: true } : {}),
			skillIds: [...(s.skillIds ?? [])],
		};
		const at = lectureOfSession(s, lectureIds, bySkill);
		if (!at) otherSessions.push(ref);
		else {
			const list = filed.get(at);
			if (list) list.push(ref);
			else filed.set(at, [ref]);
		}
	}
	const lectures = input.lectures.map((l, i): LectureProgress => {
		const topics = [...new Set(l.skillIds)].filter((id) => topicById.has(id)).map((id) => topicRow(topicById.get(id)!, input.classHasWeights));
		const counted = topics.filter((t) => !t.skipped);
		const counts = { got: 0, shaky: 0, notYet: 0, total: counted.length };
		for (const t of counted) {
			if (t.status === "got") counts.got++;
			else if (t.status === "shaky") counts.shaky++;
			else counts.notYet++;
		}
		const tier = counted.reduce<WeightTier>((best, t) => heavierTier(best, t.tier), "unweighed");
		return {
			lectureId: l.id,
			label: lectureLabel(l),
			title: l.title,
			...(l.n !== undefined ? { n: l.n } : {}),
			...(l.date ? { date: l.date } : {}),
			classAt: posIdx === i,
			classCovered: posIdx >= 0 && i <= posIdx,
			topics,
			counts,
			tier,
			sessions: filed.get(l.id) ?? [],
			...(l.topics.trim() ? { topicsText: l.topics.trim() } : {}),
			materialIds: [...l.materialIds],
		};
	});
	const placed = new Set(input.lectures.flatMap((l) => l.skillIds));
	const otherTopics = input.topics.filter((t) => !placed.has(t.id)).map((t) => topicRow(t, input.classHasWeights));
	return { lectures, other: { topics: otherTopics, sessions: otherSessions } };
}

/** The walk's topics: a lecture's topics that are not got yet, in lecture order, skipped ones left out (locked ones kept:
 *  prerequisites are advice). Pure. */
export function walkTopics(l: Pick<LectureProgress, "topics">): string[] {
	return l.topics.filter((t) => !t.skipped && t.status !== "got").map((t) => t.skillId);
}

/** "Practice this lecture": the lecture's topics learned or shown (got or shaky), skipped ones left out. Pure. */
export function lecturePracticeTopics(l: Pick<LectureProgress, "topics">): string[] {
	return l.topics.filter((t) => !t.skipped && t.status !== "not_yet").map((t) => t.skillId);
}

export interface StudyFocusInput {
	progress: LecturesProgressView;
	/** The next dated assessment (core/assessments.ts nextAssessment, in the learner's time zone) and the days to it. */
	next?: (Pick<Assessment, "id" | "title" | "skillIds" | "allSkills"> & { date: string }) | undefined;
	daysLeft?: number;
	/** Builder call 1 as revised (Neon review of S1): what the next test covers when it lists no skills of its own: the
	 *  skills of the lectures dated up to it (else those the class has covered), core/lectures.ts assessmentReadiness with
	 *  basis "lectures". Such a test triggers exam mode on that scope; absent or empty, it stays unmapped. */
	lectureScope?: readonly string[];
	classHasWeights: boolean;
	/** For startFor: the class's skills in order with learned and prerequisites, and what can start now. */
	skills: ReadonlyArray<{ id: string; learned: boolean; requires: readonly string[] }>;
	startable: ReadonlySet<string>;
}

/** Is the class in exam mode, and on which test: the next dated test is at most EXAM_MODE_DAYS away and its scope is
 *  known: its own (its skills, or all), else the lectures up to its date (`lectureScope`; over-teach: a test known only
 *  through its lectures still gets exam prep). `unmapped` when it is near and neither gives a skill. Pure. */
export function examModeOf(next: StudyFocusInput["next"], daysLeft: number | undefined, lectureScope?: readonly string[]): { scope: "all" | Set<string> } | { unmapped: true } | null {
	if (!next || daysLeft === undefined || daysLeft < 0 || daysLeft > EXAM_MODE_DAYS) return null;
	const scope = assessmentScope(next);
	if (scope.kind === "unmapped") return lectureScope && lectureScope.length > 0 ? { scope: new Set(lectureScope) } : { unmapped: true };
	return { scope: scope.kind === "all" ? "all" : new Set(scope.skillIds) };
}

/**
 * WHAT TO STUDY NEXT (StudyFocusView). Exam mode when the next dated test is ≤ EXAM_MODE_DAYS away and its scope is known
 * (its own, else its lectures': examModeOf);
 * else lectures mode. Heaviest gaps: examined (weight > 0; no entry = the default) topics not got and not skipped, sorted
 * (exam mode: on the test first) → own weight, heaviest first → shaky before not yet → lecture order (unplaced last);
 * at most HEAVIEST_GAPS_MAX. Continue: lectures mode, the first lecture with a topic not got (walk it); exam mode, the top
 * gap on the test (started through its first startable prerequisite when it cannot start), else as in lectures mode. Pure.
 */
export function studyFocus(input: StudyFocusInput): StudyFocusView {
	const { progress } = input;
	const exam = examModeOf(input.next, input.daysLeft, input.lectureScope);
	const inScope = (id: string) => !!exam && "scope" in exam && (exam.scope === "all" || exam.scope.has(id));
	// every topic once, in lecture order (the earliest lecture that teaches it), then the unplaced ones
	const seen = new Set<string>();
	const ordered: Array<{ t: TopicProgress; lecture?: LectureProgress }> = [];
	for (const l of progress.lectures) for (const t of l.topics) if (!seen.has(t.skillId)) (seen.add(t.skillId), ordered.push({ t, lecture: l }));
	for (const t of progress.other.topics) if (!seen.has(t.skillId)) (seen.add(t.skillId), ordered.push({ t }));
	const gaps = ordered
		.map((x, i) => ({ ...x, i, w: x.t.weight ?? DEFAULT_WEIGHT }))
		.filter((x) => !x.t.skipped && x.t.status !== "got" && x.w > 0)
		.sort((a, b) => Number(inScope(b.t.skillId)) - Number(inScope(a.t.skillId)) || b.w - a.w || (a.t.status === "shaky" ? 0 : 1) - (b.t.status === "shaky" ? 0 : 1) || a.i - b.i);
	const heaviestGaps: HeavyGap[] = gaps.slice(0, HEAVIEST_GAPS_MAX).map((x) => ({
		skillId: x.t.skillId,
		name: x.t.name,
		status: x.t.status as Exclude<TopicStatus, "got">,
		...(x.t.notLearned ? { notLearned: true as const } : {}),
		weight: x.w as SkillWeightValue,
		tier: weightTier(x.t.weight, input.classHasWeights),
		...(x.lecture ? { lectureId: x.lecture.lectureId, lectureLabel: x.lecture.label } : {}),
		onNextTest: inScope(x.t.skillId),
	}));
	const lectureOf = new Map(ordered.filter((x) => x.lecture).map((x) => [x.t.skillId, x.lecture!]));
	const nameOf = new Map(ordered.map((x) => [x.t.skillId, x.t.name]));
	const topicOf = new Map(ordered.map((x) => [x.t.skillId, x.t]));
	const skillContinue = (id: string): StudyFocusView["continue"] => {
		const l = lectureOf.get(id);
		const t = topicOf.get(id);
		const action = t ? topicAction(t) : "learn";
		const name = nameOf.get(id) ?? id;
		return { kind: "skill", skillId: id, name, ...(l ? { lectureId: l.lectureId } : {}), action, ...(t && t.tier !== "unweighed" ? { tier: t.tier } : {}), text: continueText(action, name) };
	};
	const lectureContinue = (): StudyFocusView["continue"] => {
		for (const l of progress.lectures) {
			const first = walkTopics(l)[0];
			if (!first) continue;
			// one walk action (manager note 1): an unfinished walk on the lecture is resumed, never started again
			const resume = resumableWalkOf(l.sessions);
			const action = resume ? "resume" : "study";
			return { kind: "lecture", lectureId: l.lectureId, label: l.label, skillId: first, action, ...(resume ? { chatId: resume.id } : {}), text: continueText(action, lectureDisplayName(l)) };
		}
		const loose = progress.other.topics.find((t) => !t.skipped && t.status !== "got");
		return loose ? skillContinue(loose.skillId) : null;
	};
	let cont: StudyFocusView["continue"] = null;
	if (exam && "scope" in exam) {
		const top = gaps.find((x) => inScope(x.t.skillId));
		if (top) cont = skillContinue(top.t.status === "shaky" ? top.t.skillId : (startFor(top.t.skillId, input) ?? top.t.skillId));
	}
	cont ??= lectureContinue();
	const near = exam && "scope" in exam;
	return {
		mode: near ? "exam" : "lectures",
		...(near && input.next ? { assessmentId: input.next.id, assessmentTitle: input.next.title, daysLeft: input.daysLeft } : {}),
		continue: cont,
		heaviestGaps,
		weighed: input.classHasWeights,
		...(exam && "unmapped" in exam && input.next && input.daysLeft !== undefined ? { unmappedTest: { assessmentId: input.next.id, title: input.next.title, daysLeft: input.daysLeft } } : {}),
	};
}

/**
 * Practice weighting (owner, 2026-12-11): heavier topics get more reps. The set is interleaved (practice that mixes skills
 * holds better than a block) but biased: a smooth weighted round-robin over the tiers (heavy 3 : medium 2 : light 1 :
 * not examined 1), so heavy skills come first and recur most often in the order; shaky skills lead their tier. Within a
 * tier the order is shuffled by `random` (deterministic with a seeded one). An unweighed class: a plain shuffle with shaky
 * first. Every skill appears exactly once (the session decides reps; nothing is dropped). Pure given `random`.
 */
export function weightedPracticeOrder(
	ids: readonly string[],
	tierOf: (id: string) => WeightTier,
	statusOf: (id: string) => TopicStatus | undefined,
	random: () => number = Math.random,
): string[] {
	const shuffle = (list: string[]) => {
		for (let i = list.length - 1; i > 0; i--) {
			const j = Math.floor(random() * (i + 1));
			[list[i], list[j]] = [list[j]!, list[i]!];
		}
		return list;
	};
	const shakyFirst = (list: string[]) => [...shuffle(list.filter((id) => statusOf(id) === "shaky")), ...shuffle(list.filter((id) => statusOf(id) !== "shaky"))];
	const unique = [...new Set(ids)];
	const tiers: WeightTier[] = ["heavy", "medium", "light", "not_examined", "unweighed"];
	const share: Record<WeightTier, number> = { heavy: 3, medium: 2, light: 1, not_examined: 1, unweighed: 1 };
	const queues = tiers.map((tier) => ({ tier, q: shakyFirst(unique.filter((id) => tierOf(id) === tier)), credit: 0 })).filter((x) => x.q.length > 0);
	if (queues.length <= 1) return queues[0]?.q ?? [];
	const out: string[] = [];
	while (queues.some((x) => x.q.length > 0)) {
		const live = queues.filter((x) => x.q.length > 0);
		const total = live.reduce((n, x) => n + share[x.tier], 0);
		for (const x of live) x.credit += share[x.tier];
		// the largest credit wins; ties go to the heavier tier (queues are in tier order)
		const pick = live.reduce((best, x) => (x.credit > best.credit ? x : best));
		pick.credit -= total;
		out.push(pick.q.shift()!);
	}
	return out;
}
