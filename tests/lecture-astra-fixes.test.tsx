/**
 * Lectures first: the fixes for the GPT Astra review of the integrated package (council/reviews/lec-review-astra.md,
 * 13 findings) and the manager's notes on the r21 shots, one regression test per finding, plus the depth ruling (one
 * rule for what a session teaches and what a topic's status measures). Deterministic: LH_DATA_DIR isolates; no model.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lecture-astra-fixes-"));
process.env.LH_DATA_DIR = TMP_DATA;

const session = await import("../src/core/course-session.ts");
const LP = await import("../src/core/lecture-progress.ts");
const prompts = await import("../src/core/lecture-prompts.ts");
const { resolveDepth } = await import("../src/core/depth.ts");
const { addDays, todayIn } = await import("../src/core/assessments.ts");
const courses = await import("../src/server/courses.ts");
const lectures = await import("../src/server/lectures.ts");
const assess = await import("../src/server/assessments.ts");
const changes = await import("../src/server/class-changes.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { classFactsTools } = await import("../src/agent/tools/class-facts.ts");
const { LEDGER_FILES } = await import("../config.ts");
const T = await import("../components/lecture-timeline.tsx");
const { ExamPlanSection } = await import("../components/exam-plan.tsx");
const today = await import("../components/today-page.tsx");
const { todayItemCount } = await import("../components/today-section.tsx");
const { finishLabels, LessonFinishedLine } = await import("../components/lesson-finish.tsx");

import type { LhMessage } from "../src/core/native-messages.ts";
import type { ChatCourseLink, CourseView } from "../src/core/contracts.ts";
import type { LhViewMessage } from "../src/core/index.ts";
import type { LecturesProgressView, SessionInput, TopicInput } from "../src/core/lecture-progress.ts";
import type { SessionSkill } from "../src/core/course-session.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

const inDays = (n: number) => addDays(todayIn(Date.now()), n);
const STAMPS = { api: "faux", provider: "test", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse" };
let t = Date.now() - 10 * 60 * 60_000;
const tick = (ms = 1) => (t += ms);
const assistant = (content: unknown[], at = tick()): LhMessage => ({ id: `m${at}`, role: "assistant", content, ...STAMPS, timestamp: at }) as unknown as LhMessage;
const userSays = (text: string, at = tick()): LhMessage => ({ id: `u${at}`, role: "user", content: [{ type: "text", text }], timestamp: at }) as unknown as LhMessage;
const result = (toolCallId: string, toolName: string, details: unknown = null): LhMessage =>
	({ id: `r${tick()}`, role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "ok" }], details, isError: false, timestamp: t }) as unknown as LhMessage;
const topicFinish = (id: string, skillId: string, walkSkills: string[]): LhMessage[] => [
	assistant([{ type: "toolCall", id, name: "finish_lesson", arguments: { summary: `Did ${skillId}`, skillId } }]),
	result(id, "finish_lesson", { skillId, walkSkills, grades: [{ skill: skillId, grade: "good" }], depths: { [skillId]: "apply" } }),
];
const append = (chatId: string, msgs: LhMessage[]) => chatStore.saveMessages(chatId, [...chatStore.getChat(chatId)!.messages, ...msgs]);
const linkOf = (chatId: string) => chatStore.getChat(chatId)!.course as ChatCourseLink;

function reset() {
	assess.setAssessmentFinderForTests(null);
	lectures.setLectureLinkerForTests(null);
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	fs.rmSync(LEDGER_FILES.skills, { force: true });
	fs.rmSync(LEDGER_FILES.nodes, { force: true });
	courses.clearCourseEvidenceCache();
}

function classOf(skills: Array<{ name: string; requires?: string[] }>): { courseId: string; id: Record<string, string> } {
	const course = courseStore.createCourse("Linear algebra");
	const key = (name: string) => `k_${name}`;
	courseStore.updateCourse(course.id, {
		status: "draft",
		draft: { createdAt: "t", summary: "s", skills: skills.map((s) => ({ key: key(s.name), name: s.name, statement: `Do ${s.name}`, requires: (s.requires ?? []).map(key), restsOn: [] })) },
	});
	const approved = courses.approveCourse(course.id);
	assert.ok(approved.ok);
	const view = courses.courseView(course.id)!;
	return { courseId: course.id, id: Object.fromEntries(view.skills.map((s) => [s.name, s.id])) };
}

/** Lecture 5 (a week ago) teaches A, B, C; Lecture 6 (in a week) teaches D. B weighs 3. */
function lectureClass() {
	const { courseId, id } = classOf([{ name: "A" }, { name: "B" }, { name: "C" }, { name: "D" }]);
	const [a, b, c, d] = [id.A!, id.B!, id.C!, id.D!];
	assert.ok(lectures.createLecture(courseId, { n: 5, title: "Diagonalization", date: inDays(-7), skillIds: [a, b, c] }).ok);
	assert.ok(lectures.createLecture(courseId, { n: 6, title: "Spectral theorem", date: inDays(7), skillIds: [d] }).ok);
	const [l5, l6] = courses.courseView(courseId)!.lecturesProgress!.lectures.map((l) => l.lectureId) as [string, string];
	courses.setCourseSkillWeights(courseId, { [b]: 3 });
	return { courseId, a, b, c, d, l5, l6 };
}
const walkOf = (courseId: string, lectureId: string) => courses.createCourseSession(courseId, "learn", undefined, undefined, undefined, false, undefined, { lectureId, lectureWalk: true });

