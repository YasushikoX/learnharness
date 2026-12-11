/**
 * Course sessions — what a session started from a course carries (fork
 * addition, 2026-10-24; spec: docs/courses.md §4). PURE, browser-safe.
 *
 *   - the CONTEXT MARKER (message[0]): the session's skills with their
 *     review state, the propositions they rest on, the chains among them.
 *     It rides the graph-context marker type — same flattening, same
 *     neutral input cause, same transcript card (which shows the skills).
 *   - the PROMPT SECTION, rebuilt every turn: how this mode works, and —
 *     in practice modes — the skill-tagging law the boxes depend on.
 *   - titles and the generated first learner message.
 */

import type { TopicStatus, WeightTier } from "./lecture-progress.ts";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { CourseMode } from "./contracts/course.ts";
import type { ExamConditions, ResolvedDepth } from "./depth.ts";
import { lessonGroundingLines, practiceGroundingLines, walkGroundingLines, type SkillSources } from "./depth-prompts.ts";
import type { SkillWeightValue } from "./exam-plan.ts";
import type { LessonLanguage } from "./language.ts";
import { examModeBlock, lectureBlock, tierTag, walkLessonLines, weightBlock } from "./lecture-prompts.ts";
import { newGraphContextMessage, newMessageId, type GraphContextPick, type LhMarkerMessage, type LhMessage } from "./native-messages.ts";

// ─── finishing a course session (owner, 2026-10-25) ──────────────────────────
//
// Every course session ends in one of two ways, both logged in the
// transcript: the agent's finish tool (it judged the work done, or the
// learner asked), or the learner's Finish button (the marker below — its
// type keeps the name it got when only lessons could finish). A finished
// LEARN session makes its skill LEARNED (box ≥ 1 — core/mastery.ts), which
// is what unlocks the skills that build on it; the other modes' evidence
// stays their graded answers and concluded problems — finishing them only
// marks the session done.

/** The teacher's finish tool (course Learn sessions only). */
export const FINISH_LESSON_TOOL = "finish_lesson";

/** The start of `finish_lesson`'s vocabulary refusal (WP5, core/coverage-ledger.ts): how a transcript shows it fired.
 *  Here, beside the tool name, so the final-problem gate (core/final-problem.ts) can tell that refusal from a finish
 *  attempt without an import cycle. */
export const VOCABULARY_REFUSAL_HEAD = "Refused (vocabulary):";

/** The practice agent's and the placement tester's finish tool (every
 *  other course session). */
export const FINISH_SESSION_TOOL = "finish_session";

/** The model-facing text of the learner's Finish lesson marker. */
export const LESSON_FINISHED_TEXT =
	"[LESSON FINISHED] — the learner pressed Finish lesson: the lesson is logged as finished and its skill now counts as learned. Wrap up in a few sentences — what they can now do, and what to practice — and pose no new question.";

/** The model-facing text of the learner's Finish lesson press since the final problem (owner, 2026-11-13): a REQUEST. The
 *  lesson finishes only through a final problem and `finish_lesson`. */
export const FINISH_REQUESTED_TEXT =
	"[FINISH REQUESTED] — the learner pressed Finish lesson: they want to end the lesson now. Skip what is left of the plan and pose the final problem " +
	"at once (`explain` with type \"final\"), with no hint in its lead. The lesson is finished only when `finish_lesson` goes through after their answer.";

/** …and of the learner's Finish session marker (every other mode). */
export const SESSION_FINISHED_TEXT =
	"[SESSION FINISHED] — the learner pressed Finish session: the session is logged as finished. Wrap up in a few sentences — what this session showed — and pose nothing more.";

/** The learner's Finish marker. In a Learn session it is a REQUEST for the final problem (`details.request`, owner
 *  2026-11-13) and finishes nothing; in every other course session it finishes the session. A Learn marker from
 *  before the final problem carries no `request` and still counts as the finish it was. */
export function newLessonFinishedMarker(mode: CourseMode = "learn"): LhMarkerMessage {
	return {
		id: newMessageId(),
		role: "custom",
		customType: "lesson-finished",
		content: mode === "learn" ? FINISH_REQUESTED_TEXT : SESSION_FINISHED_TEXT,
		display: true,
		details: mode === "learn" ? { by: "learner", request: true } : { by: "learner" },
		timestamp: Date.now(),
	};
}

/** True for a Learn session's finish REQUEST marker (it asks for the final problem and finishes nothing). */
export function isFinishRequest(message: unknown): boolean {
	const m = message as { role?: string; customType?: string; details?: { request?: unknown } | null };
	return m.role === "custom" && m.customType === "lesson-finished" && m.details?.request === true;
}

const FINISH_TOOLS: ReadonlySet<string> = new Set([FINISH_LESSON_TOOL, FINISH_SESSION_TOOL]);

/** The start of `finish_lesson`'s refusal in a lecture walk when its `skillId` is missing, unknown or already finished
 *  (lectures first, 2026-12-11). Like the vocabulary refusal it is no finish ATTEMPT (core/final-problem.ts): the
 *  answered final problem still stands for the corrected call. */
export const WALK_TOPIC_REFUSAL_HEAD = "Refused (topic):";

/** A lecture walk's second finish_lesson in one assistant message (Neon review of S1, finding 1): refused, one topic per
 *  message, so the next topic can never be finished on the previous topic's final problem. */
