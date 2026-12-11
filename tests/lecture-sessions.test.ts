/**
 * Lectures first (owner, 2026-12-11), stream S1 server side: sessions filed under a lecture ("Study this lecture" walks,
 * a topic's Learn / Practice from its lecture row, "Practice this lecture"), a walk's per-topic finishing (finish_lesson's
 * skillId, the fold, the session's own finish, resume), the course view's timeline and study focus, Next up in exam mode,
 * the course section's data, and Short question's class_overview. Deterministic: LH_DATA_DIR isolates; no model.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lecture-sessions-"));
process.env.LH_DATA_DIR = TMP_DATA;

const session = await import("../src/core/course-session.ts");
const { skillEventsOf } = await import("../src/core/mastery.ts");
const { finishGateProblem } = await import("../src/core/final-problem.ts");
const { vocabularyRefusedBefore, finishVocabularyProblem, deferredOf } = await import("../src/core/coverage-ledger.ts");
const courses = await import("../src/server/courses.ts");
const lectures = await import("../src/server/lectures.ts");
const assess = await import("../src/server/assessments.ts");
const changes = await import("../src/server/class-changes.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { finishLessonTool } = await import("../src/agent/tools/course.ts");
const { FINISH_LESSON_SKILL_ID_DESCRIPTION } = await import("../src/core/lecture-prompts.ts");
const { classFactsTools } = await import("../src/agent/tools/class-facts.ts");
const { lessonGradeHook } = await import("../src/agent/lesson-grade.ts");
const { installPracticeGrader } = await import("../src/agent/practice-grade.ts");
const { LEDGER_FILES } = await import("../config.ts");
const route = await import("../app/api/courses/[id]/sessions/route.ts");
const { lectureSessionBody, lectureStarts } = await import("../components/lecture-timeline.tsx");

import type { LhMessage } from "../src/core/native-messages.ts";
import type { ChatCourseLink } from "../src/core/contracts.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const STAMPS = { api: "faux", provider: "test", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse" };
let t = Date.now() - 60_000;
const assistant = (content: unknown[]): LhMessage => ({ id: `m${t}`, role: "assistant", content, ...STAMPS, timestamp: t++ }) as unknown as LhMessage;
const result = (toolCallId: string, toolName: string, details: unknown = null, isError = false, text = "ok"): LhMessage =>
	({ id: `m${t}`, role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], details, isError, timestamp: t++ }) as unknown as LhMessage;
/** One topic's clean finish in a walk, stamped as finish_lesson stamps it, graded good at derive. */
const topicFinish = (id: string, skillId: string, walkSkills: string[], summary = `Did ${skillId}`): LhMessage[] => [
	assistant([{ type: "toolCall", id, name: "finish_lesson", arguments: { summary, skillId } }]),
	result(id, "finish_lesson", { skillId, walkSkills, grades: [{ skill: skillId, grade: "good" }], depths: { [skillId]: "derive" } }),
];
/** A one-skill lesson's clean finish, graded good at derive. */
const oneFinish = (id: string, skillId: string): LhMessage[] => [
	assistant([{ type: "toolCall", id, name: "finish_lesson", arguments: { summary: "Solved it" } }]),
	result(id, "finish_lesson", { grades: [{ skill: skillId, grade: "good" }], depths: { [skillId]: "derive" } }),
];
const append = (chatId: string, msgs: LhMessage[]) => chatStore.saveMessages(chatId, [...chatStore.getChat(chatId)!.messages, ...msgs]);

function reset() {
	assess.setAssessmentFinderForTests(null);
	lectures.setLectureLinkerForTests(null);
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	fs.rmSync(LEDGER_FILES.skills, { force: true });
	fs.rmSync(LEDGER_FILES.nodes, { force: true });
	courses.clearCourseEvidenceCache();
}

