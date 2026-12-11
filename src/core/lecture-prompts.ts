/**
 * Lectures first (owner, 2026-12-11; core/lecture-progress.ts): what a course session is told about the LECTURE it is
 * filed under, a whole-lecture WALK ("Study this lecture"), each skill's exam WEIGHT, and EXAM MODE. PURE, browser-safe.
 * The course section (core/course-session.ts coursePromptSection) renders these blocks; every input is optional, and
 * absent data renders nothing (an older session, a class with no weights, no lecture).
 *
 * Owner rules: weight changes the ORDER and the number of REPS, never the depth (over-teach rather than under-teach);
 * everything comes from the class's files, so a lecture session reads the lecture's own files first and follows it.
 */

import type { CourseMode } from "./contracts/course.ts";
import type { CourseSectionGrounding, SessionLecture, SessionSkill } from "./course-session.ts";
import { LESSON_CHECK_TOOLS } from "./depth-prompts.ts";
import type { TopicStatus, WeightTier } from "./lecture-progress.ts";

/** The teacher's finish tool (core/course-session.ts FINISH_LESSON_TOOL; repeated here so this module has no value
 *  import of the section module that imports it). */
const FINISH_LESSON = "finish_lesson";

/** A tier as the prompt says it; "" for none (unweighed: say nothing). */
export const TIER_WORDS: Record<WeightTier, string> = {
	heavy: "heavy on the exam",
	medium: "medium on the exam",
	light: "light on the exam",
	not_examined: "not on the exams",
	unweighed: "",
};

/** " · heavy on the exam", or "" when the tier says nothing. */
export function tierTag(tier: WeightTier | undefined): string {
	const w = tier ? TIER_WORDS[tier] : "";
	return w ? ` · ${w}` : "";
}

const STATUS_WORDS: Record<TopicStatus, string> = { got: "got", shaky: "shaky", not_yet: "not yet" };

/** "Lecture 5: Diagonalization" (the label once, when the title already holds it, or the title is empty). */
export function lectureName(l: Pick<SessionLecture, "label" | "title">): string {
	const label = l.label.trim();
	const title = l.title.trim();
	if (!title) return label;
	if (!label || title.toLowerCase().includes(label.toLowerCase())) return title;
	return `${label}: ${title}`;
}

/** The description of `finish_lesson`'s optional `skillId` (S1 adds the field to the schema with this text). */
export const FINISH_LESSON_SKILL_ID_DESCRIPTION =
	"Only in a LECTURE WALK (a lesson that teaches several topics): the id of the ONE topic whose final problem was just answered, copied exactly from the course section's topic list. Required there; leave it out in a one-skill lesson.";

// ─── the lecture header ──────────────────────────────────────────────────────

/** The LECTURE block of any session filed under a lecture (every mode but placement and ask). */
export function lectureBlock(mode: CourseMode, lecture: SessionLecture | undefined): string[] {
	if (!lecture || mode === "placement" || mode === "ask") return [];
	const name = lectureName(lecture);
	const lines = [`LECTURE: this session is about ${name}${lecture.date ? ` (${lecture.date})` : ""}.`];
	if (lecture.topicsText?.trim()) lines.push(`The schedule lists its topics as: ${lecture.topicsText.replace(/\s+/g, " ").trim()}`);
	if (lecture.gone) {
		lines.push(`This lecture is no longer on the class's schedule (it was removed after this session started), so its files are not linked here: find it in the class's files (\`material_search\` for its topics, \`lecture_note_search\` for its notes); each topic's own SOURCES below still hold.`);
	} else if (lecture.files.length > 0) {
		lines.push("Its files (ids for `material_read`):", ...lecture.files.map((f) => `- ${f.id} "${f.name}"`));
	} else {
		lines.push("No files are linked to this lecture yet: find it in the class's files (`material_search` for its title and topics, `lecture_note_search` for its notes).");
	}
	const before = mode === "learn" ? "Before you teach the lecture's FIRST topic in this session" : "Before your first problem in this session";
	lines.push(
		`${before}, open the lecture's own files: \`material_read\` on them (or \`material_search\` in them), and \`lecture_note_search\` for this lecture's notes when you have it. Do it once, not per topic; each topic's own SOURCES below are read as well.`,
		mode === "learn"
			? `Follow the lecture: its order, its examples and its notation, so this session reads as that lecture taught well. Cite it where you use it ("as in ${lecture.label.trim() || name}, slide 12").`
			: `Pose the problems the way this lecture and the class's exams use its topics, in the lecture's notation, and cite the lecture in the pause when you explain ("as in ${lecture.label.trim() || name}, slide 12").`,
	);
	return lines;
}