export const WALK_SIBLING_FINISH_REASON =
	`${WALK_TOPIC_REFUSAL_HEAD} one topic per message: this message already calls ${FINISH_LESSON_TOOL}. Finish the open topic first; ` +
	"each next topic is taught and gets its own final problem before its own finish.";

/** Lectures first (2026-12-11): what finish_lesson stamps on its result in a lecture walk ("Study this lecture"): the
 *  topic it finished and the walk's topics. Read from a result's `details`; null when it carries none (every other
 *  lesson, and every older record). */
export function walkStampOf(details: unknown): { skillId: string; walkSkills: string[] } | null {
	if (!details || typeof details !== "object") return null;
	const { skillId, walkSkills } = details as { skillId?: unknown; walkSkills?: unknown };
	if (typeof skillId !== "string" || !Array.isArray(walkSkills) || walkSkills.length < 2 || !walkSkills.every((s) => typeof s === "string")) return null;
	return { skillId, walkSkills: walkSkills as string[] };
}

/** The clean tool results' details, by call id. */
function cleanResults(messages: readonly LhMessage[]): Map<string, unknown> {
	const out = new Map<string, unknown>();
	for (const m of messages) {
		if ((m as { role?: string }).role === "toolResult" && !(m as ToolResultMessage).isError) out.set((m as ToolResultMessage).toolCallId, (m as ToolResultMessage).details);
	}
	return out;
}

/** When (and by whom) a course session was finished — the FIRST finish in
 *  the transcript; null while it is open. A finish call counts only
 *  through its clean result ("either it goes through or it doesn't" — the
 *  practice tools' activation rule). Lectures first: in a lecture walk each topic finishes on its own (walkStampOf); the
 *  SESSION finishes with the clean finish that completes its last topic. */
export function sessionFinishOf(messages: readonly LhMessage[]): { at: number; by: "agent" | "learner"; callId?: string } | null {
	const clean = cleanResults(messages);
	const walkDone = new Set<string>();
	for (const m of messages) {
		const role = (m as { role?: string }).role;
		if (role === "custom" && (m as LhMarkerMessage).customType === "lesson-finished") {
			if (isFinishRequest(m)) continue;
			return { at: m.timestamp, by: "learner" };
		}
		if (role !== "assistant") continue;
		const assistant = m as AssistantMessage;
		for (const b of assistant.content) {
			if (b.type !== "toolCall" || !FINISH_TOOLS.has(b.name) || !clean.has(b.id)) continue;
			const stamp = b.name === FINISH_LESSON_TOOL ? walkStampOf(clean.get(b.id)) : null;
			if (!stamp) return { at: assistant.timestamp, by: "agent", callId: b.id };
			walkDone.add(stamp.skillId);
			if (stamp.walkSkills.every((s) => walkDone.has(s))) return { at: assistant.timestamp, by: "agent", callId: b.id };
		}
	}
	return null;
}

/** One finish of a Learn session's skills: every skill of a one-skill lesson at its finish, or one topic of a lecture walk. */
export interface LessonFinish {
	skillIds: string[];
	at: number;
	by: "agent" | "learner";
	callId?: string;
}

/** A link is a lecture walk with more than one topic: its topics finish one by one. */
export const isTopicWalk = (link: { skillIds: readonly string[]; lectureWalk?: boolean }): boolean => link.lectureWalk === true && link.skillIds.length > 1;

/**
 * A Learn session's finishes (lectures first, 2026-12-11). A one-skill lesson (and every older record): its session
 * finish (sessionFinishOf), on all its skills, exactly as before. A lecture walk: each topic's FIRST clean finish_lesson
 * (its stamped `skillId`, else the call's own argument), in transcript order; an older learner Finish marker (not a
 * request) finishes every topic still open. Pure.
 */
export function lessonFinishesOf(messages: readonly LhMessage[], link: { skillIds: readonly string[]; lectureWalk?: boolean }): LessonFinish[] {
	if (!isTopicWalk(link)) {
		const f = sessionFinishOf(messages);
		return f ? [{ skillIds: [...link.skillIds], ...f }] : [];
	}
	const clean = cleanResults(messages);
	const walk = new Set(link.skillIds);
	const done = new Set<string>();
	const out: LessonFinish[] = [];
	for (const m of messages) {
		const role = (m as { role?: string }).role;
		if (role === "custom" && (m as LhMarkerMessage).customType === "lesson-finished") {
			if (isFinishRequest(m)) continue;
			const open = link.skillIds.filter((s) => !done.has(s));
			if (open.length > 0) out.push({ skillIds: open, at: m.timestamp, by: "learner" });
			return out;
		}
		if (role !== "assistant") continue;
		const assistant = m as AssistantMessage;
		for (const b of assistant.content) {
			if (b.type !== "toolCall" || b.name !== FINISH_LESSON_TOOL || !clean.has(b.id)) continue;
			const arg = (b.arguments as { skillId?: unknown } | undefined)?.skillId;
			const skillId = walkStampOf(clean.get(b.id))?.skillId ?? (typeof arg === "string" ? arg : undefined);
			if (!skillId || !walk.has(skillId) || done.has(skillId)) continue;
			done.add(skillId);
			out.push({ skillIds: [skillId], at: assistant.timestamp, by: "agent", callId: b.id });
		}
	}
	return out;
}