/** A pure timeline: Lecture 1 (a: got, b: shaky short of its depth, c: shaky at depth but due), no weights. */
function pureProgress(sessions: SessionInput[] = []): LecturesProgressView {
	const topics: TopicInput[] = [
		{ id: "a", name: "A", learned: true, needsReview: false, depthShown: "apply", depthNeeded: "apply" },
		{ id: "b", name: "B", learned: true, needsReview: false, depthShown: "recall", depthNeeded: "derive", weight: 3 },
		{ id: "c", name: "C", learned: true, needsReview: true, depthShown: "apply", depthNeeded: "apply" },
	];
	return LP.lectureProgress({ lectures: [{ id: "l1", n: 1, title: "Vectors", date: "2026-12-01", topics: "", skillIds: ["a", "b", "c"], materialIds: [] } as never], position: null, topics, classHasWeights: true, sessions });
}
const focusOf = (progress: LecturesProgressView, over: Partial<Parameters<typeof LP.studyFocus>[0]> = {}) =>
	LP.studyFocus({ progress, classHasWeights: true, skills: [], startable: new Set(), ...over });

describe("finding 1 + note 1: one walk action, Resume opens the walk's own chat", () => {
	beforeEach(reset);

	it("Continue resumes an unfinished walk on the recommended lecture; Study only when there is none", () => {
		const walk: SessionInput = { id: "w1", title: "Lecture 1: Vectors", mode: "learn", updatedAt: "2026-12-10T10:00:00Z", lectureId: "l1", lectureWalk: true, skillIds: ["b", "c"] };
		const resumed = focusOf(pureProgress([walk])).continue;
		assert.deepEqual(resumed, { kind: "lecture", lectureId: "l1", label: "Lecture 1", skillId: "b", action: "resume", chatId: "w1", text: "Resume Lecture 1: Vectors" });
		const fresh = focusOf(pureProgress([{ ...walk, finished: true }])).continue;
		assert.equal(fresh?.kind === "lecture" ? fresh.action : undefined, "study");
	});

	it("the Continue button opens the chat (no second walk is posted); the lecture row offers Resume INSTEAD of Study", () => {
		const posted: unknown[] = [];
		const opened: string[] = [];
		const acts = T.lectureStarts((mode, opts) => posted.push([mode, opts]), false, { from: "focus", openChat: (id) => opened.push(id) });
		acts.continue({ kind: "lecture", lectureId: "l1", label: "Lecture 1", action: "resume", chatId: "w1", text: "Resume Lecture 1" });
		assert.deepEqual([posted, opened], [[], ["w1"]]);
		acts.continue({ kind: "lecture", lectureId: "l1", label: "Lecture 1", action: "study", text: "Study Lecture 1" });
		assert.deepEqual(posted, [["learn", { lectureId: "l1", lectureWalk: true, from: "focus" }]]);
		const sessions: CourseView["sessions"] = [{ id: "w1", title: "Lecture 1: Vectors", mode: "learn", updatedAt: "2026-12-10T10:00:00Z", lectureId: "l1", lectureWalk: true, finished: false, skillIds: ["b", "c"] }];
		const view = LP.compactLecturesProgress(pureProgress(sessions as SessionInput[]));
		const html = renderToStaticMarkup(<T.LectureTimeline courseId="c1" view={view} sessions={sessions} skipped={new Set()} actions={{ busy: false, topic: () => {}, studyLecture: () => {}, practiceLecture: () => {} }} />);
		assert.match(html, /data-testid="lecture-resume-l1"[^>]*>Resume the walk</);
		assert.doesNotMatch(html, /data-testid="lecture-study-l1"/, "no parallel walk from the UI");
		const focus = focusOf(pureProgress(sessions as SessionInput[]));
		const hero = renderToStaticMarkup(<T.FocusBlock focus={focus} lectures={view.lectures} busy={false} onContinue={() => {}} />);
		assert.match(hero, /Resume Lecture 1: Vectors/);
		assert.match(hero, /data-action="resume"[^>]*>Resume</);
	});

	it("on the real server, Continue names the open walk's chat", () => {
		const { courseId, l5 } = lectureClass();
		const w = walkOf(courseId, l5);
		assert.ok(w.ok);
		const c = courses.courseView(courseId)!.studyFocus!.continue;
		assert.equal(c?.kind, "lecture");
		assert.deepEqual(c?.kind === "lecture" ? [c.action, c.chatId] : [], ["resume", w.value.id]);
	});
});

