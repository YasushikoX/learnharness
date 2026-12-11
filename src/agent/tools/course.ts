/**
 * The course-session tools (fork addition, 2026-10-25; spec: docs/courses.md).
 *
 * - finish_lesson — the TEACHER's, in a course Learn session: logs the
 *   lesson finished, which makes its skill learned (core/mastery.ts). Since
 *   2026-11-13 it needs an answered final problem (core/final-problem.ts) and
 *   the grader's rating of it (agent/lesson-grade.ts); the learner's Finish
 *   lesson button only asks for that final problem.
 * - probe (placement) — the PLACEMENT TESTER's one instrument: the
 *   prober's multiple-choice quiz plus a required `skill` — the one course
 *   skill the question tests. The learner's graded answer to it is the
 *   placement evidence. It keeps the `probe` name so the question dock
 *   renders it unchanged (QUESTION_TOOLS); its schema only adds the tag.
 */

import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ChatStore } from "../../core/ports.ts";
import { FINISH_LESSON_TOOL, FINISH_SESSION_TOOL, sessionFinishOf, walkProgressOf, WALK_TOPIC_REFUSAL_HEAD } from "../../core/course-session.ts";
import type { Depth } from "../../core/depth.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import { explainInputBase, explainInputProblems, quizInputBase, quizInputProblems } from "../../core/question-core.ts";
import type { PlacementProgress } from "../../core/placement-frontier.ts";
import { figureInputProblems } from "../../core/figures/index.ts";
import { FINISH_LESSON_SKILL_ID_DESCRIPTION, walkTopicFinishedText } from "../../core/lecture-prompts.ts";
import { invalidInputResult, questionResult, serverExecute } from "../tool-execute.ts";
import { verifyQuestion } from "../question-verify.ts";

const finishLessonInput = Type.Object({
	summary: Type.String({
		description: "One or two sentences: what the learner showed they can now do — the evidence the lesson is done.",
	}),
	// WP5 (2026-11-25; optional since review 1, so a class without vocabulary never pays a schema retry for it: absent
	// reads as empty, and the vocabulary refusal is what asks for it). Read by core/coverage-ledger.ts (the finish check,
	// and what carries into the next session); an entry without a reason defers nothing.
	deferred: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({ description: "The id of a core term from the course section's VOCABULARY list, copied exactly" }),
				why: Type.String({ minLength: 1, description: "A few words: why it is left for a later session (required; an entry without it defers nothing)" }),
			}),
			{
				description:
					"Only when the course section lists VOCABULARY: the core terms listed there that you are deliberately leaving for a later session without " +
					"introducing them, each with a few words of why. They carry into the next lesson on this skill. Leave it out when every listed term was introduced or the section lists none.",
			},
		),
	),
	// Lectures first (2026-12-11, stream S1 logic; S2 owns this wording): a lecture walk finishes topic by topic.
	skillId: Type.Optional(Type.String({ description: FINISH_LESSON_SKILL_ID_DESCRIPTION })),
});

/** The walk's topics, for finish_lesson (lectures first, 2026-12-11). */
export interface FinishWalk {
	skills: ReadonlyArray<{ id: string; name: string }>;
}