/** A lecture walk's progress: the topics finished (in walk order) and the next one to teach (absent: all done). Pure. */
export function walkProgressOf(messages: readonly LhMessage[], link: { skillIds: readonly string[]; lectureWalk?: boolean }): { done: string[]; next?: string } {
	const finished = new Set(lessonFinishesOf(messages, link).flatMap((f) => f.skillIds));
	const next = link.skillIds.find((s) => !finished.has(s));
	return { done: link.skillIds.filter((s) => finished.has(s)), ...(next ? { next } : {}) };
}

/**
 * Which walk topic each message of a lecture walk was about (Astra review, finding 3): the topic in progress when the
 * message was written, i.e. the first walk topic not finished by an EARLIER message (the finishes mark the topic
 * boundaries; a message holding a topic's finish is still about that topic). Messages after the walk's last finish, or
 * of a walk finished by the learner's marker, map to nothing (unknowable: such a proposition belongs to the session
 * only). Empty for a link that is not a multi-topic walk. Pure.
 */
export function walkTopicByMessage(messages: readonly LhMessage[], link: { skillIds: readonly string[]; lectureWalk?: boolean }): Map<string, string> {
	const out = new Map<string, string>();
	if (!isTopicWalk(link)) return out;
	const finishes = lessonFinishesOf(messages, link);
	const byCall = new Map(finishes.filter((f) => f.callId).map((f) => [f.callId!, f.skillIds]));
	const learnerFinish = finishes.find((f) => f.by === "learner");
	const learnerAt = learnerFinish?.at;
	// re-check finding 5: a learner's marker that closes SEVERAL open topics at once leaves the span after the last agent
	// finish before it unknowable (it may cover any of them): those messages map to nothing
	const lastAgentBefore = learnerFinish && learnerFinish.skillIds.length > 1 ? finishes.filter((f) => f.by === "agent" && f.at < learnerFinish.at).at(-1)?.at ?? -Infinity : undefined;
	const done = new Set<string>();
	for (const m of messages) {
		if (learnerAt !== undefined && m.timestamp >= learnerAt) break;
		if (lastAgentBefore !== undefined && m.timestamp > lastAgentBefore) break;
		const active = link.skillIds.find((id) => !done.has(id));
		if (!active) break;
		const id = (m as { id?: string }).id;
		if (id) out.set(id, active);
		if ((m as { role?: string }).role !== "assistant") continue;
		for (const b of (m as AssistantMessage).content) if (b.type === "toolCall") for (const s of byCall.get(b.id) ?? []) done.add(s);
	}
	return out;
}

/** The messages after the newest clean finish_lesson (all of them when there is none): the current topic's span in a
 *  lecture walk, whose once-per-lesson checks (the vocabulary refusal) count afresh for each topic. Pure. */
export function sinceLastLessonFinish<T>(messages: readonly T[]): T[] {
	const clean = new Set<string>();
	for (const m of messages) {
		const r = m as { role?: string; toolName?: string; isError?: boolean; toolCallId?: string };
		if (r.role === "toolResult" && r.toolName === FINISH_LESSON_TOOL && !r.isError && r.toolCallId) clean.add(r.toolCallId);
	}
	if (clean.size === 0) return [...messages];
	for (let i = messages.length - 1; i >= 0; i--) {
		const r = messages[i] as { role?: string; toolCallId?: string };
		if (r.role === "toolResult" && r.toolCallId && clean.has(r.toolCallId)) return messages.slice(i + 1);
	}
	return [...messages];
}

/** The `summary` argument of one finish call; null when blank or absent. */
function summaryOfCall(messages: readonly LhMessage[], callId: string): string | null {
	for (const m of messages) {
		if ((m as { role?: string }).role !== "assistant") continue;
		for (const b of (m as AssistantMessage).content) {
			if (b.type !== "toolCall" || b.id !== callId) continue;
			const summary = (b.arguments as { summary?: unknown } | undefined)?.summary;
			return typeof summary === "string" && summary.trim() !== "" ? summary.trim() : null;
		}
	}
	return null;
}

/** What the teacher said it showed when it finished the lesson (the `summary` of the clean finish_lesson call; owner,
 *  2026-11-13): the lesson's note. Null for an open lesson, a finish by the learner's marker (older sessions) or a blank
 *  summary. */
export function finishSummaryOf(messages: readonly LhMessage[]): { summary: string; at: number } | null {
	const finish = sessionFinishOf(messages);
	if (!finish?.callId) return null;
	const summary = summaryOfCall(messages, finish.callId);
	return summary ? { summary, at: finish.at } : null;
}

/** Each finished skill's lesson note (lectures first: a walk leaves one per topic, from that topic's own finish). A
 *  one-skill lesson: finishSummaryOf on its skills, as before. Pure. */
export function lessonNotesOf(messages: readonly LhMessage[], link: { skillIds: readonly string[]; lectureWalk?: boolean }): Array<{ skillIds: string[]; summary: string; at: number }> {
	return lessonFinishesOf(messages, link).flatMap((f) => {
		const summary = f.callId ? summaryOfCall(messages, f.callId) : null;
		return summary ? [{ skillIds: f.skillIds, summary, at: f.at }] : [];
	});
}

/** The placement test's grading line (owner, 2026-10-25): a correct answer
 *  at or above this confidence credits the skill as KNOWN. */
export const PLACEMENT_KNOWN_CONFIDENCE = 70;

/** The placement test's soft question target (owner, 2026-10-25): about
 *  a third of the course's skills — stated in the prompt, never enforced. */
export function placementQuestionTarget(skillCount: number): number {
	return Math.max(1, Math.round(skillCount / 3));
}