// ─── the walk ────────────────────────────────────────────────────────────────

/** The walk's progress: the session skills finished in it, and the next one to teach (undefined when all are). */
export function walkProgress(skills: readonly Pick<SessionSkill, "id" | "name">[], lecture: SessionLecture): { done: Set<string>; next?: { id: string; name: string } } {
	const ids = new Set(skills.map((s) => s.id));
	const done = new Set((lecture.done ?? []).filter((id) => ids.has(id)));
	const next = skills.find((s) => !done.has(s.id));
	return { done, ...(next ? { next: { id: next.id, name: next.name } } : {}) };
}

/** What `finish_lesson` says after one topic of a walk went through (its result text; agent/tools/course.ts). Not the
 *  last topic: the tutor ticks progress, names the stop point and goes ON with the next topic (no wrap-up). The last one:
 *  the lecture recap, and nothing more. `nextId` (the next topic's skill id) is named so its own finish can copy it. */
export function walkTopicFinishedText(topic: string, done: number, total: number, next?: string, nextId?: string): string {
	if (!next || done >= total) {
		return `Logged: "${topic}" is finished and counts as learned. That was the walk's last topic (${total} of ${total} done): close with a short recap of the lecture and which topics to practise next, heaviest on the exam first (a heavy topic whose later re-check this walk did not reach gets it in Practice: say so in the recap), and pose no new question.`;
	}
	return `Logged: "${topic}" is finished and counts as learned (${done} of ${total} done). The walk is NOT over: do not wrap up the lecture. Say the progress in one line and offer the stop point (they can stop here and pick up at "${next}" next time by reopening this session), then go straight on with the next topic, "${next}"${nextId ? ` [${nextId}]` : ""}, unless they say they want to stop.`;
}

/** The body of a Learn session that walks a whole lecture (lecture.walk): the topics, the map, one topic at a time with
 *  its own final problem and finish, progress ticks, stop points, resume, and the end recap. */
