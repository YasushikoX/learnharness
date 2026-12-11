/**
 * The lesson finish grading seam (owner, 2026-11-13 — core/final-problem.ts):
 * the teacher's `afterToolCall` hook in a course Learn session. When a
 * `finish_lesson` call succeeds, the installed practice grader (with its
 * fallback to the session's model) rates the final problem for the lesson's
 * skill, and the grade rides the finish result's details, where the fold
 * (core/mastery.ts) reads the skill's first rating.
 *
 * `again` turns the finish back: the result becomes an error telling the
 * teacher to repair the gap and pose a new final problem, so the transcript
 * holds no clean finish and the skill stays not learned. A grading that fails
 * altogether lets the finish stand with no grade (the fold counts it as hard)
 * and records the reason, like a concluded problem's. Nothing installed (unit
 * tests) leaves the result untouched.
 */

import type { AfterToolCallContext, AfterToolCallResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { FINISH_LESSON_TOOL, sinceLastLessonFinish } from "../core/course-session.ts";
import { FINISH_NOT_PASSED_TEXT, finalProblemDepthOf, finalProblemSpanOf, lessonHintsBlock, recallOpenersOf, renderFinalProblemSpan } from "../core/final-problem.ts";
import { gradeFailureReason } from "../core/grade-failure.ts";
import type { Grade } from "../core/mastery.ts";
import type { LhMessage } from "../core/native-messages.ts";
import type { ResolvedModelSpec } from "./models.ts";
import { installedPracticeGrader } from "./practice-grade.ts";

export interface LessonGradeContext {
	/** The lesson's one skill. */
	skill: { id: string; name: string };
	/** The session's own model, the grader's fallback. */
	sessionModel?: ResolvedModelSpec;
	/** The learned prerequisites a recall opener may test (names for the grader's prompt). */
	openerSkills?: ReadonlyArray<{ id: string; name: string }>;
	/** Lectures first (2026-12-11): a lecture walk's topics. A finish naming one of them (its `skillId`) is graded for
	 *  THAT topic; `skill` is the fallback (the walk's current topic). */
	walkSkills?: ReadonlyArray<{ id: string; name: string }>;
	/** A lecture walk's per-topic reads: the learned prerequisites a topic's recall opener may test (Neon review of S1,
	 *  finding 2: openers are graded against the finished topic's prerequisites, not the turn's first topic's). */
	walkTopics?: Readonly<Record<string, { openerSkills?: ReadonlyArray<{ id: string; name: string }> }>>;
}

async function gradeOpeners(
	grader: NonNullable<ReturnType<typeof installedPracticeGrader>>,
	openers: ReturnType<typeof recallOpenersOf>,
	ctx: LessonGradeContext,
	openerSkills: LessonGradeContext["openerSkills"],
	signal: AbortSignal | undefined,
): Promise<Array<{ skill: string; grade: Grade }>> {
	const names = new Map((openerSkills ?? []).map((s) => [s.id, s.name]));
	const graded = await Promise.all(
		openers
			.filter((o) => names.has(o.skill))
			.map(async (o) => {
				try {
					const outcome = await grader({ skills: [{ id: o.skill, name: names.get(o.skill)! }], transcript: o.transcript, difficulty: "recall opener of a lesson" }, signal, ctx.sessionModel);
					const grade = outcome.grades.find((g) => g.skill === o.skill)?.grade;
					return grade ? { skill: o.skill, grade } : null;
				} catch {
					return null;
				}
			}),
	);
	return graded.filter((g): g is { skill: string; grade: Grade } => g !== null);
}

export function lessonGradeHook(ctx: LessonGradeContext): (call: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined> {
	return async ({ toolCall, assistantMessage, isError, context, result }, signal) => {
		if (toolCall.name !== FINISH_LESSON_TOOL || isError) return undefined;
		// the topic this finish is for (a lecture walk names it), else the lesson's one skill
		const topic = (toolCall.arguments as { skillId?: unknown } | undefined)?.skillId;
		const skill = (typeof topic === "string" ? ctx.walkSkills?.find((s) => s.id === topic) : undefined) ?? ctx.skill;
		const grader = installedPracticeGrader();
		// the hook's details REPLACE the call's: keep what the call stamped (class redesign phase 1: `depths`)
		const called = typeof result?.details === "object" && result.details !== null ? (result.details as Record<string, unknown>) : {};
		// the live list may not hold this assistant message yet: add it so the finish call is in the span
		const live = context.messages as unknown as LhMessage[];
		const holdsFinish = live.some((m) => (m as { role?: string }).role === "assistant" && (m as AssistantMessage).content.some((b) => b.type === "toolCall" && b.id === toolCall.id));
		const full = holdsFinish ? live : [...live, assistantMessage as unknown as LhMessage];
		// Neon review of S1, finding 1: a lecture walk grades only THIS topic's span (after the previous topic's clean
		// finish), so a topic with no final problem of its own is never graded, or depth-stamped, on the previous one's
		const topicSpan = ctx.walkSkills ? sinceLastLessonFinish(full) : live;
		const span = finalProblemSpanOf(ctx.walkSkills ? topicSpan : full, toolCall.id);
		// no final problem in the transcript (the finish gate let the call through after its refusal cap): nothing to grade,
		// and the finish is no clean evidence of any depth (CR1 review fix 5; core/mastery.ts isCleanEvidence)
		if (span.length === 0) return { details: { ...called, noFinal: true } };
		// CR1 review fix 4: the depth the graded final problem was POSED at (core/final-problem.ts stampFinalDepth) wins over
		// the live depth the finish read: a depth raised after the question was asked certifies nothing it did not ask
		const posed = finalProblemDepthOf(span);
		const own = posed ? { ...called, depths: { ...((called.depths as Record<string, unknown> | undefined) ?? {}), [skill.id]: posed } } : called;
		const withOwn = <T extends Record<string, unknown>>(d: T) => ({ ...own, ...d });
		if (!grader) return posed ? { details: own } : undefined;
		try {
			// the hints taken on the lesson's earlier checks ride after the final problem's lines (owner, 2026-11-19)
			// (a lecture walk: only this topic's span, after the previous topic's finish)
			const hints = lessonHintsBlock(topicSpan, toolCall.id);
			const transcript = [renderFinalProblemSpan(span, toolCall.id), hints].filter(Boolean).join("\n\n");
			const outcome = await grader({ skills: [skill], transcript, difficulty: "final problem of a lesson", ...(hints ? { lessonHints: true } : {}) }, signal, ctx.sessionModel);
			const details = { grades: outcome.grades, ...(outcome.gradedBy ? { gradedBy: outcome.gradedBy } : {}), ...(outcome.gradeError ? { gradeError: outcome.gradeError } : {}) };
			const grade = outcome.grades.find((g) => g.skill === skill.id)?.grade;
			if (grade === "again") return { content: [{ type: "text", text: FINISH_NOT_PASSED_TEXT }], details: withOwn(details), isError: true };
			// The recall openers (owner, 2026-11-13) count as reviews of their skills. They are graded once, when the lesson
			// finishes; an opener the grader could not grade adds no evidence (nothing is guessed).
			// a walk: the finished topic's own prerequisites
			const openerSkills = ctx.walkTopics ? ctx.walkTopics[skill.id]?.openerSkills : ctx.openerSkills;
			const openers = await gradeOpeners(grader, recallOpenersOf(topicSpan, toolCall.id), ctx, openerSkills, signal);
			return { details: withOwn({ ...details, ...(openers.length > 0 ? { openers } : {}) }) };
		} catch (err) {
			if (signal?.aborted) return { details: withOwn({ grades: [] }) };
			const message = err instanceof Error ? err.message : String(err);
			console.warn(`[lesson-grade] grader failed, the lesson finishes with a cautious default grade: ${message}`);
			return { details: withOwn({ grades: [], gradeError: gradeFailureReason(message) }) };
		}
	};
}