/** One skill as a session sees it. */
export interface SessionSkill {
	id: string;
	name: string;
	statement: string;
	/** 0–10 (core/mastery.ts); 0 = not learned. */
	understanding: number;
	learned: boolean;
	known: boolean;
	needsReview: boolean;
	/** The note its last lesson left (finishSummaryOf): what the learner showed and what to practice. */
	note?: string;
	/** Direct prerequisite skill ids within this session (placement context). */
	requires?: readonly string[];
	/** Exam priority weight (0–3; placement context when exam weights exist). */
	priority?: SkillWeightValue;
	/** Class redesign phase 1 (core/depth.ts resolveDepth; server/courses.ts sessionDepthsOf): how deep the session's
	 *  target assessment (when it covers the skill), else the class, needs the skill. Absent: the section says nothing
	 *  about depth. */
	depth?: ResolvedDepth;
	/** Class redesign phase 1 (core/depth-prompts.ts skillSourcesOf): where the class's files teach it. */
	sources?: SkillSources;
	/** A context check's skill the learner has from ANOTHER class (CR1 review fix 9: the cross-class wording only then). */
	fromOtherClass?: boolean;
	/** Lectures first (2026-12-11, core/lecture-progress.ts): the skill's OWN class weight tier, for every mode (not only
	 *  placement). Heavy topics get more reps; light ones are still fully taught. Absent / "unweighed": say nothing. */
	tier?: WeightTier;
	/** Lectures first: where the learner stands on it, as the timeline shows it. */
	status?: TopicStatus;
}

/** Lectures first (2026-12-11): the lecture a session is filed under, as its course section renders it. */
export interface SessionLecture {
	id: string;
	/** "Lecture 5" / "L5" / the date. */
	label: string;
	title: string;
	date?: string;
	/** Free-text topics from the syllabus/learner. */
	topicsText?: string;
	/** The lecture's files (id + name): read them before teaching its first topic. */
	files: Array<{ id: string; name: string }>;
	/** Every topic of the lecture in lecture order, with status (the walk's map; got ones are only recapped). */
	topics: Array<{ skillId: string; name: string; status: TopicStatus; tier?: WeightTier }>;
	/** A whole-lecture walk ("Study this lecture"): teach the session skills one after another in this order, each with
	 *  its own final problem and its own finish_lesson call (finish_lesson's `skillId`). */
	walk: boolean;
	/** S1 addition: in a walk, the topics already finished IN THIS SESSION (walk order). Some done = a resume: recap, then
	 *  the next one not in it. Absent outside a walk. */
	done?: string[];
	/** Astra review, finding 6: this turn REOPENS the walk after a break (WALK_RESTART_GAP_MS since the tutor's last
	 *  message; walkRestarted): only then does the section ask for the resume recap. Every other turn keeps the progress
	 *  and the next topic's id, and the open question and the learner's answer come first. */
	restarted?: boolean;
	/** Astra review, finding 4: the lecture is no longer on the class's schedule; this map was rebuilt from the session
	 *  itself (its title and its topics in order), so the walk still goes on where it stopped. */
	gone?: boolean;
}

/** How long a lecture walk must have been left before a new message reopens it (a restart: the recap is asked for). */
export const WALK_RESTART_GAP_MS = 30 * 60_000;

/**
 * Is this turn a RESTART of the session (Astra review, finding 6)? The stored record holds the turn's own input at its
 * end (write-ahead); it restarts when the tutor has spoken before and that input came more than `gapMs` after the
 * tutor's last message (the learner came back to it later). A reply in the flow of the lesson is not a restart. Pure.
 */
export function walkRestarted(messages: readonly LhMessage[], gapMs = WALK_RESTART_GAP_MS): boolean {
	// re-check finding 3: a failed or aborted tutor reply (a Retry) is not "the tutor spoke"; the learner's input is the
	// NEWEST of the trailing non-assistant messages (held Feedback written before the break rides along with an older
	// timestamp)
	const failed = (m: LhMessage) => ((m as { stopReason?: string }).stopReason === "error" || (m as { stopReason?: string }).stopReason === "aborted");
	let newestInput: number | undefined;
	let i = messages.length - 1;
	for (; i >= 0; i--) {
		const m = messages[i]!;
		if ((m as { role?: string }).role === "assistant") {
			if (failed(m)) continue;
			break;
		}
		newestInput = newestInput === undefined ? m.timestamp : Math.max(newestInput, m.timestamp);
	}
	if (newestInput === undefined || i < 0) return false;
	return newestInput - messages[i]!.timestamp > gapMs;
}

/** The target-assessment facts a course section renders (class redesign phase 1; server/courses.ts sessionTargetOf /
 *  sessionConditionsOf). Every field optional: absent, the section still renders (the default format, said to be one;
 *  the rule to search the files). */
export interface CourseSectionGrounding {
	/** ONE source of truth: the target assessment's own conditions, else the class's (`CourseRecord.examConditions`);
	 *  absent when neither is set (the section then names DEFAULT_FORMAT as the default). */
	conditions?: ExamConditions;
	/** The target assessment's name ("Midterm 2"), when the session is for one. */
	target?: string;
	/** Lectures first: the lecture the session is filed under (absent: none). */
	lecture?: SessionLecture;
	/** Lectures first: the class is in exam mode (core/lecture-progress.ts EXAM_MODE_DAYS): days left to that test. */
	examModeDaysLeft?: number;
	/** Lectures first (S2 addition): the name of that test ("Midterm"), when known. Absent: the section names `target`,
	 *  else "the next test". */
	examModeTitle?: string;
}