/** A class of four skills (C builds on A) in two lectures: Lecture 5 teaches A, B, C; Lecture 6 teaches D. B weighs 3. */
function lectureClass() {
	const course = courseStore.createCourse("Linear algebra");
	courseStore.updateCourse(course.id, {
		status: "draft",
		draft: {
			createdAt: "t",
			summary: "s",
			skills: [
				{ key: "s1", name: "Eigenvectors", statement: "Find eigenvectors", requires: [], restsOn: [] },
				{ key: "s2", name: "Characteristic polynomial", statement: "Compute it", requires: [], restsOn: [] },
				{ key: "s3", name: "Diagonalize", statement: "Diagonalize a matrix", requires: ["s1"], restsOn: [] },
				{ key: "s4", name: "Spectral theorem", statement: "Apply it", requires: [], restsOn: [] },
			],
		},
	});
	const approved = courses.approveCourse(course.id);
	assert.ok(approved.ok);
	const [a, b, c, d] = approved.value.skills as [string, string, string, string];
	const l5 = lectures.createLecture(course.id, { n: 5, title: "Diagonalization", date: inDays(-7), skillIds: [a, b, c] });
	const l6 = lectures.createLecture(course.id, { n: 6, title: "Lecture 6: Spectral theorem", date: inDays(7), skillIds: [d] });
	assert.ok(l5.ok && l6.ok);
	const lectureIds = courses.courseView(course.id)!.lecturesProgress!.lectures.map((l) => l.lectureId) as [string, string];
	courses.setCourseSkillWeights(course.id, { [b]: 3 });
	return { courseId: course.id, a, b, c, d, l5: lectureIds[0], l6: lectureIds[1] };
}

const linkOf = (chatId: string) => chatStore.getChat(chatId)!.course as ChatCourseLink;

