/**
 * Lectures first, stream S2 (core/lecture-prompts.ts, core/course-session.ts): the course section tells a session the
 * lecture it is filed under, walks a whole lecture topic by topic, gives heavier topics more reps (never less depth), and
 * names the test in exam mode. Pure: no store, no model.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { courseFirstMessage, coursePromptSection, newCourseContextMessage, type CourseSectionGrounding, type SessionLecture, type SessionSkill } from "../src/core/course-session.ts";
import type { CourseMode } from "../src/core/contracts/course.ts";
import type { ResolvedDepth } from "../src/core/depth.ts";
import { lectureName, walkProgress, walkTopicFinishedText, weightBlock } from "../src/core/lecture-prompts.ts";

const sk = (id: string, extra: Partial<SessionSkill> = {}): SessionSkill => ({
	id,
	name: id.toUpperCase(),
	statement: `Do ${id}`,
	understanding: 0,
	learned: false,
	known: false,
	needsReview: false,
	...extra,
});
const apply: ResolvedDepth = { depth: "apply", source: "exams", from: "class" };
const recall: ResolvedDepth = { depth: "recall", source: "estimated", from: "default" };

const LECTURE: SessionLecture = {
	id: "lf_lecture_5",
	label: "Lecture 5",
	title: "Diagonalization",
	date: "2026-11-24",
	files: [{ id: "m_l5", name: "lecture05-slides.pdf" }],
	topics: [
		{ skillId: "sk_eig", name: "SK_EIG", status: "got", tier: "medium" },
		{ skillId: "sk_diag", name: "SK_DIAG", status: "not_yet", tier: "heavy" },
		{ skillId: "sk_pow", name: "SK_POW", status: "shaky", tier: "light" },
	],
	walk: false,
};
const walk: SessionLecture = { ...LECTURE, walk: true };
const WALK_SKILLS = [sk("sk_diag", { depth: apply, tier: "heavy", status: "not_yet" }), sk("sk_pow", { depth: recall, tier: "light", status: "shaky" })];
const WEIGHT_WORDS = /heavy on the exam|medium on the exam|light on the exam|EXAM WEIGHT|not on the exams/;

describe("the lecture header", () => {
	it("absent lecture: the section is exactly as before (no LECTURE, no weight, no exam mode)", () => {
		for (const mode of ["learn", "practice", "review", "check"] as CourseMode[]) {
			const text = coursePromptSection(mode, "Linear algebra", [sk("sk_a", { depth: apply })]);
			assert.doesNotMatch(text, /LECTURE|EXAM MODE|EXAM WEIGHT/, mode);
		}
	});
	it("a Learn session filed under a lecture names it, lists its files and reads them before the first topic", () => {
		const text = coursePromptSection("learn", "Linear algebra", [sk("sk_diag", { depth: apply })], false, [], [], undefined, { lecture: LECTURE });
		assert.match(text, /LECTURE: this session is about Lecture 5: Diagonalization \(2026-11-24\)\./);
		assert.match(text, /- m_l5 "lecture05-slides\.pdf"/);
		assert.match(text, /Before you teach the lecture's FIRST topic in this session, open the lecture's own files: `material_read`/);
		assert.match(text, /`lecture_note_search`/);
		assert.match(text, /Follow the lecture: its order, its examples and its notation/);
		assert.match(text, /"as in Lecture 5, slide 12"/);
		// a one-topic lesson keeps its own one-skill finish
		assert.match(text, /Its goal is ONE skill/);
		assert.doesNotMatch(text, /LECTURE WALK/);
	});
	it("a practice session under a lecture reads its files before the first problem", () => {
		const text = coursePromptSection("practice", "Linear algebra", [sk("sk_diag"), sk("sk_pow")], false, [], [], undefined, { lecture: LECTURE });
		assert.match(text, /LECTURE: this session is about Lecture 5: Diagonalization/);
		assert.match(text, /Before your first problem in this session, open the lecture's own files/);
	});
	it("a lecture with no files says to search for it; placement and ask never get the block", () => {
		const bare = { ...LECTURE, files: [] };
		assert.match(coursePromptSection("learn", "LA", [sk("a")], false, [], [], undefined, { lecture: bare }), /No files are linked to this lecture yet/);
		assert.doesNotMatch(coursePromptSection("placement", "LA", [sk("a")], false, [], [], undefined, { lecture: LECTURE }), /LECTURE:/);
		assert.doesNotMatch(coursePromptSection("ask", "LA", [], false, [], [], undefined, { lecture: LECTURE }), /LECTURE:/);
	});
	it("lectureName does not repeat a label the title already holds", () => {
		assert.equal(lectureName({ label: "Lecture 5", title: "Diagonalization" }), "Lecture 5: Diagonalization");
		assert.equal(lectureName({ label: "Lecture 5", title: "Lecture 5 – Diagonalization" }), "Lecture 5 – Diagonalization");
		assert.equal(lectureName({ label: "L5", title: "" }), "L5");
	});
});

describe("the lecture walk", () => {
	const section = (lecture: SessionLecture, extra: CourseSectionGrounding = {}) =>
		coursePromptSection("learn", "Linear algebra", WALK_SKILLS, false, [], [], undefined, { lecture, ...extra });

	it("a fresh walk: map, topics in order, one final problem and one finish_lesson with skillId per topic", () => {
		const text = section(walk);
		assert.match(text, /LECTURE WALK through Lecture 5: Diagonalization/);
		assert.doesNotMatch(text, /Its goal is ONE skill/);
		assert.ok(text.indexOf("1. [sk_diag]") < text.indexOf("2. [sk_pow]"), "topics in the session's order");
		assert.match(text, /OPEN with a short map of the lecture/);
		assert.match(text, /- SK_EIG: got · medium on the exam/);
		assert.match(text, /- SK_DIAG: not yet · heavy on the exam/);
		assert.match(text, /Topics marked got are not in this session's list: .*one-line recap .*ONE quick check/);
		assert.match(text, /Re-teach a got topic only when that check fails/);
		assert.match(text, /its OWN final problem and its own `finish_lesson` call with `skillId` set to that topic's id/);
		assert.match(text, /Never pose one final problem for two topics/);
		assert.match(text, /one line of progress \("2 of 2 done"\)/);
		assert.match(text, /natural stop point/);
		assert.match(text, /END: .*short recap of the lecture .*heaviest on the exam first/);
		assert.match(text, /OPENER: once, at the start of the walk/);
		assert.doesNotMatch(text, /RESUMED/);
	});
	it("each topic at its own depth (phase-1 lesson depth rules for each depth used)", () => {
		const text = section(walk);
		assert.match(text, /REQUIRED DEPTH per topic/);
		assert.match(text, /- \[sk_diag\] SK_DIAG: Apply \(from the class's exams\)/);
		assert.match(text, /- \[sk_pow\] SK_POW: Recall \(estimated\)/);
		assert.match(text, /APPLY: teach the class's method/);
		assert.match(text, /RECALL: the learner must state it from memory/);
		assert.match(text, /Some of these depths are estimates/);
		assert.match(text, /QUESTION FORMAT/);
	});
	it("a walk with a finished topic: progress and the next id every turn; the 2-line recap only on a restart (Astra review, finding 6)", () => {
		const text = section({ ...walk, done: ["sk_diag"] });
		assert.match(text, /PROGRESS: 1 of 2 topics finished in this walk \(SK_DIAG\)\. The topic in progress is SK_POW \[sk_pow\]: its final problem's finish takes `skillId` "sk_pow"/);
		assert.match(text, /no recap: the learner is in the flow of the lesson/);
		assert.match(text, /A question still open in the conversation, and the learner's answer to it, come first/);
		assert.doesNotMatch(text, /RESUMED/);
		assert.doesNotMatch(text, /recap of two lines/);
		assert.match(text, /1\. \[sk_diag\] .*FINISHED in this session/);
		assert.doesNotMatch(text, /OPEN with a short map/);
		assert.doesNotMatch(text, /OPENER: once/);
		const restarted = section({ ...walk, done: ["sk_diag"], restarted: true });
		assert.match(restarted, /RESUMED after a break: .*A question still open .* come first.*Then open with a recap of two lines at most.*go on with SK_POW/);
		assert.match(restarted, /PROGRESS: 1 of 2/);
		assert.doesNotMatch(restarted, /OPEN with a short map/);
	});
	it("a walk with every topic finished asks only for the end recap", () => {
		assert.match(section({ ...walk, done: ["sk_diag", "sk_pow"] }), /every topic of this walk is finished \(2 of 2\)/);
	});
	it("walkProgress ignores finished ids that are not session skills, and finds the next one in order", () => {
		const p = walkProgress(WALK_SKILLS, { ...walk, done: ["sk_eig", "sk_pow"] });
		assert.deepEqual([...p.done], ["sk_pow"]);
		assert.equal(p.next?.id, "sk_diag");
	});
	it("the topic-finished text ticks progress and offers the stop point; the last one asks for the recap", () => {
		assert.match(walkTopicFinishedText("SK_DIAG", 1, 2, "SK_POW"), /1 of 2 done.*stop here and pick up at "SK_POW"/);
		assert.match(walkTopicFinishedText("SK_POW", 2, 2), /walk's last topic \(2 of 2 done\).*recap of the lecture.*heaviest on the exam first/);
	});
	it("the walk's marker heading and first message", () => {
		const marker = newCourseContextMessage({ courseTitle: "LA", mode: "learn", skills: WALK_SKILLS, propositions: [], chains: [], walk: true });
		assert.match(String(marker.content), /The topics this lecture walk teaches, in order/);
		const one = newCourseContextMessage({ courseTitle: "LA", mode: "learn", skills: WALK_SKILLS.slice(0, 1), propositions: [], chains: [] });
		assert.match(String(one.content), /The skill this lesson teaches/);
		assert.equal(courseFirstMessage("learn", "LA", WALK_SKILLS, "en", false, "Lecture 5: Diagonalization"), "Walk me through Lecture 5: Diagonalization: SK_DIAG, SK_POW");
		assert.equal(courseFirstMessage("learn", "LA", WALK_SKILLS), "I want to learn to: Do sk_diag");
	});
});

describe("weight reps", () => {
	it("every mode lists the tier on each skill line and the rep rules for the tiers used", () => {
		const skills = [sk("sk_h", { tier: "heavy" }), sk("sk_m", { tier: "medium" }), sk("sk_l", { tier: "light" })];
		for (const mode of ["practice", "review", "check"] as CourseMode[]) {
			const text = coursePromptSection(mode, "LA", skills);
			assert.match(text, /EXAM WEIGHT/, mode);
			assert.match(text, /- \[sk_h\] SK_H: heavy on the exam/, mode);
			assert.match(text, /- \[sk_m\] SK_M: medium on the exam/, mode);
			assert.match(text, /- \[sk_l\] SK_L: light on the exam/, mode);
			assert.match(text, /HEAVY: /, mode);
		}
		assert.match(coursePromptSection("practice", "LA", skills), /HEAVY: at least two problems .*the second comes LATER, after other skills, as the re-check/);
		assert.match(coursePromptSection("review", "LA", skills), /HEAVY: after its problem, one later re-check/);
		assert.match(coursePromptSection("review", "LA", skills), /the one exception: the planned re-check each heavy skill gets under EXAM WEIGHT/);
	});
	it("a heavy lesson gets one more exam-style problem on a fresh variant; its skill line says the tier", () => {
		const text = coursePromptSection("learn", "LA", [sk("sk_h", { tier: "heavy", depth: apply })]);
		assert.match(text, /SK_H: Do sk_h · heavy on the exam/);
		assert.match(text, /HEAVY: before the final problem, one more exam-style problem on a fresh variant/);
	});
	it("a heavy walk topic gets a later re-check", () => {
		const text = coursePromptSection("learn", "LA", WALK_SKILLS, false, [], [], undefined, { lecture: walk });
		// Astra review, finding 5: the extra rep before the final problem; the later re-check during the next topic, and none
		// after the walk's last finish (left to Practice, said in the recap)
		assert.match(text, /HEAVY: before its final problem, one more exam-style problem.*while that next topic is taught, BEFORE the next topic's final problem; when it is the walk's LAST topic, no question after its finish: its re-check is left to Practice, and the end recap says so/);
		assert.match(text, /LIGHT: taught in full at its required depth/);
	});
	it("light (and not examined) wording never skips, shortens or shallows", () => {
		for (const mode of ["learn", "practice", "review", "check"] as CourseMode[]) {
			for (const tier of ["light", "not_examined"] as const) {
				const lines = weightBlock(mode, [sk("sk_l", { tier })]).join("\n");
				const rule = lines.split("\n").find((l) => /^- (LIGHT|NOT ON THE EXAMS):/.test(l)) ?? "";
				assert.ok(rule, `${mode}/${tier} has a rule`);
				assert.doesNotMatch(rule, /\bskip|shorten|shorter|shallow|briefly|less deep|lower depth|only a recap/i, `${mode}/${tier}: ${rule}`);
			}
		}
		const lightLearn = weightBlock("learn", [sk("sk_l", { tier: "light" })]).join("\n");
		assert.match(lightLearn, /taught in full at its required depth/);
		assert.match(weightBlock("practice", [sk("sk_l", { tier: "light" })]).join("\n"), /at least one real problem at its required depth/);
		assert.match(lightLearn, /Weight changes the ORDER and the number of REPS only: every topic is taught and asked at its required depth/);
	});
	it("an unweighed class (no tier, or 'unweighed') renders no weight words", () => {
		for (const mode of ["learn", "practice", "review", "check"] as CourseMode[]) {
			for (const skills of [[sk("a"), sk("b")], [sk("a", { tier: "unweighed" }), sk("b", { tier: "unweighed" })]]) {
				const text = coursePromptSection(mode, "LA", skills);
				assert.doesNotMatch(text, WEIGHT_WORDS, mode);
			}
		}
		const unweighedWalk = coursePromptSection("learn", "LA", [sk("a"), sk("b")], false, [], [], undefined, {
			lecture: { ...walk, topics: [{ skillId: "a", name: "A", status: "not_yet", tier: "unweighed" }, { skillId: "b", name: "B", status: "not_yet" }] },
		});
		assert.doesNotMatch(unweighedWalk, WEIGHT_WORDS);
	});
	it("placement keeps its own weight line and gets no EXAM WEIGHT block", () => {
		assert.doesNotMatch(coursePromptSection("placement", "LA", [sk("a", { tier: "heavy", priority: 3 })]), /EXAM WEIGHT/);
	});
});

describe("exam mode", () => {
	it("names the test and days left once, and practises in its format and conditions first", () => {
		const text = coursePromptSection("practice", "LA", [sk("a", { tier: "heavy" })], false, [], [], undefined, { examModeDaysLeft: 9, examModeTitle: "Midterm", target: "Midterm" });
		assert.match(text, /EXAM MODE: Midterm is in 9 days\. Say so once, early in the session, in one line; do not repeat it\./);
		assert.match(text, /Practise in Midterm's format and under its conditions first/);
		assert.match(text, /The depth stays each skill's required depth/);
	});
	it("a lesson writes its examples and final problem in the test's format; the target names it when no title", () => {
		const text = coursePromptSection("learn", "LA", [sk("a")], false, [], [], undefined, { examModeDaysLeft: 1, target: "Quiz 3" });
		assert.match(text, /EXAM MODE: Quiz 3 is tomorrow\./);
		assert.match(text, /the final problem the way Quiz 3 sets its problems/);
		assert.match(coursePromptSection("learn", "LA", [sk("a")], false, [], [], undefined, { examModeDaysLeft: 0 }), /EXAM MODE: the next test is today\./);
	});
	it("absent: nothing", () => {
		assert.doesNotMatch(coursePromptSection("practice", "LA", [sk("a")], false, [], [], undefined, { target: "Midterm" }), /EXAM MODE/);
	});
});

describe("the base prompts and the finish tool know the walk and the reps", () => {
	const read = (p: string) => fs.readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
	it("the teacher's planning follows the lecture and plans each walk topic", () => {
		assert.match(read("agent/prompts/teacher/10-planning.md"), /In a LECTURE WALK each topic is a lesson of its own/);
	});
	it("short sessions: heavy reps are planned, not the one retest; light still gets a real problem", () => {
		const text = read("agent/prompts/practice/30-short-sessions.md");
		assert.match(text, /these are planned reps, not the retest above/);
		assert.match(text, /A light skill still gets at least one real problem at its required depth/);
	});
	it("finish_lesson's description: once per topic with skillId in a walk", () => {
		assert.match(read("agent/tools/course.ts"), /In a LECTURE WALK .*call it once per topic, each time with `skillId`/);
	});
});