export const COURSE_MODE_LABEL: Record<CourseMode, string> = {
	learn: "Learn",
	practice: "Practice",
	review: "Review",
	placement: "Placement test",
	check: "Context check",
	// "Questions", not "Ask": the selection pill in a transcript is already called Ask (server/clarify.ts).
	ask: "Questions",
};

/** Does a course session of this mode feed the knowledge graph after its turns (the chat handler's extraction gate)?
 *  One entry per mode, so a new mode has to decide. Only a Learn session's teaching is lesson content: practice-kind
 *  sessions write nothing, the placement test's answers are evidence, and an Ask conversation (2026-11-25) is neither. */
export const COURSE_MODE_EXTRACTS: Record<CourseMode, boolean> = {
	learn: true,
	practice: false,
	review: false,
	placement: false,
	check: false,
	ask: false,
};

/** The course block of the graph-context marker's details (the card). */
export interface CourseContextDetails {
	title: string;
	mode: CourseMode;
	skills: Array<{ id: string; name: string; statement: string }>;
	/** Class redesign phase 1: the session's target conditions when it started (absent: none known). */
	conditions?: ExamConditions;
}

const stateLabel = (s: SessionSkill) => {
	if (!s.learned) return "not learned yet";
	const level = `understanding ${s.understanding} of 10`;
	return `${s.known ? "known" : "learned, not yet known"} (${level}${s.needsReview ? ", due for review" : ""})`;
};

/** The session's context marker (message[0]). `background` = a Learn
 *  session's prerequisites (listed as context, not as targets). */
export function newCourseContextMessage(opts: {
	courseTitle: string;
	mode: CourseMode;
	skills: readonly SessionSkill[];
	background?: readonly SessionSkill[];
	propositions: readonly GraphContextPick[];
	chains: readonly string[];
	/** Class redesign phase 1: the target's conditions, carried on the card's details (no marker text). */
	conditions?: ExamConditions;
	/** Lectures first: a whole-lecture walk (a Learn session with several topics). */
	walk?: boolean;
}): LhMarkerMessage {
	const marker = newGraphContextMessage(opts.propositions, opts.chains);
	const lines = [
		`[Session context] — this session belongs to the course "${opts.courseTitle}" (${COURSE_MODE_LABEL[opts.mode]}).`,
		"",
		opts.mode === "learn" && opts.walk ? "The topics this lecture walk teaches, in order (id — name: statement · state):" : opts.mode === "learn" ? "The skill this lesson teaches (id — name: statement · state):" : opts.mode === "practice" && opts.skills.length > 1 ? "The session's skills, in a mixed order (id — name: statement · state):" : "The session's skills, prerequisites first (id — name: statement · state):",
		...opts.skills.map((s) => {
			const weightTag = opts.mode === "placement" && s.priority !== undefined ? (s.priority === 0 ? " · w=0 (not examined)" : ` · w=${s.priority}`) : "";
			const reqTag = opts.mode === "placement" && s.requires && s.requires.length > 0 ? ` · requires: ${s.requires.join(", ")}` : "";
			const noteTag = s.note && opts.mode !== "learn" ? `\n  note from its last lesson: ${s.note}` : "";
			return `- [${s.id}] ${s.name}: ${s.statement} · ${stateLabel(s)}${weightTag}${reqTag}${noteTag}`;
		}),
	];
	if (opts.background && opts.background.length > 0) {
		lines.push("", "Its prerequisite skills (id — name: statement · state):", ...opts.background.map((s) => `- [${s.id}] ${s.name}: ${s.statement} · ${stateLabel(s)}`));
	}
	if (opts.propositions.length > 0) {
		lines.push(
			"",
			"Propositions from the learner's knowledge graph that these skills rest on (id — name: statement; the problem tool's target field uses these ids):",
			...opts.propositions.map((p) => `- [${p.id}] ${p.name}: ${p.statement}`),
		);
	}
	if (opts.chains.length > 0) {
		lines.push("", "Reasoning chains among them (premises → conclusion):", ...opts.chains.map((c) => `- ${c}`));
	}
	const course: CourseContextDetails = {
		title: opts.courseTitle,
		mode: opts.mode,
		skills: opts.skills.map((s) => ({ id: s.id, name: s.name, statement: s.statement })),
		...(opts.conditions ? { conditions: opts.conditions } : {}),
	};
	return {
		...marker,
		content: lines.join("\n"),
		details: { ...(marker.details as object), course },
	};
}

/** How many skill names a session title lists before "+n more". */
const TITLE_SKILLS = 3;

/** The session's title. */
export function courseSessionTitle(mode: CourseMode, courseTitle: string, skills: readonly { name: string }[], retest = false): string {
	if (mode === "review") return `Review: ${courseTitle}`;
	if (mode === "ask") return `Questions: ${courseTitle}`;
	if (mode === "placement") return `${retest ? "Retest" : "Placement"}: ${courseTitle}`;
	// a long set (a chosen practice session) keeps the title readable: three names, then how many more
	const shown = skills.slice(0, TITLE_SKILLS).map((s) => s.name).join(", ");
	const names = skills.length > TITLE_SKILLS ? `${shown} +${skills.length - TITLE_SKILLS} more` : shown;
	return `${COURSE_MODE_LABEL[mode]}: ${names || courseTitle}`;
}