describe("createCourseSession under a lecture", () => {
	beforeEach(reset);

	it("validates lectureId and lectureWalk", () => {
		const { courseId, a, d, l5 } = lectureClass();
		const err = (r: ReturnType<typeof courses.createCourseSession>) => (r.ok ? "" : `${r.status} ${r.error}`);
		assert.equal(err(courses.createCourseSession(courseId, "practice", undefined, undefined, undefined, false, undefined, { lectureId: l5, lectureWalk: true })), "400 lectureWalk is only for Learn");
		assert.equal(err(courses.createCourseSession(courseId, "learn", undefined, undefined, undefined, false, undefined, { lectureWalk: true })), "400 lectureWalk needs a lectureId");
		assert.equal(err(courses.createCourseSession(courseId, "placement", undefined, undefined, undefined, false, undefined, { lectureId: l5 })), "400 A placement test is not filed under a lecture");
		assert.equal(err(courses.createCourseSession(courseId, "ask", undefined, undefined, undefined, false, undefined, { lectureId: l5 })), "400 A Short question is not filed under a lecture");
		assert.equal(err(courses.createCourseSession(courseId, "learn", a, undefined, undefined, false, undefined, { lectureId: "lc_nope" })), "400 That lecture is not in this class");
		assert.equal(err(courses.createCourseSession(courseId, "learn", a, undefined, undefined, false, undefined, { lectureId: l5, lectureWalk: true })), "400 A lecture walk takes no skill: it walks the lecture's topics");
		assert.match(err(courses.createCourseSession(courseId, "learn", d, undefined, undefined, false, undefined, { lectureId: l5 })), /^400 Spectral theorem is not a topic of Lecture 5: Diagonalization$/);
	});

	it("a walk: every topic not got in lecture order (a locked one included, a skipped one left out), filed and titled", () => {
		const { courseId, a, b, c, l5 } = lectureClass();
		const walk = courses.createCourseSession(courseId, "learn", undefined, undefined, undefined, false, undefined, { lectureId: l5, lectureWalk: true });
		assert.ok(walk.ok, walk.ok ? "" : walk.error);
		assert.equal(walk.value.title, "Lecture 5: Diagonalization");
		// integration glue: the walk's first message names the lecture, its context marker says it is a walk, and its
		// section renders the walk (S2's text on S1's data)
		assert.equal(walk.value.prompt, "Walk me through Lecture 5: Diagonalization: Eigenvectors, Characteristic polynomial, Diagonalize");
		assert.match(String(chatStore.getChat(walk.value.id)!.messages[0]!.content), /The topics this lecture walk teaches, in order/);
		assert.match(courses.courseForTurn(walk.value.id)!.section, /LECTURE WALK through Lecture 5: Diagonalization/);
		assert.deepEqual([linkOf(walk.value.id).skillIds, linkOf(walk.value.id).lectureId, linkOf(walk.value.id).lectureWalk], [[a, b, c], l5, true], "c is locked behind a: still in");
		// a topic's own Learn from the lecture row is filed there too
		const one = courses.createCourseSession(courseId, "learn", b, undefined, undefined, false, undefined, { lectureId: l5 });
		assert.ok(one.ok);
		assert.deepEqual([linkOf(one.value.id).skillIds, linkOf(one.value.id).lectureId, linkOf(one.value.id).lectureWalk], [[b], l5, undefined]);
		assert.equal(one.value.title, "Learn: Characteristic polynomial");
		assert.doesNotMatch(one.value.prompt, /Walk me through/);
		assert.match(String(chatStore.getChat(one.value.id)!.messages[0]!.content), /The skill this lesson teaches/);
		courseStore.updateCourse(courseId, { skillFocus: { [b]: { state: "skip", updatedAt: new Date().toISOString() } } });
		const skipped = courses.createCourseSession(courseId, "learn", undefined, undefined, undefined, false, undefined, { lectureId: l5, lectureWalk: true });
		assert.ok(skipped.ok);
		assert.deepEqual(linkOf(skipped.value.id).skillIds, [a, c], "the skipped topic is left out");
	});

	it("Practice this lecture: 409 until something is learned, then its learned topics, heavy first; a walk on a done lecture is 409", () => {
		const { courseId, a, b, c, l5 } = lectureClass();
		const none = courses.createCourseSession(courseId, "practice", undefined, undefined, undefined, false, undefined, { lectureId: l5 });
		assert.deepEqual(none.ok ? null : [none.status, none.error], [409, "Nothing in Lecture 5 is learned yet: study it first"]);
		const walk = courses.createCourseSession(courseId, "learn", undefined, undefined, undefined, false, undefined, { lectureId: l5, lectureWalk: true });
		assert.ok(walk.ok);
		append(walk.value.id, [...topicFinish("f1", a, [a, b, c]), ...topicFinish("f2", b, [a, b, c])]);
		const practice = courses.createCourseSession(courseId, "practice", undefined, undefined, undefined, false, undefined, { lectureId: l5, random: () => 0.5 });
		assert.ok(practice.ok, practice.ok ? "" : practice.error);
		assert.equal(practice.value.title, "Practice: Lecture 5: Diagonalization");
		assert.deepEqual(linkOf(practice.value.id).skillIds, [b, a], "the heavy topic first; c is not learned");
		append(walk.value.id, topicFinish("f3", c, [a, b, c]));
		const again = courses.createCourseSession(courseId, "learn", undefined, undefined, undefined, false, undefined, { lectureId: l5, lectureWalk: true });
		assert.deepEqual(again.ok ? null : [again.status, again.error], [409, "Everything in Lecture 5 is done: practice or review it instead"]);
	});

	it("the API route passes lectureId and lectureWalk, and refuses malformed ones", async () => {
		const { courseId, a, b, c, l5 } = lectureClass();
		const post = (body: unknown) => route.POST(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: courseId }) });
		const ok = await post({ mode: "learn", lectureId: l5, lectureWalk: true });
		assert.equal(ok.status, 201);
		const { id } = (await ok.json()) as { id: string };
		assert.deepEqual(linkOf(id).skillIds, [a, b, c]);
		assert.equal((await post({ mode: "learn", lectureId: 5 })).status, 400);
		assert.equal((await post({ mode: "learn", lectureId: l5, lectureWalk: "yes" })).status, 400);
	});
});