describe("finding 2 + notes 3, 4: one recommendation for the class page, Today and Learn today", () => {
	beforeEach(reset);

	it("Continue's label says what it does, matching the row's button: Relearn (short of depth), Practice (due), Learn (new)", () => {
		const p = pureProgress();
		const exam = (skillIds: string[]) => focusOf(p, { next: { id: "q", title: "Quiz", date: "2026-12-12", skillIds }, daysLeft: 2 }).continue;
		assert.deepEqual(exam(["b"]), { kind: "skill", skillId: "b", name: "B", lectureId: "l1", action: "relearn", tier: "heavy", text: "Relearn B" });
		assert.deepEqual(exam(["c"]), { kind: "skill", skillId: "c", name: "C", lectureId: "l1", action: "practice", tier: "light", text: "Practice C" });
		// Practice C starts a practice session filed under the lecture (the row's Practice), not a Learn
		const posted: unknown[] = [];
		T.lectureStarts((mode, opts) => posted.push([mode, opts]), false).continue(exam(["c"]));
		assert.deepEqual(posted, [["practice", { skillId: "c", lectureId: "l1" }]]);
	});

	it("Today carries the class page's Continue (same words, same action) and lists the next NEW topics after it, each with its lecture", () => {
		const { courseId, d, l6 } = lectureClass();
		assess.createAssessment(courseId, { kind: "midterm", title: "Midterm", date: inDays(5), skillIds: [d] });
		const view = courses.courseView(courseId)!;
		const c = view.studyFocus!.continue!;
		const entry = courses.todayCourses().find((x) => x.courseId === courseId)!;
		assert.equal(entry.focus?.text, c.text);
		assert.equal(entry.focus?.action, c.action);
		assert.deepEqual([entry.focus?.skillId, entry.focus?.lectureId], [d, l6]);
		assert.ok(!entry.lessons.some((l) => l.skillId === d), "the recommendation is not repeated as a new topic");
		for (const l of entry.lessons) assert.ok(l.lectureId, `${l.name} is filed under its lecture`);
		// the Today page's hero is that recommendation
		assert.deepEqual(today.todayHero([entry]), { courseId, kind: "focus" });
		assert.equal(todayItemCount([entry]), (entry.reviewDue > 0 ? 1 : 0) + 1 + entry.lessons.length);
		assert.deepEqual(today.focusTarget(courseId, { text: "Resume L5", action: "resume", lectureId: "l5", chatId: "w1" }), { href: "/chat/w1" });
		assert.deepEqual(today.focusTarget(courseId, { text: "Practice C", action: "practice", skillId: "c", lectureId: "l5" }), { practice: { mode: "practice", skillId: "c", lectureId: "l5" } });
		assert.deepEqual(today.focusTarget(courseId, { text: "Learn D", action: "learn", skillId: d, lectureId: l6 }), { href: `/course/${courseId}?learn=${d}&lecture=${l6}` });
	});

	it("the class page's Next up card is compact: no Learn today in it; Next new topics sit below the timeline, without Continue's topic", () => {
		const props = { courseId: "c1", plan: { skillsLeft: 3, reviewDue: 1, reviewBatch: 1, lessons: ["sk_a", "sk_b"] }, names: new Map([["sk_a", "A"], ["sk_b", "B"]]), weightOf: () => 1, readiness: null, nextUp: [], learningCount: 2, hasWeights: false, weighing: false, canWeigh: true, busy: false, onStart: () => {}, onChanged: () => {} };
		const html = renderToStaticMarkup(<ExamPlanSection {...props} focusCard={<div data-testid="focus-here" />} focusSkillId="sk_a" afterNextUp={<div data-testid="timeline-here" />} />);
		const card = html.slice(html.indexOf('data-testid="course-next-up"'), html.indexOf('data-testid="timeline-here"'));
		assert.match(card, /focus-here/);
		assert.match(card, /course-today-review/, "the review stays in the card");
		assert.doesNotMatch(card, /Learn today|Next new topics|course-next-practice/);
		const below = html.slice(html.indexOf('data-testid="timeline-here"'));
		assert.match(below, /data-testid="course-more-to-do"[^]*Next new topics[^]*course-today-lesson-sk_b/);
		assert.doesNotMatch(below, /course-today-lesson-sk_a/);
		assert.match(below, /course-next-practice/);
	});

	it("a topic a lecture teaches starts under that lecture from any row (topicLectures: its earliest lecture)", () => {
		const view = { lectures: [{ lectureId: "l1", topics: [{ skillId: "a" }] }, { lectureId: "l2", topics: [{ skillId: "a" }, { skillId: "b" }] }] } as unknown as LecturesProgressView;
		assert.deepEqual([...T.topicLectures(view)], [["a", "l1"], ["b", "l2"]]);
		assert.equal(T.topicLectures(undefined).size, 0);
	});
});