/** The generated first learner message. */
export function courseFirstMessage(
	mode: CourseMode,
	courseTitle: string,
	skills: readonly { name: string; statement: string; fromOtherClass?: boolean }[],
	language: LessonLanguage = "en",
	retest = false,
	/** Lectures first: a whole-lecture walk's lecture ("Lecture 5: Diagonalization"; core/lecture-prompts.ts lectureName). */
	walkLecture?: string,
): string {
	// CR1 review fix 9: a check's "I know this from another course" only when it does
	const elsewhere = skills[0]?.fromOtherClass === true;
	if (mode === "learn" && walkLecture?.trim()) {
		const names = skills.map((s) => s.name).join(", ");
		return language === "nb" ? `Jeg vil gå gjennom ${walkLecture.trim()}${names ? `: ${names}` : ""}` : `Walk me through ${walkLecture.trim()}${names ? `: ${names}` : ""}`;
	}
	if (retest && mode === "placement") return language === "nb" ? `Ny nivåtest for ${courseTitle}: bare det jeg ikke har lært eller må repetere` : `Retest for ${courseTitle}: only what I have not learned or need to review`;
	if (language === "nb") {
		switch (mode) {
			case "learn":
				return `Jeg vil lære å: ${skills[0]?.statement ?? courseTitle}`;
			case "practice":
				return `Øv på: ${skills.map((s) => s.name).join(", ")}`;
			case "review":
				return "Repeter ferdighetene mine som skal repeteres nå";
			case "placement":
				return `Nivåtest for ${courseTitle}`;
			case "check":
				return elsewhere ? `Jeg kan dette fra et annet kurs. Sjekk at jeg kan bruke det i ${courseTitle}: ${skills[0]?.statement ?? courseTitle}` : `Gi meg en kort sjekk på dette i ${courseTitle}: ${skills[0]?.statement ?? courseTitle}`;
			case "ask":
				return "";
		}
	}
	switch (mode) {
		case "learn":
			return `I want to learn to: ${skills[0]?.statement ?? courseTitle}`;
		case "practice":
			return `Practice: ${skills.map((s) => s.name).join(", ")}`;
		case "review":
			return "Review my due skills";
		case "placement":
			return `Placement test for ${courseTitle}`;
		case "check":
			return elsewhere ? `I already know this from another course — check that I can use it in ${courseTitle}: ${skills[0]?.statement ?? courseTitle}` : `Give me a short check on this in ${courseTitle}: ${skills[0]?.statement ?? courseTitle}`;
		// an Ask session opens on an empty composer: the learner's own question is the first message
		case "ask":
			return "";
	}
}

const TAGGING_LAW = `Every problem you pose tests one or more of the session's skills (the session context lists them with their ids), and the problem call's \`skills\` field MUST name them. That tag is how the course tracks what the learner knows: when the problem concludes, a separate grader reads the whole problem and grades each tagged skill on the again/hard/good/easy scale, and that grade moves the skill's understanding (you never grade; your conclusion's outcome, hint rung and verdict are one account it weighs). Tag only the skills solving the problem genuinely requires.`;

/** The per-turn system-prompt section of a course session. */
/** A problem the learner missed earlier, as the practice and review prompts show it (core/missed-problems.ts). */
export interface MissedForPrompt {
	statement: string;
	/** The names of the skills it tested that this session also covers. */
	skillNames: string[];
	/** "gave up", "moved on", "was taught", "needed hints" */
	how: string;
	/** "2026-11-12" */
	date: string;
}

/** A recently solved problem in the course, shown so Practice/Review varies the angle/surface. */
export interface RecentSolvedForPrompt {
	statement: string;
	skillNames: string[];
	date: string;
}

/** The block that has a practice or review session retest each open miss as a VARIANT (owner, 2026-11-16). */
function missedBlock(missed: readonly MissedForPrompt[]): string[] {
	if (missed.length === 0) return [];
	return [
		"",
		"MISSED EARLIER — the learner missed the problems below in earlier sessions. For each one, pose a VARIANT in this session as a problem on those skills: the same idea at the same difficulty on a fresh surface (new numbers, a changed situation), never the original and never its solution, tagged with the same skills. The variant counts as one of the session's problems for those skills, not an extra. Pose them early in the session. When the learner solves a variant without hints, the miss is closed.",
		...missed.map((m) => `- (${m.skillNames.join(", ")}; ${m.how} on ${m.date}) ${m.statement.replace(/\s+/g, " ").trim()}`),
	];
}

function recentSolvedBlock(recentSolved: readonly RecentSolvedForPrompt[]): string[] {
	if (recentSolved.length === 0) return [];
	return [
		"",
		"RECENTLY SOLVED — the learner already solved the problems below cleanly on these skills. Vary the angle, function, or sub-skill (never repeat the same template with swapped numbers when the skill has broader scope):",
		...recentSolved.map((s) => `- (${s.skillNames.join(", ")}; ${s.date}) ${s.statement.replace(/\s+/g, " ").trim()}`),
	];
}