describe("the class page's starts reach the server as S1 expects", () => {
	beforeEach(reset);

	it("every lecture button's request body (lectureSessionBody via lectureStarts) files the session as intended", async () => {
		const { courseId, a, b, c, l5 } = lectureClass();
		const sent: Array<Record<string, unknown>> = [];
		const actions = lectureStarts((mode, opts) => void sent.push(lectureSessionBody(mode, opts, mode === "learn" ? "thorough" : undefined)), false);
		const post = async (body: Record<string, unknown>) => {
			const res = await route.POST(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: courseId }) });
			const out = (await res.json()) as { id?: string; title?: string; error?: string };
			assert.equal(res.status, 201, out.error);
			return { ...out, link: linkOf(out.id!) };
		};
		actions.continue(courses.courseView(courseId)!.studyFocus!.continue);
		actions.studyLecture(l5);
		actions.topic("learn", b, l5);
		actions.topic("practice", b, l5);
		assert.deepEqual(sent, [
			{ mode: "learn", lectureId: l5, lectureWalk: true, pace: "thorough" },
			{ mode: "learn", lectureId: l5, lectureWalk: true, pace: "thorough" },
			{ mode: "learn", skillId: b, lectureId: l5, pace: "thorough" },
			{ mode: "practice", skillId: b, lectureId: l5 },
		]);
		const walk = await post(sent[1]!);
		assert.deepEqual([walk.title, walk.link.lectureId, walk.link.lectureWalk, walk.link.skillIds], ["Lecture 5: Diagonalization", l5, true, [a, b, c]]);
		const topic = await post(sent[2]!);
		assert.deepEqual([topic.link.mode, topic.link.lectureId, topic.link.lectureWalk, topic.link.skillIds], ["learn", l5, undefined, [b]]);
		const practiceTopic = await post(sent[3]!);
		assert.deepEqual([practiceTopic.link.mode, practiceTopic.link.lectureId, practiceTopic.link.skillIds], ["practice", l5, [b]]);
		// Practice this lecture sends only the lecture: the server picks its learned topics and weights them
		append(walk.id!, [...topicFinish("f1", a, [a, b, c]), ...topicFinish("f2", b, [a, b, c])]);
		actions.practiceLecture(l5);
		assert.deepEqual(sent[4], { mode: "practice", lectureId: l5 });
		const practice = await post(sent[4]!);
		assert.deepEqual([practice.title, practice.link.lectureId, [...practice.link.skillIds].sort()], ["Practice: Lecture 5: Diagonalization", l5, [a, b].sort()]);
		// the course view files each under the lecture, with the fields the timeline reads
		const rows = courses.courseView(courseId)!.sessions.filter((r) => r.lectureId === l5);
		assert.equal(rows.length, 4);
		assert.deepEqual(rows.find((r) => r.id === walk.id)!.lectureWalk, true);
	});
});