export function finishLessonTool(ctx: {
	chatId: string;
	chatStore: Pick<ChatStore, "getChat">;
	/** Class redesign phase 1: the session's required depth per skill, read LIVE when the call runs. It is stamped on the
	 *  result (`details.depths`), so the lesson's evidence is tagged with the depth it was taught at even after the
	 *  learner changed it mid-session (core/mastery.ts stampedDepthOf). Absent: nothing is stamped. */
	depths?: () => Readonly<Record<string, Depth>>;
	/** Lectures first (2026-12-11): a lecture walk's topics, in walk order. With more than one, each call finishes ONE
	 *  topic (`skillId`, required) and is stamped with it and the walk (core/course-session.ts walkStampOf). */
	walk?: FinishWalk;
	/** The turn's live transcript (the agent's state; Neon review of S1, finding 1): a walk's finished topics are read from
	 *  the stored record AND this, so a topic finished earlier in the same turn (not saved until the turn ends) counts. */
	liveMessages?: () => readonly LhMessage[];
}): AgentTool<typeof finishLessonInput> {
	const oneSkill = serverExecute(FINISH_LESSON_TOOL, finishLessonInput, () => {
		const record = ctx.chatStore.getChat(ctx.chatId);
		if (record && sessionFinishOf(record.messages)) return "The lesson was already finished — wrap up without a new question.";
		const text = "Logged: the lesson is finished and its skill now counts as learned. Wrap up in a few sentences — what they can now do, and what to practice — and pose no new question.";
		const depths = ctx.depths?.();
		return depths && Object.keys(depths).length > 0 ? { text, details: { depths: { ...depths } } } : text;
	});
	return {
		name: FINISH_LESSON_TOOL,
		label: FINISH_LESSON_TOOL,
		description:
			"Log this course lesson as FINISHED: its skill becomes learned, which unlocks the course skills that build on it. " +
			"Call it only after the learner has answered the lesson's final problem (`explain` with type \"final\"); before that it is refused. " +
			"A separate grader then rates the final problem: if it was not solved, this call comes back NOT FINISHED and you teach the gap and pose a new final problem. " +
			"After a finish that went through, wrap up in a few sentences and pose no new question. " +
			"In a LECTURE WALK (the course section says so; it teaches several topics), call it once per topic, each time with `skillId` set to the topic just finished and only after that topic's own final problem: " +
			"it makes that one topic learned, and after it you go on with the next topic instead of wrapping up (the course section says how).",
		parameters: finishLessonInput,
		execute: async (toolCallId, input, signal) => {
			const walk = ctx.walk && ctx.walk.skills.length > 1 ? ctx.walk : undefined;
			if (!walk) return oneSkill(toolCallId, input, signal);
			const ids = walk.skills.map((s) => s.id);
			const nameOf = (id: string) => walk.skills.find((s) => s.id === id)?.name ?? id;
			const record = ctx.chatStore.getChat(ctx.chatId);
			const walkLink = { skillIds: ids, lectureWalk: true };
			const done = new Set([...(record ? walkProgressOf(record.messages, walkLink).done : []), ...walkProgressOf([...(ctx.liveMessages?.() ?? [])], walkLink).done]);
			if (ids.every((id) => done.has(id))) {
				return serverExecute(FINISH_LESSON_TOOL, finishLessonInput, () => "Every topic of this lecture walk was already finished — wrap up without a new question.")(toolCallId, input, signal);
			}
			const open = ids.filter((id) => !done.has(id));
			const openLine = `The next open topic is ${nameOf(open[0]!)} [${open[0]}].`;
			const skillId = (input as { skillId?: unknown }).skillId;
			const problem =
				typeof skillId !== "string" || skillId.trim() === ""
					? `${WALK_TOPIC_REFUSAL_HEAD} this lecture walk has several topics: name the one this finish is for in \`skillId\`. ${openLine}`
					: !ids.includes(skillId)
						? `${WALK_TOPIC_REFUSAL_HEAD} "${skillId}" is not a topic of this lecture walk. Copy one exactly: ${open.map((id) => `${id} (${nameOf(id)})`).join(", ")}.`
						: done.has(skillId)
							? `${WALK_TOPIC_REFUSAL_HEAD} ${nameOf(skillId)} [${skillId}] is already finished in this session. ${openLine}`
							: // Neon review of S1, finding 2: the walk goes in lecture order, one topic at a time
								skillId !== open[0]
								? `${WALK_TOPIC_REFUSAL_HEAD} this lecture walk goes in lecture order, and ${nameOf(skillId)} [${skillId}] is not the open topic. ${openLine} Teach it, pose its own final problem, and finish it (\`skillId\` "${open[0]}") before going on.`
								: null;
			if (problem) return invalidInputResult(FINISH_LESSON_TOOL, [problem]);
			const id = skillId as string;
			const left = open.filter((x) => x !== id);
			return serverExecute(FINISH_LESSON_TOOL, finishLessonInput, () => {
				const next = left[0];
				const text = walkTopicFinishedText(nameOf(id), ids.length - left.length, ids.length, next !== undefined ? nameOf(next) : undefined, next);
				const depths = ctx.depths?.();
				return { text, details: { ...(depths && Object.keys(depths).length > 0 ? { depths: { ...depths } } : {}), skillId: id, walkSkills: ids } };
			})(toolCallId, input, signal);
		},
	};
}

const finishSessionInput = Type.Object({
	summary: Type.String({
		description: "One or two sentences: what the session showed — the evidence its work is done.",
	}),
});

/** finish_session — every non-Learn course session's finish (owner,
 *  2026-10-25): the practice agent's (practice, review, context check) and
 *  the placement tester's. It marks the session done; the skills' boxes
 *  move only by the session's graded answers and concluded problems. */