export function coursePromptSection(
	mode: CourseMode,
	courseTitle: string,
	skills: readonly SessionSkill[],
	retest = false,
	missed: readonly MissedForPrompt[] = [],
	recentSolved: readonly RecentSolvedForPrompt[] = [],
	/** The skill's vocabulary block (WP5, core/coverage-ledger.ts vocabularySection); absent or "" adds nothing. */
	vocabulary?: string,
	/** Class redesign phase 1: the session's target and its conditions, read by the depth, format and sources blocks
	 *  (each skill's depth and sources ride `skills`). */
	grounding: CourseSectionGrounding = {},
): string {
	const body: string[] = [];
	if (mode === "ask") {
		// Ask (2026-11-25): its doctrine is the editable prompts/ask/ fragments; the section only names the class.
		body.push(`This conversation belongs to the course "${courseTitle}". It is an Ask conversation: the learner's own questions about the class. Nothing here counts toward their progress.`);
	} else if (mode === "learn" && grounding.lecture?.walk && skills.length > 0) {
		// Lectures first (2026-12-11): "Study this lecture" walks the lecture's topics, each its own lesson and finish
		body.push(
			...walkLessonLines(courseTitle, skills, grounding.lecture),
			"",
			...weightBlock("learn", skills, true),
			"",
			...examModeBlock("learn", grounding),
			"",
			...walkGroundingLines(skills, grounding.conditions, grounding.target),
		);
	} else if (mode === "learn") {
		const skill = skills[0];
		body.push(
			`This lesson belongs to the course "${courseTitle}". Its goal is ONE skill from the course's skill map — the learner is done when they can do what its statement says:`,
			skill ? `  ${skill.name}: ${skill.statement}${tierTag(skill.tier)}` : "",
			"Any source material below is the course's curriculum: use its definitions, notation and terminology, and cite it — but this lesson's TARGET and SCOPE is this one skill, not the whole material.",
			"The session context lists the skill's prerequisites and their state, and the propositions from the learner's graph it rests on — probe from there.",
			"",
			...lectureBlock("learn", grounding.lecture),
			"",
			`OPENER: when the context lists prerequisite skills the learner has already learned, open the teaching (after the plan is approved, before the first step) with one or two SHORT questions on them, each posed with \`explain\` and type "recall" and \`skill\` set to that skill's id: a fresh case, written by the learner, no hint. They are retrieval practice on earlier skills, and a separate grader rates them when the lesson finishes, so a good answer strengthens that skill's memory and a miss brings its review forward. React to the answer briefly (what was right, the one thing missed) and go on; never turn an opener into a lesson. When the context lists no learned prerequisite, there is no opener.`,
			`FINISHING: a lesson ends with ONE final problem, posed with \`explain\` and type "final". Pose it when the plan is taught, or at once when the learner asks to finish. It is a fresh case ${skill?.depth ? "at the skill's REQUIRED DEPTH (below) and in the exam's format, at the level the class's exams ask" : "that takes the whole skill as its statement says, at the level the course's past exams ask when the sources hold any"}. It is unaided: give no hint, no method reminder and no partial answer in its lead, and none while it is open. Its statement may print what the past exams print for that kind of problem: reference formulas and the problem's own givens. It never prints a partial result, a method choice or a hint. Pace never removes it, but a faster pace makes it smaller.`,
			`After the answer, say what was right and wrong, then call \`${FINISH_LESSON_TOOL}\`. A separate grader rates the final problem. If it was not solved (or the learner did not know), the lesson is not finished: teach the gap, then pose a NEW final problem on a different case (never the one you just explained). Never pose a question after a finish that went through.`,
			"A finish that goes through logs the lesson and makes the skill learned at the grader's rating, which unlocks the skills that build on it; spaced practice and review make it known later.",
			"",
			...weightBlock("learn", skill ? [skill] : []),
			"",
			...examModeBlock("learn", grounding),
			"",
			...lessonGroundingLines(skill, grounding.conditions, grounding.target),
		);
	} else if (mode === "placement") {
		if (retest) {
			body.push(
				`This is a RETEST for the course "${courseTitle}": the learner took the course's placement test or studied before, and is back (for example before the exam). The session lists ONLY what is worth asking about: skills not learned yet, and skills learned earlier that are due for review or fading. Skills the learner still holds well are left out — never ask about one. Each skill's state says which kind it is.`,
				"A retest finds what the learner still has and what they have forgotten, so the rest of their time goes to the real gaps. The rules below are the placement test's rules, with one difference in how a miss is read: on a skill the learner had learned before, a wrong answer or \"I don't know\" is a LAPSE — its memory shortens and it comes back for review soon. On a skill never learned, a miss changes nothing, as in the first test.",
				"",
			);
		}
		const weightedCount = skills.filter((s) => (s.priority ?? 1) > 0).length;
		const targetCount = placementQuestionTarget(weightedCount || skills.length);
		body.push(
			`This is the PLACEMENT TEST for the course "${courseTitle}": find which of the course's skills the learner already has, so their studying starts at their real edge instead of the most basic skill. The session context lists every skill, prerequisites first, with its id, \`requires\` edges, and any exam weight.`,
			"",
			"- Ask with `recall` (open-ended, sketch/text + confidence) for calculation, derivation, circuit/code design, or worked-procedure skills, and `probe` (multiple-choice + confidence) for quick conceptual or discrimination skills. One question per turn, testing ONE skill — set `skill` to its id.",
			`- **Aim for about ${targetCount} questions** — the test narrows down from the top of the DAG, it does not cover every skill.`,
			"- **Top-down exam-weighted frontier first.** Always pick from the top-down frontier reported in the live placement status (highest exam weight `w=3/2/1` and most uncovered prerequisites first; `w=0` skills held last). A strong (`easy` or `good`) answer credits that skill and everything it requires — never re-ask an already-credited skill (the tool refuses it). After `hard` or `again`, step down to that skill's prerequisites.",
			"- **Judgment skills last.** Skills a sensible adult can answer by common sense (using AI, reflecting, judging code, choosing an application) come only after technical skills in their priority tier.",
			`- How a separate grader rates each answer (weighing the answer, any sketch read-back, and stated confidence as context): \`easy\` → known (40d) + prerequisites credited; \`good\` → learned, needs practice (12d) + prerequisites credited; \`hard\` → partial/shaky, learned without prerequisite credit; \`again\` → ${retest ? "a lapse on a skill learned before, not credited on one never learned (and blocks inferred credit)" : "not credited, and blocks inferred prerequisite credit"}. Nothing you write changes this — ask short, clean questions whose answer really shows the skill.`,
			"- **Short and clean (~1–2 min).** Difficulty comes from the concept or trap, never from calculation length. No datasheet/pinout or UI-menu memorization.",
			`- When every skill is tested or credited, end with a short summary — what is solid and where to start (only counts you actually observed). Then call \`${FINISH_SESSION_TOOL}\` and pose no further question.`,
			`- **Checkpoint (\`ask_user_question\`):** ask ONCE either at about ${targetCount} questions with weighted skills still remaining, OR as soon as all examined (\`w≥1\`) skills are covered and only \`w=0\` skills remain — state the exact remaining weighted and \`w=0\` counts from the live status. Continue → keep testing; Finish now → summarize the untested skills plainly as not tested, then call \`${FINISH_SESSION_TOOL}\`.`,
		);
	} else {
		body.push(`This practice session belongs to the course "${courseTitle}".`, "", ...lectureBlock(mode, grounding.lecture), "", TAGGING_LAW, "");
		if (mode === "practice") {
			body.push(`Work through the session's skills in the order listed (it is mixed on purpose, so that skills are practiced between one another): give each skill at least one problem before returning to any. When the arc is complete — or the learner says they are done — close in a few sentences and call \`${FINISH_SESSION_TOOL}\`.`);
		} else if (mode === "check") {
			const checked = skills[0];
			// CR1 review fix 9: a check may be on a skill never learned (the learner asked to check it without a lesson); the
			// cross-class wording only when the skill comes from another class
			const opening = checked?.fromOtherClass
				? "CONTEXT CHECK — the learner already has this skill from another course. This is a SHORT session, not a lesson: confirm the skill works for them in THIS course's context."
				: checked && !checked.learned
					? "SHORT CHECK — the learner has not learned this skill in this app yet and asked to check it without a lesson (they may know it already). This is a SHORT session, not a lesson: find out whether they can do it the way this course asks."
					: "SHORT CHECK — the learner has this skill already. This is a SHORT session, not a lesson: confirm it still works for them the way this course asks.";
			const pause = checked?.fromOtherClass
				? "- In the pause after it, explain briefly only what is different here — notation, conventions, pitfalls particular to this course. Never re-teach the skill."
				: "- In the pause after it, say briefly what was right and what was missing, in this course's notation and conventions. Never turn it into a lesson.";
			body.push(
				opening,
				"- Pose one problem (two at most) framed the way this course uses the skill: its material, notation, conventions and typical tasks.",
				pause,
				`- Once they have shown it, wrap up in two or three sentences, call \`${FINISH_SESSION_TOOL}\`, and pose nothing more. If a problem reveals a real gap, say so plainly and recommend a Learn session on the skill instead of stretching this one.`,
			);
		} else {
			// Astra review, finding 7: the order is the one the session was built in (weighted: heavier first, shaky ones
			// leading their weight; never "the first is the strong warm-up"), and a heavy skill's planned re-check is part of
			// the finish condition, apart from the optional retest after a taught problem
			const heavy = skills.filter((s) => s.tier === "heavy");
			const weighted = skills.some((s) => s.tier !== undefined && s.tier !== "unweighed");
			body.push(
				`This is a REVIEW session: the skills below were chosen because they need work (the weakest, one not practiced for a long time, and one the learner is strong on, for morale). They are listed in the order to test them: ${weighted ? "heavier on the exam first, the shaky ones leading their weight, mixed" : "mixed, the shaky ones first"}. Together they ARE the session; do not add skills or extra problems` +
					(heavy.length > 0 ? " (the one exception: the planned re-check each heavy skill gets under EXAM WEIGHT)." : "."),
				"Test every listed skill in the order listed with a fresh problem, a new surface and never a repeat. At difficulty Short that is one problem per skill; at a higher difficulty group the skills, in order, into problems of the size the difficulty section sets.",
				heavy.length > 0
					? `The session is done when (1) every skill has been tested AND (2) each heavy skill's planned re-check has been posed and answered (${heavy.map((s) => s.name).join(", ")}: a fresh exam-style variant, after the other skills). The re-checks are part of the session, not optional. Apart from them, at most one retest after a taught problem. Then wrap up in a few sentences and call \`${FINISH_SESSION_TOOL}\`.`
					: `When every skill has been tested (and at most one retest after a taught problem), wrap up in a few sentences and call \`${FINISH_SESSION_TOOL}\`.`,
			);
		}
		body.push("", ...weightBlock(mode, skills), "", ...examModeBlock(mode, grounding), "", ...practiceGroundingLines(skills, grounding.conditions, grounding.target));
	}
	if (mode === "practice" || mode === "review") body.push(...missedBlock(missed), ...recentSolvedBlock(recentSolved));
	if (vocabulary && mode !== "ask") body.push("", vocabulary);
	return `<course>\n${body.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n").trim()}\n</course>`;
}