describe("a walk finishes topic by topic", () => {
	beforeEach(reset);

	it("each topic's finish marks THAT skill learned with its own grade and depth; the session finishes with the last", () => {
		const { courseId, a, b, c, l5 } = lectureClass();
		const walk = courses.createCourseSession(courseId, "learn", undefined, undefined, undefined, false, undefined, { lectureId: l5, lectureWalk: true });
		assert.ok(walk.ok);
		const chatId = walk.value.id;
		const link = linkOf(chatId);
		append(chatId, topicFinish("f1", a, [a, b, c], "Found eigenvectors alone"));
		let messages = chatStore.getChat(chatId)!.messages;
		assert.equal(session.sessionFinishOf(messages), null, "one topic of three: the session is still open");
		assert.deepEqual(session.walkProgressOf(messages, link), { done: [a], next: b });
		assert.deepEqual(skillEventsOf(messages, link).map((e) => [e.skillId, e.outcome, e.grade, e.depth]), [[a, "finished", "good", "derive"]]);
		let view = courses.courseView(courseId)!;
		assert.deepEqual(view.skills.filter((s) => s.learned).map((s) => s.id), [a]);
		assert.equal(view.skills.find((s) => s.id === a)!.lessonNote?.summary, "Found eigenvectors alone", "the topic's own note");
		const row = view.sessions.find((s) => s.id === chatId)!;
		assert.deepEqual([row.finished, row.lectureId, row.lectureWalk, row.skillIds], [undefined, l5, true, [a, b, c]]);
		// resume: the next turn's lesson skill is the next open topic, and the section data lists what is done
		const turn = courses.courseForTurn(chatId)!;
		assert.deepEqual([turn.lessonSkill?.id, turn.walkSkills?.map((s) => s.id)], [b, [a, b, c]]);
		const lecture = turn.sectionData!.grounding.lecture!;
		assert.deepEqual([lecture.id, lecture.label, lecture.title, lecture.walk, lecture.done], [l5, "Lecture 5", "Diagonalization", true, [a]]);
		assert.deepEqual(lecture.topics.map((x) => [x.skillId, x.status, x.tier]), [[a, "got", "light"], [b, "not_yet", "heavy"], [c, "not_yet", "light"]]);
		// S2 renders the resume from S1's `done` (the one field): recap, then the next open topic
		// (Astra review, finding 6: the next turn right after a finish keeps progress and the next id, with no resume recap)
		assert.match(turn.section, /PROGRESS: 1 of 3 topics finished in this walk \(Eigenvectors\)\. The topic in progress is Characteristic polynomial/);
		assert.doesNotMatch(turn.section, /RESUMED after a break/);
		// a later finish naming an already finished topic does not count twice; the next two finish the walk
		append(chatId, [...topicFinish("f1b", a, [a, b, c]), ...topicFinish("f2", b, [a, b, c]), ...topicFinish("f3", c, [a, b, c])]);
		messages = chatStore.getChat(chatId)!.messages;
		const fin = session.sessionFinishOf(messages);
		assert.equal(fin?.callId, "f3", "the walk finishes with its last topic");
		assert.deepEqual(session.lessonFinishesOf(messages, link).map((f) => f.skillIds), [[a], [b], [c]]);
		view = courses.courseView(courseId)!;
		assert.deepEqual(view.skills.filter((s) => s.learned).map((s) => s.id).sort(), [a, b, c].sort());
		assert.equal(view.sessions.find((s) => s.id === chatId)!.finished, true);
		const card = courses.lessonResult(chatId)!;
		assert.deepEqual([card.skill.id, card.summary], [c, `Did ${c}`], "the card is about the last finished topic");
	});

	it("a one-skill lesson behaves exactly as before", () => {
		const { courseId, a, b, l5 } = lectureClass();
		const one = courses.createCourseSession(courseId, "learn", b, undefined, undefined, false, undefined, { lectureId: l5 });
		assert.ok(one.ok);
		append(one.value.id, [...oneFinish("g1", b), ...oneFinish("g2", b)]);
		const messages = chatStore.getChat(one.value.id)!.messages;
		const link = linkOf(one.value.id);
		assert.equal(session.sessionFinishOf(messages)?.callId, "g1");
		assert.deepEqual(session.lessonFinishesOf(messages, link).map((f) => [f.skillIds, f.callId]), [[[b], "g1"]]);
		assert.deepEqual(skillEventsOf(messages, link).map((e) => e.skillId), [b]);
		assert.equal(courses.courseView(courseId)!.sessions.find((s) => s.id === one.value.id)!.finished, true);
		assert.equal(courses.courseForTurn(one.value.id)!.walkSkills, undefined);
		assert.equal(courses.courseForTurn(one.value.id)!.sectionData!.grounding.lecture?.walk, false);
		void a;
	});

	it("finish_lesson in a walk: skillId required, a stranger or a finished topic refused, each finish stamped, the last closes", async () => {
		const ids = ["sa", "sb"];
		let messages: LhMessage[] = [];
		const tool = finishLessonTool({ chatId: "c1", chatStore: { getChat: () => ({ messages }) as never }, depths: () => ({ sa: "apply", sb: "derive" }), walk: { skills: [{ id: "sa", name: "A" }, { id: "sb", name: "B" }] } });
		const run = (id: string, input: Record<string, unknown>) => tool.execute(id, { summary: "s", ...input } as never, undefined) as Promise<{ isError?: boolean; content: Array<{ text: string }>; details: unknown }>;
		const missing = await run("x1", {});
		assert.equal(missing.isError, true);
		assert.match(missing.content[0]!.text, /Refused \(topic\): this lecture walk has several topics: name the one this finish is for in `skillId`\. The next open topic is A \[sa\]\./);
		assert.match((await run("x2", { skillId: "zz" })).content[0]!.text, /Refused \(topic\): "zz" is not a topic of this lecture walk\. Copy one exactly: sa \(A\), sb \(B\)\./);
		const first = await run("x3", { skillId: "sa" });
		assert.notEqual(first.isError, true);
		// a non-last finish: progress, the stop point, and GO ON with the next topic (no wrap-up of the lecture)
		assert.match(first.content[0]!.text, /Logged: "A" is finished and counts as learned \(1 of 2 done\)\. The walk is NOT over: do not wrap up the lecture\./);
		assert.match(first.content[0]!.text, /pick up at "B" next time.*then go straight on with the next topic, "B" \[sb\]/);
		assert.doesNotMatch(first.content[0]!.text, /recap of the lecture|pose no new question/);
		assert.deepEqual(first.details, { depths: { sa: "apply", sb: "derive" }, skillId: "sa", walkSkills: ids });
		messages = [assistant([{ type: "toolCall", id: "x3", name: "finish_lesson", arguments: { summary: "s", skillId: "sa" } }]), result("x3", "finish_lesson", first.details)];
		assert.match((await run("x4", { skillId: "sa" })).content[0]!.text, /Refused \(topic\): A \[sa\] is already finished in this session\. The next open topic is B \[sb\]\./);
		const last = await run("x5", { skillId: "sb" });
		// the last finish: the lecture recap, then nothing more
		assert.match(last.content[0]!.text, /Logged: "B" is finished .* That was the walk's last topic \(2 of 2 done\): close with a short recap of the lecture.*pose no new question/);
		assert.doesNotMatch(last.content[0]!.text, /go straight on/);
		messages = [...messages, assistant([{ type: "toolCall", id: "x5", name: "finish_lesson", arguments: { summary: "s", skillId: "sb" } }]), result("x5", "finish_lesson", last.details)];
		assert.match((await run("x6", { skillId: "sb" })).content[0]!.text, /Every topic of this lecture walk was already finished/);
		// skillId's schema text is S2's one wording
		assert.equal((tool.parameters.properties.skillId as unknown as { description: string }).description, FINISH_LESSON_SKILL_ID_DESCRIPTION);
		// a one-skill lesson's tool takes no skillId and stamps no walk
		const plain = finishLessonTool({ chatId: "c2", chatStore: { getChat: () => ({ messages: [] }) as never } });
		const out = (await plain.execute("p1", { summary: "s" } as never, undefined)) as { details: unknown; isError?: boolean };
		assert.notEqual(out.isError, true);
	});

	it("the grader grades a walk finish for the topic it names, with only that topic's openers", async () => {
		const call = (id: string, name: string, args: Record<string, unknown>) => assistant([{ type: "toolCall", id, name, arguments: args }]);
		const answered = (id: string) => result(id, "explain", { text: "answer" });
		const span: LhMessage[] = [
			call("o1", "explain", { type: "recall", skill: "sk_pre1", question: "q", correctAnswer: "a" }), answered("o1"),
			call("q1", "explain", { type: "final", question: "Final A", correctAnswer: "a" }), answered("q1"),
			...topicFinish("fa", "sa", ["sa", "sb"]),
			call("o2", "explain", { type: "recall", skill: "sk_pre2", question: "q", correctAnswer: "a" }), answered("o2"),
			call("q2", "explain", { type: "final", question: "Final B", correctAnswer: "b" }), answered("q2"),
			call("fb", "finish_lesson", { summary: "s", skillId: "sb" }),
		];
		const graded: string[] = [];
		installPracticeGrader(async (input) => {
			graded.push(`${input.skills[0]!.id}:${input.difficulty}`);
			return { grades: [{ skill: input.skills[0]!.id, grade: "good" }] };
		});
		try {
			const finishMsg = span.at(-1) as unknown as { content: Array<{ id: string; type: string; name: string; arguments: unknown }> };
			const hook = lessonGradeHook({
				skill: { id: "sa", name: "A" },
				walkSkills: [{ id: "sa", name: "A" }, { id: "sb", name: "B" }],
				openerSkills: [{ id: "sk_pre1", name: "P1" }, { id: "sk_pre2", name: "P2" }],
			});
			const out = await hook({ assistantMessage: finishMsg, toolCall: finishMsg.content[0]!, args: {}, result: { content: [], details: { skillId: "sb", walkSkills: ["sa", "sb"] } }, isError: false, context: { systemPrompt: "", messages: span } } as never);
			assert.deepEqual(graded.sort(), ["sb:final problem of a lesson", "sk_pre2:recall opener of a lesson"], "topic A's opener is not graded again");
			assert.deepEqual((out?.details as { skillId?: string; grades: unknown }).skillId, "sb", "the stamp survives the grading");
		} finally {
			installPracticeGrader(null);
		}
	});

	it("a topic refusal is no finish attempt: the answered final problem still stands; the vocabulary refusal counts per topic", () => {
		const final = assistant([{ type: "toolCall", id: "q1", name: "explain", arguments: { type: "final", question: "Diagonalize M" } }]);
		const answer = result("q1", "explain", { text: "PDP^-1" });
		const refused = [assistant([{ type: "toolCall", id: "f1", name: "finish_lesson", arguments: { summary: "s" } }]), result("f1", "finish_lesson", null, true, `Invalid tool input for tool "finish_lesson":\n- ${session.WALK_TOPIC_REFUSAL_HEAD} name the topic`)];
		assert.equal(finishGateProblem([final, answer, ...refused], "finish_lesson", "f2"), null, "the corrected call may go through");
		const vocab = result("v1", "finish_lesson", null, true, "Refused (vocabulary): this lesson owes 1 core term");
		const topicDone = topicFinish("f2", "sa", ["sa", "sb"]);
		assert.equal(vocabularyRefusedBefore([vocab]), true);
		assert.equal(vocabularyRefusedBefore([vocab, ...topicDone]), false, "the next topic gets its own one refusal");
		// the obligation of one topic does not refuse a finish naming another
		const lesson = { items: [{ key: "k", name: "Eigenvalue", group: ["k"] }], refuse: true, introduced: () => new Set<string>(), skillId: "sb" };
		assert.equal(finishVocabularyProblem(lesson, [], { skillId: "sa" }), null);
		assert.deepEqual(finishVocabularyProblem(lesson, [], { skillId: "sb" }), [{ key: "k", name: "Eigenvalue" }]);
		// deferrals are collected from every topic's finish
		const withDeferred = (id: string, skillId: string, defer: string) => [
			assistant([{ type: "toolCall", id, name: "finish_lesson", arguments: { summary: "s", skillId, deferred: [{ id: defer, why: "later" }] } }]),
			result(id, "finish_lesson", { skillId, walkSkills: ["sa", "sb"] }),
		];
		assert.deepEqual(deferredOf([...withDeferred("d1", "sa", "t1"), ...withDeferred("d2", "sb", "t2")]).sort(), ["t1", "t2"]);
	});
});

describe("the course view, Next up and the course section", () => {
	beforeEach(reset);

	it("lecturesProgress and studyFocus: lecture order, then the test's heaviest gaps first within 14 days", () => {
		const { courseId, a, b, c, d, l5 } = lectureClass();
		let view = courses.courseView(courseId)!;
		assert.deepEqual(view.lecturesProgress!.lectures.map((l) => [l.label, l.counts.total, l.tier, l.classCovered]), [["Lecture 5", 3, "heavy", true], ["Lecture 6", 1, "light", false]]);
		assert.equal(view.studyFocus!.mode, "lectures");
		assert.deepEqual(view.studyFocus!.continue, { kind: "lecture", lectureId: l5, label: "Lecture 5", skillId: a, action: "study", text: "Study Lecture 5: Diagonalization" });
		assert.deepEqual(view.nextUp, [b, a, d], "lecture order, the heavy topic first within lecture 5; c is locked; d is lecture 6");
		assert.deepEqual(view.studyFocus!.heaviestGaps.map((g) => g.skillId), [b, a, c, d]);
		// a midterm on d in 9 days: exam mode, d first
		assess.createAssessment(courseId, { kind: "midterm", title: "Midterm", date: inDays(9), skillIds: [d] });
		view = courses.courseView(courseId)!;
		assert.deepEqual([view.studyFocus!.mode, view.studyFocus!.assessmentTitle, view.studyFocus!.daysLeft], ["exam", "Midterm", 9]);
		assert.deepEqual(view.studyFocus!.continue, { kind: "skill", skillId: d, name: "Spectral theorem", lectureId: view.lecturesProgress!.lectures[1]!.lectureId, action: "learn", tier: "light", text: "Learn Spectral theorem" });
		assert.equal(view.nextUp[0], d);
		assert.equal(view.plan.lessons[0], d, "Today follows");
		// the section of a practice session on d: tiers, statuses and exam mode
		const practice = courses.createCourseSession(courseId, "practice", d);
		assert.ok(practice.ok);
		const data = courses.courseForTurn(practice.value.id)!.sectionData!;
		assert.deepEqual(data.skills.map((s) => [s.id, s.tier, s.status]), [[d, "light", "not_yet"]]);
		assert.equal(data.grounding.examModeDaysLeft, 9);
		assert.equal(data.grounding.examModeTitle, "Midterm", "the test studyFocus switched on");
		assert.match(courses.courseForTurn(practice.value.id)!.section, /EXAM MODE: Midterm is in 9 days/);
		assert.equal(data.grounding.lecture, undefined, "not filed under a lecture");
		// an earlier dated quiz becomes THE next test: the course view and the section name it, not the midterm
		assess.createAssessment(courseId, { kind: "quiz", title: "Quiz 3", date: inDays(7), skillIds: [d] });
		view = courses.courseView(courseId)!;
		assert.deepEqual([view.studyFocus!.assessmentTitle, view.studyFocus!.daysLeft], ["Quiz 3", 7]);
		const again = courses.courseForTurn(practice.value.id)!;
		assert.deepEqual([again.sectionData!.grounding.examModeTitle, again.sectionData!.grounding.examModeDaysLeft], ["Quiz 3", 7]);
		assert.match(again.section, /EXAM MODE: Quiz 3 is in 7 days/);
	});

	it("an unweighed class: no tier on the section's skills", () => {
		const { courseId, a } = lectureClass();
		courses.setCourseSkillWeights(courseId, Object.fromEntries(courseStore.getCourse(courseId)!.skills.map((id) => [id, null])));
		const learn = courses.createCourseSession(courseId, "learn", a);
		assert.ok(learn.ok);
		const data = courses.courseForTurn(learn.value.id)!.sectionData!;
		assert.deepEqual(data.skills.map((s) => [s.tier, s.status]), [[undefined, "not_yet"]]);
		assert.equal(courses.courseView(courseId)!.studyFocus!.weighed, false);
	});

	it("class_overview answers what a lecture covered and what to study next", async () => {
		const { courseId, a, b, c, l5 } = lectureClass();
		const walk = courses.createCourseSession(courseId, "learn", undefined, undefined, undefined, false, undefined, { lectureId: l5, lectureWalk: true });
		assert.ok(walk.ok);
		append(walk.value.id, topicFinish("f1", a, [a, b, c]));
		const ask = courses.createCourseSession(courseId, "ask");
		assert.ok(ask.ok);
		const tools = classFactsTools(changes.classFactsPort(ask.value.id)!);
		const out = (await tools.class_overview!.execute("o1", {} as never, undefined)) as { content: Array<{ text: string }> };
		const text = out.content[0]!.text;
		assert.match(text, /Lectures \(in order\):\n- \[[^\]]+\] Lecture 5: Diagonalization \(\d{4}-\d{2}-\d{2}\) \[the class is here\]: 1 of 3 topics got · heavy on exam\. got: Eigenvectors \(light\); not yet: Characteristic polynomial \(heavy on exam\), Diagonalize \(light\)\. Sessions: 1 \(latest "Lecture 5: Diagonalization"/);
		assert.match(text, /- \[[^\]]+\] Lecture 6: Spectral theorem \([^)]+\): 0 of 1 topics got · light\. not yet: Spectral theorem \(light\)\. No session on it yet\./);
		assert.match(text, /Study focus: following the lectures in order\.\nThe class page's Continue \(its one primary action\): Resume Lecture 5: Diagonalization \(reopens the walk already started on it\)\.\nHeaviest gaps:\n- Characteristic polynomial \(heavy on exam\): not yet, Lecture 5/);
	});
});