export function finishSessionTool(ctx: {
	chatId: string;
	chatStore: Pick<ChatStore, "getChat">;
	placementCheck?: () => { uncoveredWeighted: Array<{ id: string; name: string }>; stoppedEarly: boolean };
}): AgentTool<typeof finishSessionInput> {
	return {
		name: FINISH_SESSION_TOOL,
		label: FINISH_SESSION_TOOL,
		description:
			"Log this course session as FINISHED — call it once, BEFORE writing your closing words, when the session's work is done (the course section says when) or when the " +
			"learner asks to stop. It marks the session done in the course; it changes no skill. Never call it while a question or problem is open. " +
			"After it, write your closing words (with `send_to_user` when you have it, and then no ordinary text) and pose nothing more. Never write the full summary both before and after this call.",
		parameters: finishSessionInput,
		execute: async (toolCallId, input, signal) => {
			if (ctx.placementCheck) {
				const { uncoveredWeighted, stoppedEarly } = ctx.placementCheck();
				if (uncoveredWeighted.length > 0 && !stoppedEarly) {
					const list = uncoveredWeighted.slice(0, 6).map((s) => `${s.id} (${s.name})`).join(", ");
					const more = uncoveredWeighted.length > 6 ? ` (+${uncoveredWeighted.length - 6} more)` : "";
					return invalidInputResult(FINISH_SESSION_TOOL, [
						`${uncoveredWeighted.length} examined (w>=1) skill(s) are still neither tested nor credited: ${list}${more}. ` +
						"Test them from the frontier first, or ask the learner with `ask_user_question` whether to stop now before calling finish_session.",
					]);
				}
			}
			return serverExecute(FINISH_SESSION_TOOL, finishSessionInput, () => {
				const record = ctx.chatStore.getChat(ctx.chatId);
				if (record && sessionFinishOf(record.messages)) return "The session was already finished — close without a new question or problem.";
				return "Logged: the session is finished. Close in a few sentences — what it showed — and pose nothing more.";
			})(toolCallId, input, signal);
		},
	};
}

function alreadyCreditedProblems(skill: string, progress?: PlacementProgress): string[] {
	if (!progress) return [];
	const creditingAncestor = progress.credited.get(skill);
	if (creditingAncestor) {
		const frontierHint = progress.frontier.slice(0, 4).join(", ");
		return [
			`skill "${skill}" is already credited as known via "${creditingAncestor}" — never re-ask an already-credited skill. ` +
			(frontierHint ? `Pick from the remaining frontier: ${frontierHint}` : "All weighted skills are covered."),
		];
	}
	return [];
}

/** The placement probe's schema: the shared quiz authoring fields plus the
 *  skill tag, which LEADS (fields generated first get dropped least — the
 *  2026-10-09 drop-order ruling). */
export const placementProbeInput = Type.Object({
	skill: Type.String({
		description: "REQUIRED — the id of the ONE course skill this question tests, copied exactly from the session context's skill list.",
	}),
	...quizInputBase.properties,
});

export function placementProbeTool(
	skills: () => ReadonlyArray<{ id: string; name: string }>,
	getProgress?: () => PlacementProgress | undefined,
): AgentTool<typeof placementProbeInput> {
	return {
		name: "probe",
		label: "probe",
		description:
			"Ask the learner ONE graded multiple-choice placement question that tests ONE course skill (`skill`). Use for quick conceptual, discrimination, or recognition skills. " +
			"The learner picks an option (or 'I don't know') and states a confidence; a separate grader rates their answer, sketch, and confidence. " +
			"Options-only; give each option a stable `value` and reference the correct one by it. ONE question per turn: call it, then end your turn.",
		parameters: placementProbeInput,
		executionMode: "sequential",
		execute: async (_toolCallId, input, signal) => {
			const problems = [...quizInputProblems(input), ...figureInputProblems(input)];
			const list = skills();
			if (!list.some((s) => s.id === input.skill)) {
				problems.push(`skill "${input.skill}" is not one of this course's skill ids — copy one exactly: ${list.map((s) => s.id).join(", ")}`);
			} else {
				problems.push(...alreadyCreditedProblems(input.skill, getProgress?.()));
			}
			if (problems.length > 0) return invalidInputResult("probe", problems);
			const wrong = await verifyQuestion(input, signal);
			if (wrong.length > 0) return invalidInputResult("probe", wrong);
			return questionResult();
		},
	};
}

/** Open-ended placement question (`recall`): tests calculation, derivation, or design skills with sketch/text + confidence. */
export const placementRecallInput = Type.Object({
	skill: Type.String({
		description: "REQUIRED — the id of the ONE course skill this question tests, copied exactly from the session context's skill list.",
	}),
	...explainInputBase.properties,
});

export function placementRecallTool(
	skills: () => ReadonlyArray<{ id: string; name: string }>,
	getProgress?: () => PlacementProgress | undefined,
): AgentTool<typeof placementRecallInput> {
	return {
		name: "recall",
		label: "recall",
		description:
			"Ask the learner ONE open-ended placement question (sketch/text + confidence) that tests ONE course skill (`skill`). " +
			"Use for calculation, derivation, circuit/code design, or worked-procedure skills. Commit the full worked solution in `correctAnswer`. " +
			"ONE question per turn: call it, then end your turn.",
		parameters: placementRecallInput,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = [...explainInputProblems(input), ...figureInputProblems(input)];
			const list = skills();
			if (!list.some((s) => s.id === input.skill)) {
				problems.push(`skill "${input.skill}" is not one of this course's skill ids — copy one exactly: ${list.map((s) => s.id).join(", ")}`);
			} else {
				problems.push(...alreadyCreditedProblems(input.skill, getProgress?.()));
			}
			if (problems.length > 0) return invalidInputResult("recall", problems);
			return questionResult();
		},
	};
}