export function walkLessonLines(courseTitle: string, skills: readonly SessionSkill[], lecture: SessionLecture): string[] {
	const name = lectureName(lecture);
	const { done, next } = walkProgress(skills, lecture);
	const total = skills.length;
	const lines: string[] = [
		`This session belongs to the course "${courseTitle}". It is a LECTURE WALK through ${name}: it teaches the lecture's topics one after another, in the lecture's order. Each topic is ONE skill from the course's skill map, done when the learner can do what its statement says. The topics this session teaches, in order:`,
		...skills.map((s, i) => `  ${i + 1}. [${s.id}] ${s.name}: ${s.statement}${tierTag(s.tier)}${done.has(s.id) ? " · FINISHED in this session" : ""}`),
		"Any source material below is the course's curriculum: use its definitions, notation and terminology, and cite it; each topic's TARGET and SCOPE is its own skill.",
		"The session context lists the topics' prerequisites and their state, and the propositions from the learner's graph they rest on: probe from there.",
		"",
		...lectureBlock("learn", lecture),
		"",
	];
	if (lecture.topics.length > 0) {
		lines.push(
			"THE LECTURE'S TOPICS (where the learner stands on each, as the class page shows it):",
			...lecture.topics.map((t) => `- ${t.name}: ${STATUS_WORDS[t.status]}${tierTag(t.tier)}`),
			"",
		);
	}
	const resumed = done.size > 0;
	lines.push("HOW THE WALK GOES:");
	if (!resumed) {
		lines.push(
			"- OPEN with a short map of the lecture, a few lines: its topics in order with where the learner stands on each (the list above), and which ones this session teaches.",
			`- OPENER: once, at the start of the walk: when the context lists prerequisite skills the learner has already learned, one or two SHORT questions on them, each posed with \`explain\` and type "recall" and \`skill\` set to that skill's id, as a one-skill lesson opens. React briefly and go on. No learned prerequisite listed: no opener.`,
		);
	}
	lines.push(
		`- Topics marked got are not in this session's list: when the walk reaches one in the lecture's order, give a one-line recap of it, or ONE quick check with ${LESSON_CHECK_TOOLS} when a later topic leans on it. Re-teach a got topic only when that check fails, and then only as far as the next topic needs.`,
		`- Teach the session's topics ONE AT A TIME, in the order listed. Each topic is a lesson of its own: when it starts, read its sources and plan it (\`plan_init\` for that topic); teach it at its REQUIRED DEPTH (below); end it with its OWN final problem and its own \`${FINISH_LESSON}\` call with \`skillId\` set to that topic's id. Never pose one final problem for two topics, and never start the next topic before this one's finish has gone through.`,
		`- FINISHING a topic: its final problem is posed with \`explain\` and type "final", a fresh case at that topic's REQUIRED DEPTH and in the exam's format, at the level the class's exams ask. It is unaided: no hint, no method reminder and no partial answer in its lead, and none while it is open. After the answer, say what was right and wrong, then call \`${FINISH_LESSON}\` with that topic's \`skillId\`. A separate grader rates it. If it was not solved (or the learner did not know), the topic is not finished: teach the gap, then pose a NEW final problem on a different case. A finish that goes through makes THAT topic learned, at the grader's rating.`,
		`- BETWEEN TOPICS: after a topic's finish goes through, one line of progress ("2 of ${total} done") and a natural stop point: they can stop here and pick up at the next topic next time, by reopening this session. Go on with the next topic when they want to.`,
		"- FINISH REQUESTED in a walk ([FINISH REQUESTED]): pose the final problem of the topic in progress at once, as the marker says; after its finish, stop at the stop point. The topics left wait for the next time this session is opened: do not start another.",
		"- END: when the last topic's finish has gone through, close with a short recap of the lecture (each topic in a line, in the lecture's order, the got ones included) and which topics to practise next, heaviest on the exam first. Then pose nothing more.",
	);
	if (resumed) {
		const finishedNames = skills.filter((s) => done.has(s.id)).map((s) => s.name);
		const open = "A question still open in the conversation, and the learner's answer to it, come first: answer or grade that before anything else.";
		lines.push(
			"",
			// every turn: where the walk stands and the open topic's id (its finish_lesson's skillId)
			next
				? `PROGRESS: ${done.size} of ${total} topics finished in this walk (${finishedNames.join(", ")}). The topic in progress is ${next.name} [${next.id}]: its final problem's finish takes \`skillId\` "${next.id}". No opener, no map, and no re-teaching of the finished topics.`
				: `PROGRESS: every topic of this walk is finished (${total} of ${total}). If the end recap has not been given, give it now; pose nothing more.`,
		);
		if (next && lecture.restarted) {
			// only when the learner comes back to the walk after a break (Astra review, finding 6)
			lines.push(`RESUMED after a break: the learner has just come back to this walk. ${open} Then open with a recap of two lines at most (where the walk stands and what the finished topics were), and go on with ${next.name}.`);
		} else if (next) {
			lines.push(`Carry on from where the conversation is (no recap: the learner is in the flow of the lesson). ${open}`);
		}
	}
	return lines;
}

// ─── weight ──────────────────────────────────────────────────────────────────

type RepsMode = "learn" | "walk" | "practice" | "review" | "check";

/** The rep rule per tier and mode. Light and not-examined topics are taught and asked in full at their depth; only the
 *  extra reps differ. */
