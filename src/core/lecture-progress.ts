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

import type { CourseMode } from "./contracts/course.ts";
import type { Depth } from "./depth.ts";
import type { SkillWeightValue } from "./exam-plan.ts";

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
	/** Sessions about this lecture, newest first. */
	sessions: LectureSessionRef[];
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
	other: { topics: TopicProgress[]; sessions: LectureSessionRef[] };
}

/** One row of the Heaviest gaps list. */
export interface HeavyGap {
	skillId: string;
	name: string;
	status: Exclude<TopicStatus, "got">;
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
	continue: { kind: "lecture"; lectureId: string; label: string; skillId?: string } | { kind: "skill"; skillId: string; name: string; lectureId?: string } | null;
	/** Examined topics not got, heaviest first (exam mode: only the test's scope first), at most HEAVIEST_GAPS_MAX. */
	heaviestGaps: HeavyGap[];
	/** The class has any weights (else the page hides weight labels and says Read exams has not run). */
	weighed: boolean;
}
