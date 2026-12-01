/**
 * Class redesign phase 1 (2026-11-30, council/class-logic/PLAN.md): how deep a class needs each skill.
 *
 * CONTRACT FILE: the types and the resolve rule every phase-1 workstream builds on. Pure and browser-safe.
 * Depth is an overlay on a CLASS (CourseRecord.skillDepths) and, sparsely, on one assessment
 * (Assessment.skillDepths): never on the shared skill node, because a skill is shared across classes.
 *
 * Owner rule (Jake, 2026-11-30): when unsure, over-teach rather than under-teach. Every default and every tie
 * here leans to the deeper side.
 */

import type { ClassMaterial } from "./class-notes.ts";

/** Ordered shallow → deep. */
export type Depth = "recognize" | "recall" | "apply" | "derive";
export const DEPTHS: readonly Depth[] = ["recognize", "recall", "apply", "derive"];
export const DEPTH_LABELS: Record<Depth, string> = { recognize: "Recognize", recall: "Recall", apply: "Apply", derive: "Derive" };

/** Where a depth came from. A learner entry is never overwritten by a job. */
export type DepthSource = "estimated" | "exams" | "learner";

export interface SkillDepth {
	depth: Depth;
	source: DepthSource;
	/** One line of evidence ("Exam 2024 task 3 asks to derive it"), or the learner's words. */
	reason?: string;
	/** ISO; the sync merge keeps the later entry per skill id (three-way, learner beats job). */
	updatedAt: string;
}

/** skillId → depth, for one class (CourseRecord.skillDepths) or one assessment (Assessment.skillDepths). */
export type SkillDepths = Record<string, SkillDepth>;

/** The share of each question format on an assessment; the shares sum to 1. */
export interface FormatMix {
	/** Open response: free-text, worked problems, proofs, short answer. */
	open: number;
	/** Multiple choice / true-false / matching. */
	mc: number;
	/** Anything else (labeling a diagram, fill-in tables, …). */
	other?: number;
}

/** How an assessment is sat (Assessment.conditions), or the class-wide default (CourseRecord.examConditions). */
export interface ExamConditions {
	/** "formula sheet", "calculator", "one page of notes", "open book" … */
	aids?: string[];
	/** Formulas printed on the exam: never `recall` depth, the sheet marks them "given". */
	givenFormulas?: string[];
	minutes?: number;
	/** Full marks need the working shown. */
	showWork?: boolean;
	format?: FormatMix;
	source: DepthSource;
	reason?: string;
	updatedAt: string;
}

export const depthRank = (d: Depth): number => DEPTHS.indexOf(d);
export const deeper = (a: Depth, b: Depth): Depth => (depthRank(a) >= depthRank(b) ? a : b);
/** Evidence gathered at `shown` certifies `needed` only when it is at least as deep. */
export const certifies = (shown: Depth, needed: Depth): boolean => depthRank(shown) >= depthRank(needed);

/** The depth with no evidence at all: `apply` for reasoning, mixed or unknown classes; `recall` for memorization
 *  classes (their items are facts; recall is their "use it" level). Never `derive` by default, never `recognize`. */
export function defaultDepth(material: ClassMaterial | undefined): Depth {
	return material === "memorization" ? "recall" : "apply";
}

/** The format mix with no evidence: mostly open response (owner: profs' exams are mostly free response; a few
 *  multiple-choice warm-ups are fine). */
export const DEFAULT_FORMAT: FormatMix = { open: 0.85, mc: 0.15 };

export interface ResolvedDepth {
	depth: Depth;
	source: DepthSource;
	/** Which layer decided it. */
	from: "assessment" | "class" | "default";
	reason?: string;
}

/**
 * The depth a skill needs: the assessment's override → the class depth → the default for the class's material.
 * Pure. `assessment` is the target assessment when the session is for one.
 */
export function resolveDepth(
	course: { skillDepths?: SkillDepths; material?: ClassMaterial },
	skillId: string,
	assessment?: { skillDepths?: SkillDepths },
): ResolvedDepth {
	const a = assessment?.skillDepths?.[skillId];
	if (a) return { depth: a.depth, source: a.source, from: "assessment", ...(a.reason ? { reason: a.reason } : {}) };
	const c = course.skillDepths?.[skillId];
	if (c) return { depth: c.depth, source: c.source, from: "class", ...(c.reason ? { reason: c.reason } : {}) };
	return { depth: defaultDepth(course.material), source: "estimated", from: "default" };
}

/** Depth of legacy evidence without a `depth` tag (SkillEvent.depth absent). */
export function legacyEventDepth(kind: "lesson" | "probe" | "recall" | "problem"): Depth {
	if (kind === "lesson") return "derive";
	if (kind === "probe") return "recognize";
	if (kind === "recall") return "recall";
	return "apply";
}
