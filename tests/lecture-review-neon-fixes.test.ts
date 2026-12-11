/**
 * Lectures first: the fixes for the Neon review of stream S1 (council/reviews/lec-review-s1-neon.md), one regression
 * test per finding, and the two builder calls the manager revised: a test known only through its lectures' dates
 * triggers exam mode, and a topic needs the deeper of the class's depth and its nearest covering test's override.
 * Deterministic: LH_DATA_DIR isolates; no model. The machine's zone is pinned far ahead of the learner's (finding 7).
 */

// finding 7: the "server" runs a day (or two) ahead of the learner (UTC+14 vs UTC-11), whatever the real clock says
process.env.TZ = "Pacific/Kiritimati";

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lecture-neon-fixes-"));
process.env.LH_DATA_DIR = TMP_DATA;

const session = await import("../src/core/course-session.ts");
const { finishGateProblem } = await import("../src/core/final-problem.ts");
const { lessonCoverageAtFinish } = await import("../src/core/coverage-ledger.ts");
const { chatVersionFor, CURRENT_CHAT_VERSION, LECTURE_WALK_CHAT_VERSION, NEWEST_CHAT_VERSION } = await import("../src/core/contracts/chat.ts");
const { mergeFile } = await import("../src/core/sync-merge.ts");
const { examModeOf } = await import("../src/core/lecture-progress.ts");
const { addDays, todayIn } = await import("../src/core/assessments.ts");
const courses = await import("../src/server/courses.ts");
const lectures = await import("../src/server/lectures.ts");
const assess = await import("../src/server/assessments.ts");
const classDepth = await import("../src/server/class-depth.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { finishLessonTool } = await import("../src/agent/tools/course.ts");
const { lessonGradeHook } = await import("../src/agent/lesson-grade.ts");
const { installPracticeGrader } = await import("../src/agent/practice-grade.ts");
const { bareQuestionTools, createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { LEDGER_FILES } = await import("../config.ts");
const lessonResultRoute = await import("../app/api/chats/[id]/lesson-result/route.ts");

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { ChatCourseLink } from "../src/core/contracts.ts";
import type { TeacherToolContext } from "../src/agent/tools.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

const LEARNER_TZ = "Pacific/Pago_Pago";
// on the machine's day (the zone the server reads when a request names none)
const inDays = (n: number) => addDays(todayIn(Date.now()), n);
const STAMPS = { api: "faux", provider: "test", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse" };
let t = Date.now() - 60_000;
const assistant = (content: unknown[]): LhMessage => ({ id: `m${t}`, role: "assistant", content, ...STAMPS, timestamp: t++ }) as unknown as LhMessage;
const result = (toolCallId: string, toolName: string, details: unknown = null, isError = false, text = "ok"): LhMessage =>
	({ id: `m${t}`, role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], details, isError, timestamp: t++ }) as unknown as LhMessage;
const call = (id: string, name: string, args: Record<string, unknown>) => assistant([{ type: "toolCall", id, name, arguments: args }]);
const finalArgs = { type: "final", nodeId: "goal", lead: "Last one.", question: "Solve it alone.", correctAnswer: "…", keyPoints: ["a", "b"], level: "recall", conceptIds: [] };
/** A posed final problem (stamped with the depth it was asked at) and the learner's answer to it. */
const finalAnswered = (id: string, depth?: string): LhMessage[] => [
	call(id, "explain", { ...finalArgs, ...(depth ? { depth } : {}) }),
	result(id, "explain", { kind: "explain", tool: "explain", dontKnow: false, text: "my answer" }),
];
/** One topic's clean finish in a walk, stamped as finish_lesson stamps it. */
const topicFinish = (id: string, skillId: string, walkSkills: string[], depth = "derive"): LhMessage[] => [
	call(id, "finish_lesson", { summary: `Did ${skillId}`, skillId }),
	result(id, "finish_lesson", { skillId, walkSkills, grades: [{ skill: skillId, grade: "good" }], depths: { [skillId]: depth } }),
];
const append = (chatId: string, msgs: LhMessage[]) => chatStore.saveMessages(chatId, [...chatStore.getChat(chatId)!.messages, ...msgs]);
const linkOf = (chatId: string) => chatStore.getChat(chatId)!.course as ChatCourseLink;
const onDiskVersion = (chatId: string) => (JSON.parse(fs.readFileSync(path.join(TMP_DATA, "chats", `${chatId}.json`), "utf-8")) as { version?: number }).version;

function reset() {
	assess.setAssessmentFinderForTests(null);
	lectures.setLectureLinkerForTests(null);
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	fs.rmSync(LEDGER_FILES.skills, { force: true });
	fs.rmSync(LEDGER_FILES.nodes, { force: true });
	courses.clearCourseEvidenceCache();
}

/** An approved class from named skills (`requires` by name); returns the ids by name. */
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

/** Lecture 5 (a week ago) teaches A, B, C (C builds on A); Lecture 6 (in a week) teaches D. B weighs 3. */
function lectureClass() {
	const { courseId, id } = classOf([{ name: "A" }, { name: "B" }, { name: "C", requires: ["A"] }, { name: "D" }]);
	const [a, b, c, d] = [id.A!, id.B!, id.C!, id.D!];
	assert.ok(lectures.createLecture(courseId, { n: 5, title: "Diagonalization", date: inDays(-7), skillIds: [a, b, c] }).ok);
	assert.ok(lectures.createLecture(courseId, { n: 6, title: "Spectral theorem", date: inDays(7), skillIds: [d] }).ok);
	const [l5, l6] = courses.courseView(courseId)!.lecturesProgress!.lectures.map((l) => l.lectureId) as [string, string];
	courses.setCourseSkillWeights(courseId, { [b]: 3 });
	return { courseId, a, b, c, d, l5, l6 };
}

const walkOf = (courseId: string, lectureId: string, timeZone?: string) => courses.createCourseSession(courseId, "learn", undefined, undefined, undefined, false, timeZone, { lectureId, lectureWalk: true });
const topicOf = (courseId: string, lectureId: string, l: number) => courses.courseView(courseId)!.lecturesProgress!.lectures.find((x) => x.lectureId === lectureId)!.topics[l]!;

type Result = { isError?: boolean; content: Array<{ text: string }>; details: unknown };
const engine = (responses: Array<() => ReturnType<typeof fauxAssistantMessage>>) => {
	const faux = createFauxCore({});
	faux.setResponses(responses.map((r) => r()));
	return { model: faux.getModel(), streamFn: faux.streamSimple };
};
const resultsOf = (messages: readonly unknown[]) => (messages as Array<{ role?: string; toolCallId?: string; isError?: boolean; content?: Array<{ text?: string }>; details?: unknown }>).filter((m) => m.role === "toolResult");

describe("finding 1: a walk topic is graded only on its own final problem", () => {
	afterEach(() => installPracticeGrader(null));

	it("the grade hook reads only the current topic's span: no final of its own → no grade and no depth from the previous topic's", async () => {
		const graded: string[] = [];
		installPracticeGrader(async (input) => {
			graded.push(input.skills[0]!.id);
			return { grades: [{ skill: input.skills[0]!.id, grade: "good" }] };
		});
		// topic A's final (asked at derive) and its clean finish; then B's finish with no final problem of B (the gate's
		// refusal cap let it through)
		const span = [...finalAnswered("q1", "derive"), ...topicFinish("fa", "sa", ["sa", "sb"]), call("fb", "finish_lesson", { summary: "s", skillId: "sb" })];
		const msg = span.at(-1) as unknown as { content: Array<{ id: string; type: string; name: string; arguments: unknown }> };
		const out = await lessonGradeHook({ skill: { id: "sa", name: "A" }, walkSkills: [{ id: "sa", name: "A" }, { id: "sb", name: "B" }] })({
			assistantMessage: msg, toolCall: msg.content[0]!, args: {}, result: { content: [], details: { skillId: "sb", walkSkills: ["sa", "sb"], depths: { sb: "recall" } } }, isError: false, context: { systemPrompt: "", messages: span },
		} as never);
		assert.deepEqual(graded, [], "B is never graded on A's final problem");
		const details = out!.details as { noFinal?: boolean; depths?: Record<string, string> };
		assert.equal(details.noFinal, true);
		assert.equal(details.depths?.sb, "recall", "A's posed depth is not stamped on B");
	});

	it("a second finish_lesson in one assistant message is refused (not capped, no attempt); finishes earlier in the turn count", async () => {
		const ids = ["sa", "sb"];
		const walk = { skills: [{ id: "sa", name: "A" }, { id: "sb", name: "B" }] };
		const history = finalAnswered("q1");
		let live: LhMessage[] = [];
		const tool = finishLessonTool({ chatId: "c", chatStore: { getChat: () => ({ messages: history }) as never }, walk, liveMessages: () => live });
		const ctx = { chatId: "c", chatStore: { getChat: () => ({ messages: history }) }, jobStore: {}, spawn: () => {}, lesson: { skill: { id: "sa", name: "A" }, walkSkills: walk.skills } } as unknown as TeacherToolContext;
		const agent = createTeacherAgent(ctx, {
			engine: engine([() => fauxAssistantMessage([fauxToolCall("finish_lesson", { summary: "A", skillId: "sa" }, { id: "f1" }), fauxToolCall("finish_lesson", { summary: "B", skillId: "sb" }, { id: "f2" })], { stopReason: "toolUse" })]),
			tools: { ...bareQuestionTools(), finish_lesson: tool as AgentTool<never> },
			messages: history as never,
		});
		live = agent.state.messages as unknown as LhMessage[];
		await agent.continue().catch(() => {});
		const results = resultsOf(agent.state.messages);
		const f1 = results.find((r) => r.toolCallId === "f1")!;
		const f2 = results.find((r) => r.toolCallId === "f2")!;
		assert.notEqual(f1.isError, true, "the first finish goes through");
		assert.equal(f2.isError, true);
		assert.equal(f2.content?.[0]?.text, session.WALK_SIBLING_FINISH_REASON);
		assert.ok(session.WALK_SIBLING_FINISH_REASON.startsWith(session.WALK_TOPIC_REFUSAL_HEAD), "a topic refusal: no finish attempt");
		// the tool reads the turn's live list: A finished earlier in this turn (not saved yet) is finished
		live = agent.state.messages as unknown as LhMessage[];
		const again = (await tool.execute("f3", { summary: "s", skillId: "sa" } as never, undefined)) as Result;
		assert.match(again.content[0]!.text, /Refused \(topic\): A \[sa\] is already finished in this session\. The next open topic is B \[sb\]\./);
		void ids;
	});
});

describe("finding 2: a walk goes in lecture order, and its open topic is read live", () => {
	beforeEach(reset);

	it("finish_lesson refuses any topic but the open one, naming it; the refusal is no finish attempt", async () => {
		const history = finalAnswered("q1");
		const tool = finishLessonTool({ chatId: "c", chatStore: { getChat: () => ({ messages: history }) as never }, walk: { skills: [{ id: "sa", name: "Eigenvectors" }, { id: "sb", name: "Diagonalize" }] } });
		const out = (await tool.execute("f1", { summary: "s", skillId: "sb" } as never, undefined)) as Result;
		assert.equal(out.isError, true);
		assert.match(out.content[0]!.text, /Refused \(topic\): this lecture walk goes in lecture order, and Diagonalize \[sb\] is not the open topic\. The next open topic is Eigenvectors \[sa\]\./);
		const refused = [call("f1", "finish_lesson", { summary: "s", skillId: "sb" }), result("f1", "finish_lesson", null, true, out.content[0]!.text)];
		assert.equal(finishGateProblem([...history, ...refused], "finish_lesson", "f2"), null, "the answered final problem still stands for the open topic");
	});

	it("a final problem posed after a same-turn finish is stamped with the NEXT topic's depth (courseForTurn reads the topic live)", async () => {
		const { courseId, a, b, l5 } = lectureClass();
		assert.ok(classDepth.setSkillDepths(courseId, { [a]: "recall", [b]: "derive" }).ok);
		const walk = walkOf(courseId, l5);
		assert.ok(walk.ok);
		const chatId = walk.value.id;
		const turn = courses.courseForTurn(chatId)!;
		const stored = chatStore.getChat(chatId)!.messages;
		assert.equal(turn.walkActive!(stored), a, "the turn starts on A");
		// within the turn, A finishes: the open topic is now B, though the store has not seen it yet
		const live = [...stored, ...finalAnswered("q1"), ...topicFinish("fa", a, linkOf(chatId).skillIds)];
		assert.equal(turn.walkActive!(live), b);
		// the teacher, wired as the chat handler wires it, stamps B's final with B's depth
		const ctx = {
			chatId, chatStore, jobStore: {}, spawn: () => {},
			lesson: { skill: turn.lessonSkill!, walkSkills: turn.walkSkills, activeTopic: turn.walkActive, walkTopics: turn.walkTopics, depth: (msgs: readonly LhMessage[]) => turn.depths!()[turn.walkActive?.(msgs) ?? turn.lessonSkill!.id] },
		} as unknown as TeacherToolContext;
		const agent = createTeacherAgent(ctx, {
			engine: engine([() => fauxAssistantMessage([fauxText("Now the last problem on diagonalizing, on your own."), fauxToolCall("explain", { ...finalArgs, previous: "right" } as ToolCall["arguments"], { id: "q2" })], { stopReason: "toolUse" })]),
			messages: live as never,
		});
		await agent.continue().catch(() => {});
		const posed = (agent.state.messages as Array<{ role?: string; content?: Array<{ type: string; id?: string; arguments?: Record<string, unknown> }> }>)
			.flatMap((m) => (m.role === "assistant" ? (m.content ?? []) : []))
			.find((x) => x.type === "toolCall" && x.id === "q2");
		assert.equal(posed?.arguments?.depth, "derive", "B's depth, not A's recall");
		// the per-topic reads: each walk topic carries its own learned prerequisites
		assert.deepEqual(Object.keys(turn.walkTopics ?? {}).sort(), linkOf(chatId).skillIds.slice().sort());
	});

	it("the finish check and coverage line follow the open topic's vocabulary, never another topic's", async () => {
		const vocabulary = (skillId: string, keys: string[], refuse: boolean) => ({ items: keys.map((k) => ({ key: k, name: `Term ${k}`, group: [k] })), refuse, introduced: () => new Set<string>(), skillId });
		// A is finished (stored); B's final is answered; B owes one term with the refusal on
		const history = [...finalAnswered("q1"), ...topicFinish("fa", "sa", ["sa", "sb"]), ...finalAnswered("q2")];
		const walk = { skills: [{ id: "sa", name: "A" }, { id: "sb", name: "B" }] };
		const tool = finishLessonTool({ chatId: "c", chatStore: { getChat: () => ({ messages: history }) as never }, walk });
		const ctx = {
			chatId: "c", chatStore: { getChat: () => ({ messages: history }) }, jobStore: {}, spawn: () => {},
			lesson: { skill: { id: "sa", name: "A" }, walkSkills: walk.skills, vocabulary: vocabulary("sa", ["k1", "k2"], false), walkTopics: { sa: { vocabulary: vocabulary("sa", ["k1", "k2"], false) }, sb: { vocabulary: vocabulary("sb", ["k3"], true) } } },
		} as unknown as TeacherToolContext;
		const agent = createTeacherAgent(ctx, {
			engine: engine([
				() => fauxAssistantMessage([fauxToolCall("finish_lesson", { summary: "B", skillId: "sb" }, { id: "fb1" })], { stopReason: "toolUse" }),
				() => fauxAssistantMessage([fauxToolCall("finish_lesson", { summary: "B", skillId: "sb", deferred: [{ id: "k3", why: "next week" }] }, { id: "fb2" })], { stopReason: "toolUse" }),
			]),
			tools: { ...bareQuestionTools(), finish_lesson: tool as AgentTool<never> },
			messages: history as never,
		});
		await agent.continue().catch(() => {});
		const results = resultsOf(agent.state.messages);
		assert.match(results.find((r) => r.toolCallId === "fb1")!.content![0]!.text!, /Refused \(vocabulary\).*Term k3 \[k3\]/s, "B's own term is checked (it was skipped as another topic's)");
		const clean = results.find((r) => r.toolCallId === "fb2")!;
		assert.notEqual(clean.isError, true);
		assert.deepEqual((clean.details as { coverage?: unknown }).coverage, { total: 1, covered: 0, left: ["Term k3"] }, "B's coverage, not A's two terms");
		// the pure guard: an obligation never stamps its line on another topic's finish
		assert.equal(lessonCoverageAtFinish(vocabulary("sa", ["k1"], false), [], { skillId: "sb" }), null);
		assert.deepEqual(lessonCoverageAtFinish(vocabulary("sa", ["k1"], false), [], { skillId: "sa" }), { total: 1, covered: 0, left: ["Term k1"] });
	});
});

describe("finding 3: older builds never read a multi-topic walk", () => {
	beforeEach(reset);

	it("a multi-topic walk is stamped above an older build's Learn ceiling; other lecture sessions are not", () => {
		assert.ok(LECTURE_WALK_CHAT_VERSION > CURRENT_CHAT_VERSION);
		assert.ok(NEWEST_CHAT_VERSION >= LECTURE_WALK_CHAT_VERSION);
		assert.equal(chatVersionFor({ course: { mode: "learn", skillIds: ["a", "b"], lectureWalk: true } }), LECTURE_WALK_CHAT_VERSION);
		assert.equal(chatVersionFor({ course: { mode: "learn", skillIds: ["a"], lectureWalk: true } }), CURRENT_CHAT_VERSION, "a one-topic walk reads as an ordinary lesson");
		assert.equal(chatVersionFor({ course: { mode: "learn", skillIds: ["a"], lectureId: "lc_1" } }), CURRENT_CHAT_VERSION);
		const { courseId, b, l5 } = lectureClass();
		const walk = walkOf(courseId, l5);
		const one = courses.createCourseSession(courseId, "learn", b, undefined, undefined, false, undefined, { lectureId: l5 });
		assert.ok(walk.ok && one.ok);
		assert.equal(onDiskVersion(walk.value.id), LECTURE_WALK_CHAT_VERSION);
		append(walk.value.id, finalAnswered("q1"));
		assert.equal(onDiskVersion(walk.value.id), LECTURE_WALK_CHAT_VERSION, "kept through later writes");
		assert.equal(onDiskVersion(one.value.id), CURRENT_CHAT_VERSION);
		assert.ok(chatStore.getChat(walk.value.id), "this build reads it");
	});

	it("a sync merge keeps lectureId and lectureWalk when the newer copy lacks them, and the walk's stamp with them", () => {
		const chat = (over: Record<string, unknown>) => JSON.stringify({ id: "chat_1", title: "T", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", messages: [], ...over }, null, "\t");
		const walkLink = { courseId: "c", mode: "learn", skillIds: ["a", "b"], lectureId: "lc_5", lectureWalk: true };
		const { lectureId: _l, lectureWalk: _w, ...bare } = walkLink;
		const merged = mergeFile({ path: "chats/chat_1.json", base: null, prefer: "local", local: chat({ course: walkLink, version: LECTURE_WALK_CHAT_VERSION }), remote: chat({ course: bare, updatedAt: "2026-01-03T00:00:00Z", title: "newer" }) });
		const out = JSON.parse(merged.content!) as { course: ChatCourseLink; version: number; title: string };
		assert.equal(out.title, "newer");
		assert.deepEqual([out.course.lectureId, out.course.lectureWalk, out.version], ["lc_5", true, LECTURE_WALK_CHAT_VERSION]);
		// a one-topic session filed under a lecture keeps its lecture too, at the ordinary stamp
		const oneLink = { courseId: "c", mode: "learn", skillIds: ["a"], lectureId: "lc_5" };
		const one = mergeFile({ path: "chats/chat_1.json", base: null, prefer: "local", local: chat({ course: oneLink, version: CURRENT_CHAT_VERSION }), remote: chat({ course: { courseId: "c", mode: "learn", skillIds: ["a"] }, updatedAt: "2026-01-03T00:00:00Z", version: CURRENT_CHAT_VERSION }) });
		const o = JSON.parse(one.content!) as { course: ChatCourseLink; version: number };
		assert.deepEqual([o.course.lectureId, o.course.lectureWalk, o.version], ["lc_5", undefined, CURRENT_CHAT_VERSION]);
	});
});

describe("finding 4: a skipped topic steers nothing", () => {
	beforeEach(reset);

	it("a skipped topic's prerequisite is not pulled forward, in lectures mode or exam mode", () => {
		// Lecture 1 (a week ago) teaches Y and X (X builds on P); Lecture 2 (in two weeks) teaches P. X weighs 3, P 2. X is skipped.
		const { courseId, id } = classOf([{ name: "P" }, { name: "X", requires: ["P"] }, { name: "Y" }]);
		const [p, x, y] = [id.P!, id.X!, id.Y!];
		assert.ok(lectures.createLecture(courseId, { n: 1, title: "One", date: inDays(-7), skillIds: [y, x] }).ok);
		assert.ok(lectures.createLecture(courseId, { n: 2, title: "Two", date: inDays(14), skillIds: [p] }).ok);
		courses.setCourseSkillWeights(courseId, { [x]: 3, [p]: 2 });
		courseStore.updateCourse(courseId, { skillFocus: { [x]: { state: "skip", updatedAt: new Date().toISOString() } } });
		let view = courses.courseView(courseId)!;
		assert.equal(view.studyFocus!.mode, "lectures");
		assert.equal(view.nextUp[0], y, "lecture 1's open topic leads, not lecture 2's P for the skipped X");
		assert.equal(view.plan.lessons[0], y);
		// a midterm in 5 days on Y and X: exam mode on what is not skipped
		assess.createAssessment(courseId, { kind: "midterm", title: "Midterm", date: inDays(5), skillIds: [y, x] });
		view = courses.courseView(courseId)!;
		assert.equal(view.studyFocus!.mode, "exam");
		assert.equal(view.nextUp[0], y, "P is not in the test's scope through the skipped X");
		assert.equal(view.plan.lessons[0], y);
	});
});

describe("finding 5: a walk's result cards each show their own topic", () => {
	beforeEach(reset);

	it("lessonResult and its route pick a finish by call id or skill; the default stays the newest", async () => {
		const { courseId, a, b, l5 } = lectureClass();
		const walk = walkOf(courseId, l5);
		assert.ok(walk.ok);
		const chatId = walk.value.id;
		const ids = linkOf(chatId).skillIds;
		append(chatId, [...topicFinish("fa", a, ids), ...topicFinish("fb", b, ids)]);
		assert.equal(courses.lessonResult(chatId)!.skill.id, b);
		assert.equal(courses.lessonResult(chatId, { callId: "fa" })!.skill.id, a);
		assert.equal(courses.lessonResult(chatId, { skillId: a })!.skill.id, a);
		assert.equal(courses.lessonResult(chatId, { callId: "nope" }), null, "a finish that is not in the walk: no card, never another topic's");
		const get = (query: string) => lessonResultRoute.GET(new Request(`http://x/api/chats/${chatId}/lesson-result${query}`), { params: Promise.resolve({ id: chatId }) });
		assert.equal(((await (await get("?callId=fa")).json()) as { skill: { id: string } }).skill.id, a);
		assert.equal(((await (await get("")).json()) as { skill: { id: string } }).skill.id, b);
		assert.equal((await get("?callId=nope")).status, 404);
	});
});

describe("finding 6: exam mode reaches only the sessions that prep for that test", () => {
	beforeEach(reset);

	it("a session whose target is another test is not told the exam-mode test's countdown", () => {
		const { courseId, a, d } = lectureClass();
		assess.createAssessment(courseId, { kind: "midterm", title: "Midterm", date: inDays(9), skillIds: [d] });
		assess.createAssessment(courseId, { kind: "exam", title: "Final", date: inDays(45), skillIds: [a] });
		const onA = courses.createCourseSession(courseId, "practice", a);
		const onD = courses.createCourseSession(courseId, "practice", d);
		assert.ok(onA.ok && onD.ok);
		const ga = courses.courseForTurn(onA.value.id)!.sectionData!.grounding;
		assert.deepEqual([ga.target, ga.examModeDaysLeft, ga.examModeTitle], ["Final", undefined, undefined]);
		assert.doesNotMatch(courses.courseForTurn(onA.value.id)!.section, /EXAM MODE/);
		const gd = courses.courseForTurn(onD.value.id)!.sectionData!.grounding;
		assert.deepEqual([gd.target, gd.examModeDaysLeft, gd.examModeTitle], ["Midterm", 9, "Midterm"]);
	});
});

describe("finding 7: a session starts on the learner's day", () => {
	beforeEach(reset);

	it("an exam dated today for the learner (already past on the machine's day) still sets what a walk needs", () => {
		const { courseId, a, b, c, l5 } = lectureClass();
		assert.ok(classDepth.setSkillDepths(courseId, { [a]: "apply" }).ok);
		// every topic of Lecture 5 learned in a first walk: A at apply, B and C at derive
		const done = walkOf(courseId, l5);
		assert.ok(done.ok);
		append(done.value.id, [...topicFinish("fa", a, [a, b, c], "apply"), ...topicFinish("fb", b, [a, b, c]), ...topicFinish("fc", c, [a, b, c])]);
		// the learner's midterm is today in their zone and needs A at derive; on the machine's day it has passed
		const today = todayIn(Date.now(), LEARNER_TZ);
		assert.ok(todayIn(Date.now()) > today, "the machine is ahead of the learner");
		const mid = assess.createAssessment(courseId, { kind: "midterm", title: "Midterm", date: today, skillIds: [a] });
		assert.ok(mid.ok);
		assert.ok(classDepth.setSkillDepths(courseId, { [a]: "derive" }, { assessmentId: mid.value.id }).ok);
		const walk = walkOf(courseId, l5, LEARNER_TZ);
		assert.ok(walk.ok, walk.ok ? "" : walk.error);
		assert.deepEqual(linkOf(walk.value.id).skillIds, [a], "A is still short of the midterm's depth for the learner");
		// the machine's day alone (no zone): the midterm has passed and Lecture 5 is done
		const machine = walkOf(courseId, l5);
		assert.deepEqual(machine.ok ? null : [machine.status, machine.error], [409, "Everything in Lecture 5 is done: practice or review it instead"]);
	});
});

describe("finding 8: a lecture whose topics are all skipped", () => {
	beforeEach(reset);

	it("the walk says they are skipped, not done", () => {
		const { courseId, a, b, c, l5 } = lectureClass();
		const at = new Date().toISOString();
		courseStore.updateCourse(courseId, { skillFocus: { [a]: { state: "skip", updatedAt: at }, [b]: { state: "skip", updatedAt: at }, [c]: { state: "skip", updatedAt: at } } });
		const walk = walkOf(courseId, l5);
		assert.deepEqual(walk.ok ? null : [walk.status, walk.error], [409, "Every topic in Lecture 5 is skipped: un-skip one to study it"]);
	});
});

describe("builder call 1 (revised): a test known only through its lectures triggers exam mode", () => {
	beforeEach(reset);

	it("examModeOf: the lecture scope maps an unmapped test; with none it stays unmapped", () => {
		const next = { id: "as_1", title: "Midterm", date: inDays(3), skillIds: [] as string[] };
		assert.deepEqual(examModeOf(next, 3, ["x", "y"]), { scope: new Set(["x", "y"]) });
		assert.deepEqual(examModeOf(next, 3, []), { unmapped: true });
		assert.deepEqual(examModeOf(next, 3), { unmapped: true });
		assert.equal(examModeOf(next, 15, ["x"]), null, "15 days out: lectures mode");
		assert.deepEqual(examModeOf({ ...next, skillIds: ["z"] }, 3, ["x"]), { scope: new Set(["z"]) }, "its own scope wins");
	});

	it("the class page: a midterm in 3 days with no skills covers the lectures dated up to it; Heaviest gaps, Continue and Today follow", () => {
		const { courseId, a, b, c, d } = lectureClass();
		assess.createAssessment(courseId, { kind: "midterm", title: "Midterm", date: inDays(3) });
		const view = courses.courseView(courseId)!;
		const f = view.studyFocus!;
		assert.deepEqual([f.mode, f.assessmentTitle, f.daysLeft, f.unmappedTest], ["exam", "Midterm", 3, undefined]);
		assert.deepEqual(f.heaviestGaps.map((g) => [g.skillId, g.onNextTest]), [[b, true], [a, true], [c, true], [d, false]], "Lecture 5 is on it, Lecture 6 (after the test) is not");
		assert.equal(f.continue?.skillId, b, "the heaviest gap on the test");
		assert.equal(view.nextUp[0], b);
		assert.equal(view.plan.lessons[0], b);
		// a session on a topic of that scope is told the countdown (no target: the test maps no skills of its own)
		const s = courses.createCourseSession(courseId, "practice", b);
		assert.ok(s.ok);
		assert.equal(courses.courseForTurn(s.value.id)!.sectionData!.grounding.examModeDaysLeft, 3);
		// a class with no lecture dated up to the test and none covered: unmapped, as before
		reset();
		const { courseId: other, id } = classOf([{ name: "Q" }]);
		assert.ok(lectures.createLecture(other, { n: 1, title: "Later", date: inDays(10), skillIds: [id.Q!] }).ok);
		assess.createAssessment(other, { kind: "quiz", title: "Quiz", date: inDays(3) });
		const u = courses.courseView(other)!.studyFocus!;
		assert.deepEqual([u.mode, u.unmappedTest?.title], ["lectures", "Quiz"]);
	});
});

describe("builder call 2 (revised): a topic needs the deeper of the class's depth and its nearest covering test's", () => {
	beforeEach(reset);

	it("a deeper test override raises what a topic needs; a shallower one never lowers the class's", () => {
		const { courseId, a, b, c, l5 } = lectureClass();
		assert.ok(classDepth.setSkillDepths(courseId, { [a]: "apply", [b]: "derive" }).ok);
		const done = walkOf(courseId, l5);
		assert.ok(done.ok);
		append(done.value.id, [...topicFinish("fa", a, [a, b, c], "apply"), ...topicFinish("fb", b, [a, b, c])]);
		assert.deepEqual([topicOf(courseId, l5, 0).depthNeeded, topicOf(courseId, l5, 0).status], ["apply", "got"]);
		// the midterm (in 20 days: lectures mode) needs A at derive, and only recognize of B
		const mid = assess.createAssessment(courseId, { kind: "midterm", title: "Midterm", date: inDays(20), skillIds: [a, b] });
		assert.ok(mid.ok);
		assert.ok(classDepth.setSkillDepths(courseId, { [a]: "derive", [b]: "recognize" }, { assessmentId: mid.value.id }).ok);
		const ta = topicOf(courseId, l5, 0);
		const tb = topicOf(courseId, l5, 1);
		assert.deepEqual([ta.depthNeeded, ta.depthShown, ta.status], ["derive", "apply", "shaky"], "needs X · shown Y reads the deeper need");
		// depth ruling (2026-12-11): the override here is the LEARNER's own (setSkillDepths), so it wins even when shallower;
		// an exams/estimated shallower override never lowers the class's (tests/lecture-astra-fixes.test.ts)
		assert.equal(tb.depthNeeded, "recognize", "the learner's own shallower choice on the test wins");
		const f = courses.courseView(courseId)!.studyFocus!;
		assert.ok(f.heaviestGaps.some((g) => g.skillId === a), "A is a gap again");
		const walk = walkOf(courseId, l5);
		assert.ok(walk.ok);
		assert.equal(linkOf(walk.value.id).skillIds[0], a, "the walk teaches A again");
	});
});
