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
	/** On a LEARNER entry only: the job's result it overrides (the exams' or an estimate), kept so "Let the exams decide"
	 *  falls back to it without a new model run. A job run refreshes it; it never decides the depth while the learner's
	 *  entry stands. */
	exams?: JobSkillDepth;
}

/** A job's depth for one skill (the exam weigher's): what a learner entry keeps under itself. */
export interface JobSkillDepth {
	depth: Depth;
	source: Exclude<DepthSource, "learner">;
	reason?: string;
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
	/** What the "other" items are on the exam, in a few words ("labeling a diagram"), when the files show it. */
	otherKinds?: string;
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
 * The depth a skill needs (lectures first, depth ruling 2026-12-11: ONE rule for what a session teaches and what a
 * topic's status measures). The class depth is the class's entry, else the default for the class's material. With an
 * assessment override (`assessment`: the nearest upcoming test that covers the skill):
 * - set by the LEARNER: it wins, even when shallower (their explicit choice; feedback changes settings);
 * - estimated or read from the exams: the DEEPER of it and the class depth (over-teach; a tie goes to the override).
 * Pure.
 */
export function resolveDepth(
	course: { skillDepths?: SkillDepths; material?: ClassMaterial },
	skillId: string,
	assessment?: { skillDepths?: SkillDepths },
): ResolvedDepth {
	const c = course.skillDepths?.[skillId];
	const cls: ResolvedDepth = c ? { depth: c.depth, source: c.source, from: "class", ...(c.reason ? { reason: c.reason } : {}) } : { depth: defaultDepth(course.material), source: "estimated", from: "default" };
	const a = assessment?.skillDepths?.[skillId];
	if (!a) return cls;
	const over: ResolvedDepth = { depth: a.depth, source: a.source, from: "assessment", ...(a.reason ? { reason: a.reason } : {}) };
	if (a.source === "learner") return over;
	return certifies(a.depth, cls.depth) ? over : cls;
}

/** The condition fields resolved one by one. */
export const CONDITION_FIELDS = ["aids", "givenFormulas", "minutes", "showWork", "format"] as const;
export type ConditionField = (typeof CONDITION_FIELDS)[number];

/** Conditions resolved per field, with where each field came from. */
export interface ResolvedConditions extends ExamConditions {
	/** The source of each field that is set. */
	fieldSources: Partial<Record<ConditionField, DepthSource>>;
}

const SOURCE_RANK: Record<DepthSource, number> = { learner: 0, exams: 1, estimated: 2 };

/**
 * The conditions a session sits under, resolved PER FIELD (CR1 review fix 7): the learner's own beats the exams', which
 * beat an estimate, whatever the level; at one source the assessment's beats the class's. So:
 * learner (assessment) > learner (class) > exams (assessment) > exams (class) > estimated (assessment) > estimated
 * (class). A class-wide learner "all our exams are free response" wins over an assessment's estimated or exam-read
 * format; a field neither level sets stays unset (the session then uses the default). Undefined when nothing is set.
 * Pure: the inputs are read already (sanitizeExamConditions).
 */
export function resolveConditions(classLevel: ExamConditions | null | undefined, assessmentLevel: ExamConditions | null | undefined): ResolvedConditions | undefined {
	const layers = [
		...(assessmentLevel ? [{ c: assessmentLevel, level: 0 }] : []),
		...(classLevel ? [{ c: classLevel, level: 1 }] : []),
	].sort((a, b) => SOURCE_RANK[a.c.source] - SOURCE_RANK[b.c.source] || a.level - b.level);
	if (layers.length === 0) return undefined;
	const out: Partial<ExamConditions> = {};
	const fieldSources: Partial<Record<ConditionField, DepthSource>> = {};
	for (const field of CONDITION_FIELDS) {
		const from = layers.find((l) => l.c[field] !== undefined);
		if (!from) continue;
		(out as Record<string, unknown>)[field] = from.c[field];
		fieldSources[field] = from.c.source;
	}
	// the strongest layer that gave anything names the whole; with no field set at all, the strongest layer
	const lead = layers.find((l) => CONDITION_FIELDS.some((f) => l.c[f] !== undefined)) ?? layers[0]!;
	const updatedAt = layers.map((l) => l.c.updatedAt).sort().at(-1)!;
	return { ...out, source: lead.c.source, ...(lead.c.reason ? { reason: lead.c.reason } : {}), updatedAt, fieldSources };
}

/** Depth of legacy evidence without a `depth` tag (SkillEvent.depth absent). */
export function legacyEventDepth(kind: "lesson" | "probe" | "recall" | "problem"): Depth {
	if (kind === "lesson") return "derive";
	if (kind === "probe") return "recognize";
	if (kind === "recall") return "recall";
	return "apply";
}