describe("finding 3: a walk's propositions belong to the topic of their source turn", () => {
	beforeEach(reset);

	it("walkTopicByMessage: the topic in progress at each message; after the last finish, nothing", () => {
		const link = { skillIds: ["a", "b"], lectureWalk: true };
		const m1 = assistant([{ type: "text", text: "Teaching A" }]);
		const fa = topicFinish("fa", "a", ["a", "b"]);
		const m2 = assistant([{ type: "text", text: "Teaching B" }]);
		const fb = topicFinish("fb", "b", ["a", "b"]);
		const m3 = assistant([{ type: "text", text: "Recap" }]);
		const map = session.walkTopicByMessage([m1, ...fa, m2, ...fb, m3], link);
		assert.equal(map.get(m1.id), "a");
		assert.equal(map.get(fa[0]!.id), "a", "the message holding A's finish is about A");
		assert.equal(map.get(m2.id), "b");
		assert.equal(map.get(m3.id), undefined, "after the walk: unknowable");
		assert.equal(session.walkTopicByMessage([m1], { skillIds: ["a"] }).size, 0, "not a walk");
	});

	it("a proposition extracted while A was taught is A's, never B's; one whose turn is unknown is linked to no walk topic", () => {
		const { courseId, a, b, l5 } = lectureClass();
		const w = walkOf(courseId, l5);
		assert.ok(w.ok);
		const [ta, tb, tc] = linkOf(w.value.id).skillIds as [string, string, string];
		assert.deepEqual([ta, tb], [a, b]);
		const aTurn = assistant([{ type: "text", text: "A works like this" }]);
		append(w.value.id, [aTurn, ...topicFinish("fa", a, [a, b, tc])]);
		graphStore.appendNode({ id: "n_a", name: "About A", statement: "A holds", aliases: [], createdAt: "2026-12-01T00:00:00Z", provenance: [{ chatId: w.value.id, messageId: aTurn.id }] });
		graphStore.appendNode({ id: "n_x", name: "Unknown turn", statement: "X holds", aliases: [], createdAt: "2026-12-01T00:00:00Z", provenance: [{ chatId: w.value.id, messageId: "m_gone" }] });
		courses.clearCourseEvidenceCache();
		const skills = courses.courseView(courseId)!.skills;
		const props = (id: string) => skills.find((s) => s.id === id)!.propositions.map((p) => p.id);
		assert.deepEqual(props(a), ["n_a"]);
		assert.deepEqual(props(b), [], "B was not taught when n_a was extracted");
		assert.ok(!props(tc).includes("n_x"));
	});
});