const REPS: Record<Exclude<WeightTier, "unweighed">, Record<RepsMode, string>> = {
	heavy: {
		learn: `before the final problem, one more exam-style problem on a fresh variant, posed with ${LESSON_CHECK_TOOLS} at the level and in the format the exams set it, unaided first, so the final problem is not their first exam-style try.`,
		walk: `before its final problem, one more exam-style problem on a fresh variant, posed with ${LESSON_CHECK_TOOLS} at the level and in the format the exams set it, unaided first. Its later re-check: when another topic follows it in this walk, one short re-check of it (a fresh case, the lesson's check tool) while that next topic is taught, BEFORE the next topic's final problem; when it is the walk's LAST topic, no question after its finish: its re-check is left to Practice, and the end recap says so.`,
		practice: "at least two problems in the session, on fresh surfaces and exam-style; the second comes LATER, after other skills, as the re-check. When it is shaky, its first problem comes early.",
		review: "after its problem, one later re-check in this session once the other skills are tested: a fresh exam-style variant. This re-check is the one extra problem a review allows.",
		check: "use both problems the check allows, the second exam-style.",
	},
	medium: {
		learn: "the lesson as usual: its final problem is its exam-style problem.",
		walk: "as usual: its final problem is its exam-style problem.",
		practice: "the session's usual reps: at least one exam-style problem.",
		review: "its problem, as usual.",
		check: "as usual.",
	},
	light: {
		learn: "taught in full at its required depth like any topic, with its own final problem; no extra exam-style problem beyond that.",
		walk: "taught in full at its required depth like every topic, with its own final problem; no extra exam-style problem beyond that.",
		practice: "at least one real problem at its required depth; no extra reps beyond that.",
		review: "its problem, as usual.",
		check: "one problem.",
	},
	not_examined: {
		learn: "the exams do not ask it, and it is still taught in full at its required depth, with its own final problem; no extra problem beyond that.",
		walk: "the exams do not ask it, and it is still taught in full at its required depth like every topic, with its own final problem; no extra problem beyond that.",
		practice: "the exams do not ask it: at least one real problem at its required depth; no extra reps beyond that.",
		review: "its problem, as usual.",
		check: "one problem.",
	},
};

const TIER_ORDER: ReadonlyArray<Exclude<WeightTier, "unweighed">> = ["heavy", "medium", "light", "not_examined"];
const TIER_HEAD: Record<Exclude<WeightTier, "unweighed">, string> = { heavy: "HEAVY", medium: "MEDIUM", light: "LIGHT", not_examined: "NOT ON THE EXAMS" };

/** The EXAM WEIGHT block: each skill's tier and the reps it gets. Empty when no skill carries a tier that says something
 *  (an unweighed class says nothing about weight at all). */
export function weightBlock(mode: CourseMode, skills: readonly Pick<SessionSkill, "id" | "name" | "tier" | "status">[], walk = false): string[] {
	if (mode === "placement" || mode === "ask") return [];
	const weighed = skills.filter((s): s is typeof s & { tier: Exclude<WeightTier, "unweighed"> } => s.tier !== undefined && s.tier !== "unweighed");
	if (weighed.length === 0) return [];
	const reps: RepsMode = mode === "learn" ? (walk ? "walk" : "learn") : mode;
	const used = TIER_ORDER.filter((t) => weighed.some((s) => s.tier === t));
	return [
		`EXAM WEIGHT: how much each ${mode === "learn" ? "topic" : "skill"} counts on the class's exams. Weight changes the ORDER and the number of REPS only: every ${mode === "learn" ? "topic" : "skill"} is taught and asked at its required depth, whatever its weight.`,
		...weighed.map((s) => `- [${s.id}] ${s.name}: ${TIER_WORDS[s.tier]}${s.status ? ` (${STATUS_WORDS[s.status]})` : ""}`),
		"Reps by weight:",
		...used.map((t) => `- ${TIER_HEAD[t]}: ${REPS[t][reps]}`),
	];
}

// ─── exam mode ───────────────────────────────────────────────────────────────

const whenText = (days: number) => (days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`);

/** The EXAM MODE block: within EXAM_MODE_DAYS of the next dated test (grounding.examModeDaysLeft). Empty otherwise. */
export function examModeBlock(mode: CourseMode, grounding: CourseSectionGrounding): string[] {
	const days = grounding.examModeDaysLeft;
	if (typeof days !== "number" || !Number.isFinite(days) || mode === "placement" || mode === "ask") return [];
	const test = grounding.examModeTitle?.trim() || grounding.target?.trim() || "the next test";
	const d = Math.max(0, Math.round(days));
	const head = `EXAM MODE: ${test} is ${whenText(d)}. Say so once, early in the session, in one line; do not repeat it.`;
	if (mode === "learn") {
		return [
			head,
			`Write the worked examples and the final problem the way ${test} sets its problems: its format and its conditions (QUESTION FORMAT and EXAM CONDITIONS below). The depth stays the required depth.`,
		];
	}
	return [
		head,
		`Practise in ${test}'s format and under its conditions first (QUESTION FORMAT and EXAM CONDITIONS below): its kind of problems, its aids, the working it marks; the heaviest topics first, with their extra reps. The depth stays each skill's required depth.`,
	];
}