describe("finding 4: a walk whose lecture is gone keeps its protocol from the session", () => {
	beforeEach(reset);

	it("finish A, remove the lecture, reopen: still a walk on B, with B's id; the section says the lecture left the schedule", () => {
		const { courseId, a, b, l5 } = lectureClass();
		const w = walkOf(courseId, l5);
		assert.ok(w.ok);
		const ids = linkOf(w.value.id).skillIds;
		append(w.value.id, topicFinish("fa", a, ids));
		assert.ok(lectures.deleteLecture(courseId, l5).ok);
		const turn = courses.courseForTurn(w.value.id)!;
		const lec = turn.sectionData!.grounding.lecture!;
		assert.deepEqual([lec.walk, lec.gone, lec.done], [true, true, [a]]);
		assert.match(turn.section, /LECTURE WALK/);
		assert.match(turn.section, new RegExp(`The topic in progress is B \\[${b}\\]`));
		assert.match(turn.section, /no longer on the class's schedule/);
		assert.doesNotMatch(turn.section, /This lesson belongs to the course/, "not the one-skill Learn branch");
	});
});

describe("finding 5: a heavy last topic needs no question after the walk closes", () => {
	it("heavy walk rule: the extra rep before the final problem; the re-check during the next topic, or left to Practice after the last", () => {
		const skills: SessionSkill[] = [
			{ id: "a", name: "A", statement: "Do a", learned: false, known: false, understanding: 0, needsReview: false, tier: "heavy" } as SessionSkill,
			{ id: "b", name: "B", statement: "Do b", learned: false, known: false, understanding: 0, needsReview: false, tier: "light" } as SessionSkill,
		];
		const rule = prompts.weightBlock("learn", skills, true).find((l) => l.startsWith("- HEAVY:"))!;
		assert.match(rule, /before its final problem, one more exam-style problem/);
		assert.match(rule, /BEFORE the next topic's final problem/);
		assert.match(rule, /LAST topic, no question after its finish: its re-check is left to Practice/);
		assert.doesNotMatch(rule, /before the end recap/);
		assert.match(prompts.walkTopicFinishedText("A", 2, 2), /re-check this walk did not reach gets it in Practice.*pose no new question/);
		const light = prompts.weightBlock("learn", skills, true).find((l) => l.startsWith("- LIGHT:"))!;
		assert.match(light, /taught in full at its required depth.*with its own final problem/);
	});
});

describe("finding 6: the resume recap only on an actual restart", () => {
	beforeEach(reset);

	it("walkRestarted: the learner's message long after the tutor's last one; not a reply in the flow, not the tutor's own turn", () => {
		const base = 1_000_000_000;
		const tutor = assistant([{ type: "text", text: "Next, B." }], base);
		assert.equal(session.walkRestarted([tutor, userSays("ok", base + 60_000)]), false);
		assert.equal(session.walkRestarted([tutor, userSays("back", base + session.WALK_RESTART_GAP_MS + 1)]), true);
		assert.equal(session.walkRestarted([userSays("hi", base)]), false, "first turn: nothing to restart");
		assert.equal(session.walkRestarted([userSays("back", base), tutor]), false);
	});

	it("in a walk with A finished: a quick answer keeps progress and B's id, no recap; coming back 31 minutes later asks for it", () => {
		const { courseId, a, b, l5 } = lectureClass();
		const w = walkOf(courseId, l5);
		assert.ok(w.ok);
		append(w.value.id, topicFinish("fa", a, linkOf(w.value.id).skillIds));
		append(w.value.id, [assistant([{ type: "text", text: "Now B: here is a worked example. What is the first step?" }], tick())]);
		append(w.value.id, [userSays("Find the eigenvalues", tick(30_000))]);
		const flow = courses.courseForTurn(w.value.id)!.section;
		assert.match(flow, new RegExp(`PROGRESS: 1 of 3 topics finished.*\\[${b}\\]`));
		assert.match(flow, /A question still open in the conversation, and the learner's answer to it, come first/);
		assert.doesNotMatch(flow, /RESUMED|recap of two lines/);
		append(w.value.id, [assistant([{ type: "text", text: "Right. Next step?" }], tick())]);
		append(w.value.id, [userSays("I'm back", tick(31 * 60_000))]);
		const back = courses.courseForTurn(w.value.id)!;
		assert.equal(back.sectionData!.grounding.lecture!.restarted, true);
		assert.match(back.section, /RESUMED after a break: .*recap of two lines at most/);
	});
});

describe("finding 7: a weighted review describes its real order and its full finish condition", () => {
	it("no claim that the first skill is the strong warm-up; heavy re-checks are part of the finish, apart from the optional retest", () => {
		const sk = (id: string, tier?: "heavy" | "light") => ({ id, name: id.toUpperCase(), statement: `Do ${id}`, learned: true, known: false, understanding: 4, needsReview: true, ...(tier ? { tier } : {}) }) as SessionSkill;
		const text = session.coursePromptSection("review", "LA", [sk("h", "heavy"), sk("l", "light")]);
		assert.doesNotMatch(text, /the first is one the learner is strong on/);
		assert.match(text, /listed in the order to test them: heavier on the exam first, the shaky ones leading their weight/);
		assert.match(text, /done when \(1\) every skill has been tested AND \(2\) each heavy skill's planned re-check has been posed and answered \(H:/);
		assert.match(text, /not optional\. Apart from them, at most one retest after a taught problem/);
		const plain = session.coursePromptSection("review", "LA", [sk("x"), sk("y")]);
		assert.match(plain, /mixed, the shaky ones first/);
		assert.match(plain, /When every skill has been tested \(and at most one retest after a taught problem\)/);
	});
});

describe("finding 8: Short question names the class page's action from studyFocus only", () => {
	beforeEach(reset);

	it("the overview's action line is the page's Continue, in its words; the standing gap is a readiness fact", async () => {
		const { courseId, d } = lectureClass();
		assess.createAssessment(courseId, { kind: "midterm", title: "Midterm", date: inDays(5), skillIds: [d] });
		const cont = courses.courseView(courseId)!.studyFocus!.continue!;
		const ask = courses.createCourseSession(courseId, "ask");
		assert.ok(ask.ok);
		const tools = classFactsTools(changes.classFactsPort(ask.value.id)!);
		const out = (await tools.class_overview!.execute("o1", {} as never, undefined)) as { content: Array<{ text: string }> };
		const text = out.content[0]!.text;
		assert.match(text, new RegExp(`The class page's Continue \\(its one primary action\\): ${cont.text}\\.`));
		assert.doesNotMatch(text, /the class page's Start begins it/);
		assert.match(text, /Sessions: |No session on it yet/, "the lectures' sessions still read (ids resolved)");
	});
});

describe("finding 9: the mode line claims only what the data holds", () => {
	it("an unweighed exam mode says topics on it first; an unmapped imminent test is named beside the lecture order", () => {
		assert.equal(T.modeLine({ mode: "exam", assessmentTitle: "Quiz 3", daysLeft: 4, weighed: false }), "Quiz 3 in 4 days: topics on it first");
		assert.equal(T.modeLine({ mode: "exam", assessmentTitle: "Quiz 3", daysLeft: 4, weighed: true }), "Quiz 3 in 4 days: heaviest gaps first");
		assert.equal(T.modeLine({ mode: "lectures", weighed: true, unmappedTest: { assessmentId: "m", title: "Midterm", daysLeft: 9 } }), "Following the lectures · Midterm in 9 days, but what it covers is not mapped yet");
	});

	it("Today keeps an explicit Light and shows nothing for an unweighed default", () => {
		assert.equal(today.lessonTier({ weight: 1, tier: "light" }), "light");
		assert.equal(today.lessonTier({ weight: 1, tier: "unweighed" }), undefined);
		assert.equal(today.lessonTier({ weight: 1 }), undefined, "an older server: as before");
		assert.equal(today.lessonTier({ weight: 3 }), "heavy");
	});

	it("Short question does not call gaps heaviest in a class without weights", async () => {
		reset();
		const { courseId } = classOf([{ name: "P" }, { name: "Q" }]);
		assert.ok(lectures.createLecture(courseId, { n: 1, title: "Intro", date: inDays(-3), skillIds: Object.values(courses.courseView(courseId)!.skills.map((s) => s.id)) }).ok);
		const ask = courses.createCourseSession(courseId, "ask");
		assert.ok(ask.ok);
		const out = (await classFactsTools(changes.classFactsPort(ask.value.id)!).class_overview!.execute("o1", {} as never, undefined)) as { content: Array<{ text: string }> };
		assert.match(out.content[0]!.text, /Gaps \(no exam weights yet, so in lecture order\):/);
		assert.doesNotMatch(out.content[0]!.text, /Heaviest gaps/);
	});
});

describe("finding 10: a failed start shows in the section it came from", () => {
	it("startErrorFor routes by origin; without the timeline its errors show at the gaps", () => {
		const err = { from: "gaps" as const, message: "Nothing in Lecture 2 is learned yet" };
		assert.equal(T.startErrorFor(err, "gaps"), err.message);
		assert.equal(T.startErrorFor(err, "timeline"), null);
		assert.equal(T.startErrorFor({ from: "focus", message: "x" }, "focus"), "x");
		assert.equal(T.startErrorFor({ from: "timeline", message: "y" }, "gaps", false), "y", "no lectures: no timeline on the page");
		assert.equal(T.startErrorFor("z", "timeline"), "z");
	});

	it("the gaps and Continue render their own error, announced (role=alert)", () => {
		const focus = focusOf(pureProgress());
		const gaps = renderToStaticMarkup(<T.HeaviestGaps focus={focus} actions={{ busy: false, topic: () => {}, studyLecture: () => {}, practiceLecture: () => {} }} skipped={new Set()} error="Nothing to practice" />);
		assert.match(gaps, /role="alert" data-testid="heaviest-gaps-error"/);
		const hero = renderToStaticMarkup(<T.FocusBlock focus={focus} lectures={[]} busy={false} onContinue={() => {}} error="Everything in Lecture 1 is done" />);
		assert.match(hero, /role="alert" data-testid="study-focus-error"/);
	});
});

describe("finding 11: an older refresh never overwrites a newer one", () => {
	it("latestOnly drops the earlier ticket once a later request has begun", () => {
		const g = T.latestOnly();
		const first = g.begin();
		const second = g.begin();
		assert.equal(g.isLatest(first), false);
		assert.equal(g.isLatest(second), true);
	});

	it("the class page reads the class fresh on mount (a cached snapshot after history navigation is revalidated)", () => {
		const src = fs.readFileSync(path.join(import.meta.dirname, "../components/course-page.tsx"), "utf8");
		assert.match(src, /useEffect\(\(\) => \{\n\t\tvoid refresh\(\);\n\t\}, \[refresh\]\);/);
		assert.match(src, /if \(!refreshSeq\.current\.isLatest\(seq\)\) return;\n\t\t\tsetData\(next\);/);
	});
});

describe("finding 12: session history is read once and sent once", () => {
	beforeEach(reset);

	it("the class page's timeline sends session ids into the flat rows; the overview resolves them", () => {
		const { courseId, l5 } = lectureClass();
		const w = walkOf(courseId, l5);
		assert.ok(w.ok);
		const view = courses.courseView(courseId)!;
		const l = view.lecturesProgress!.lectures.find((x) => x.lectureId === l5)!;
		assert.equal(l.sessions, undefined, "no second copy of the rows");
		assert.deepEqual(l.sessionIds, [w.value.id]);
		assert.deepEqual(T.groupSessions(l, new Map(view.sessions.map((s) => [s.id, s]))).map((s) => [s.id, s.walk]), [[w.value.id, true]]);
	});

	it("courseView and Today each read the chat summaries a fixed number of times, however many classes", () => {
		const { courseId } = lectureClass();
		lectureClass();
		lectureClass();
		const original = chatStore.listChats.bind(chatStore);
		let calls = 0;
		chatStore.listChats = ((...args: Parameters<typeof original>) => (calls++, original(...args))) as typeof chatStore.listChats;
		try {
			courses.courseView(courseId, { readOnly: true });
			const view = calls;
			calls = 0;
			courses.todayCourses();
			assert.ok(view <= 3, `courseView: ${view} reads`);
			assert.ok(calls <= 3, `Today over three classes: ${calls} reads`);
		} finally {
			chatStore.listChats = original;
		}
	});

	it("filing many sessions under one lecture keeps every row, newest first", () => {
		const many: SessionInput[] = Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, title: `S${i}`, mode: "practice", updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), lectureId: "l1", skillIds: ["a"] }));
		const p = pureProgress(many);
		assert.equal(p.lectures[0]!.sessions!.length, 50);
		assert.equal(p.lectures[0]!.sessions![0]!.id, "s49");
		const compact = LP.compactLecturesProgress(p);
		assert.equal(compact.lectures[0]!.sessionIds!.length, 50);
		assert.equal(compact.lectures[0]!.sessions, undefined);
	});
});

describe("finding 13: each finish divider names its own topic", () => {
	it("a walk's non-last finish reads Topic finished · B learned · 1 of 2; the last one Lesson finished", () => {
		const part = (id: string, skillId: string) => ({ type: "tool-finish_lesson", state: "output-available", toolCallId: id, output: { skillId, walkSkills: ["a", "b"] } });
		const messages = [{ id: "x", role: "assistant", parts: [part("f1", "b"), part("f2", "a")] }] as unknown as LhViewMessage[];
		const labels = finishLabels(messages, { skills: [{ id: "a", name: "A", statement: "" }, { id: "b", name: "B", statement: "" }] });
		assert.deepEqual(labels.get("f1"), { skill: "B", topic: { done: 1, total: 2 } });
		assert.deepEqual(labels.get("f2"), { skill: "A", topic: { done: 2, total: 2 } });
		assert.match(renderToStaticMarkup(<LessonFinishedLine skill="B" topic={{ done: 1, total: 2 }} />), /Topic finished · B learned · 1 of 2/);
		assert.match(renderToStaticMarkup(<LessonFinishedLine skill="A" topic={{ done: 2, total: 2 }} />), /Lesson finished · A learned/);
		const one = finishLabels([{ id: "y", role: "assistant", parts: [{ type: "tool-finish_lesson", state: "output-available", toolCallId: "g", output: { depths: {} } }] }] as unknown as LhViewMessage[], { skills: [{ id: "s", name: "S", statement: "" }] });
		assert.deepEqual(one.get("g"), { skill: "S" }, "a one-skill lesson: as before");
	});
});

describe("product: counts in their unit of meaning", () => {
	it("0/2 got · 1 shaky, and 0/2 got for untouched topics", () => {
		assert.equal(T.countsLabel({ got: 0, shaky: 1, notYet: 1, total: 2 }), "0/2 got · 1 shaky");
		assert.equal(T.countsLabel({ got: 0, shaky: 0, notYet: 2, total: 2 }), "0/2 got");
	});
});

describe("depth ruling: one rule for what a session teaches and what a topic's status measures", () => {
	beforeEach(reset);

	it("resolveDepth: the learner's override on the test wins even shallower; an exams/estimated one is the deeper of it and the class's", () => {
		const sd = (depth: "recall" | "apply" | "derive", source: "learner" | "exams" | "estimated") => ({ depth, source, updatedAt: "2026-12-01T00:00:00Z" });
		const course = { skillDepths: { s: sd("derive", "exams") }, material: "reasoning" as const };
		assert.equal(resolveDepth(course, "s", { skillDepths: { s: sd("recall", "learner") } }).depth, "recall");
		assert.equal(resolveDepth(course, "s", { skillDepths: { s: sd("recall", "exams") } }).depth, "derive");
		assert.equal(resolveDepth(course, "s", { skillDepths: { s: sd("recall", "estimated") } }).depth, "derive");
		assert.equal(resolveDepth({ material: "reasoning" as const }, "s", { skillDepths: { s: sd("derive", "estimated") } }).depth, "derive", "deeper than the default apply");
		assert.equal(resolveDepth({ material: "reasoning" as const }, "s", { skillDepths: { s: sd("recall", "estimated") } }).depth, "apply", "never below the default");
	});

	it("a session and the topic's status agree, also for a skill the session's target does not cover", () => {
		const { courseId, a, d } = lectureClass();
		const quiz = assess.createAssessment(courseId, { kind: "quiz", title: "Quiz", date: inDays(3), skillIds: [a] });
		const mid = assess.createAssessment(courseId, { kind: "midterm", title: "Midterm", date: inDays(20), skillIds: [d] });
		assert.ok(quiz.ok && mid.ok);
		// the exams say the midterm asks D at derive (not the learner's): it is deeper than the class's apply
		const record = courseStore.getCourse(courseId)!;
		courseStore.updateCourse(courseId, {
			assessments: (record.assessments ?? []).map((x) => (x.id === mid.value.id ? { ...x, skillDepths: { [d]: { depth: "derive", source: "exams", updatedAt: new Date().toISOString() } } } : x)),
		} as never);
		const needed = courses.neededDepthsOf(courseStore.getCourse(courseId)!, [a, d], Date.now()).get(d)!.depth;
		assert.equal(needed, "derive");
		const s = courses.createCourseSession(courseId, "practice", undefined, undefined, [a, d]);
		assert.ok(s.ok);
		assert.equal(linkOf(s.value.id).depths?.[d], needed, "the session's target is the quiz (A), and D still reads its midterm's depth");
		const topic = courses.courseView(courseId)!.lecturesProgress!.lectures.flatMap((l) => l.topics).find((x) => x.skillId === d)!;
		assert.equal(topic.depthNeeded, needed);
	});
});

describe("re-check fixes (council/reviews/lec-recheck.md)", () => {
	beforeEach(reset);

	it("1: Today's class rows lead with the recommendation, as its hero and the class page do", () => {
		// TodayPage is a client component with router hooks (not rendered in tests): check the row order in its source
		const src = fs.readFileSync(path.join(import.meta.dirname, "../components/today-page.tsx"), "utf8");
		const focusAt = src.indexOf('data-testid="today-focus"');
		const reviewAt = src.indexOf('data-testid="today-review"');
		assert.ok(focusAt > 0 && reviewAt > 0 && focusAt < reviewAt, "the focus row comes before the review row");
		const entry = { courseId: "c1", focus: { text: "Practice A", action: "practice", skillId: "a" }, reviewDue: 2, lessons: [] } as unknown as Parameters<typeof today.todayHero>[0][number];
		assert.deepEqual(today.todayHero([entry]), { courseId: "c1", kind: "focus" });
	});

	it("2: a Learn picked from a section without a lecture still reports its error in that section", () => {
		const src = fs.readFileSync(path.join(import.meta.dirname, "../components/course-page.tsx"), "utf8");
		assert.match(src, /if \(opts\.lectureId \|\| opts\.from\) void onStartLecture\("learn", opts, pace\)/);
	});

	it("3: walkRestarted sees past a failed tutor reply (Retry) and takes the newest of the learner's trailing inputs", () => {
		const base = 2_000_000_000;
		const tutor = assistant([{ type: "text", text: "Next, B." }], base);
		const back = userSays("back", base + session.WALK_RESTART_GAP_MS + 5);
		const failedReply = { ...(assistant([{ type: "text", text: "" }], base + session.WALK_RESTART_GAP_MS + 10) as object), stopReason: "error" } as unknown as LhMessage;
		assert.equal(session.walkRestarted([tutor, back, failedReply]), true, "Retry after a failed restart turn is still a restart");
		const heldFeedback = userSays("slower please", base + 1000);
		assert.equal(session.walkRestarted([tutor, back, heldFeedback]), true, "held Feedback from before the break does not hide the return");
		assert.equal(session.walkRestarted([tutor, userSays("ok", base + 60_000), failedReply]), false, "a reply in the flow stays a reply");
	});

	it("4: an unlearned topic with some evidence is Learned, never Practised or Relearned", () => {
		assert.equal(LP.topicAction({ status: "shaky", notLearned: true, depthShown: "recognize" }), "learn");
		assert.equal(LP.topicAction({ status: "shaky", depthShown: "apply", depthNeeded: "apply" }), "practice");
		assert.equal(LP.topicAction({ status: "shaky", depthShown: "recall", depthNeeded: "apply" }), "relearn");
		assert.equal(LP.continueText("relearn", "Glycolysis"), "Relearn Glycolysis");
		const src = fs.readFileSync(path.join(import.meta.dirname, "../components/lecture-timeline.tsx"), "utf8");
		assert.doesNotMatch(src, /"Learn again"/, "the row button says Relearn, as Continue does");
	});

	it("5: an older learner Finish marker (not a request) that closes several topics leaves the span after the last agent finish unmapped", () => {
		const link = { skillIds: ["a", "b", "c"], lectureWalk: true };
		const m1 = assistant([{ type: "text", text: "Teaching A" }]);
		const fa = topicFinish("fa", "a", ["a", "b", "c"]);
		const m2 = assistant([{ type: "text", text: "Teaching B, then C" }]);
		const marker = { ...session.newLessonFinishedMarker("practice"), id: `k${tick()}`, timestamp: tick() } as unknown as LhMessage;
		const map = session.walkTopicByMessage([m1, ...fa, m2, marker], link);
		assert.equal(map.get(m1.id), "a");
		assert.equal(map.get(m2.id), undefined, "B or C: unknowable");
		const n1 = assistant([{ type: "text", text: "Teaching A only" }]);
		const marker1 = { ...session.newLessonFinishedMarker("practice"), id: `k${tick()}`, timestamp: tick() } as unknown as LhMessage;
		assert.equal(session.walkTopicByMessage([n1, marker1], link).get(n1.id), undefined, "no agent finish and three open topics: nothing");
	});
});
