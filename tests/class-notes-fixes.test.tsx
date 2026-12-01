/**
 * WP11 review 1 (GPT Astra, 2026-11-30): the fixes for its fifteen findings, one describe each, numbered as the review
 * numbers them. A Feedback note and its card land together (claimed turn, request id, rollback on a failed write); the
 * class-notes update carries the full set in force (a compaction cut between two updates); lost-turn recovery ignores a
 * trailing update; skipped skills start nothing; a reveal or surrender concludes honestly; the hint prompts scope the
 * answer ban; focus / skip merges per skill; Feedback over an open question is held for its answer; the Hint call sees a
 * pending class-notes change; focus orders Practice all and the review batch; a re-draft has a card with Undo; a plugin
 * problem takes "I don't know"; the prompts are pinned against the base; a removed note's card reads in the past tense.
 * Deterministic: no real model.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFauxCore, fauxAssistantMessage, fauxText, type FauxResponseStep } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-wp11-fix-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const N = await import("../src/core/class-notes.ts");
const F = await import("../src/core/skill-focus.ts");
const H = await import("../src/core/hints.ts");
const { mergeFile } = await import("../src/core/sync-merge.ts");
const { mergeSkillLines } = await import("../src/core/skills.ts");
const { inputAppends, parseChatInput, ChatInputError } = await import("../src/core/input-events.ts");
const { owesTutorReply, newUserMessage, newClassNotesUpdateMarker, toLlmMessages } = await import("../src/core/native-messages.ts");
const { newCompactionMarker } = await import("../src/core/compaction.ts");
const { buildAnswer, normalizeOptions, resolveCorrect } = await import("../src/core/question-core.ts");
const { skillStore } = await import("../src/store/skills.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { materialStore } = await import("../src/store/materials.ts");
const courses = await import("../src/server/courses.ts");
const notes = await import("../src/server/class-notes.ts");
const changes = await import("../src/server/class-changes.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { handleHintRequest } = await import("../src/server/hint.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { createAskAgent } = await import("../src/agent/ask-agent.ts");
const { agentSystemPrompt } = await import("../src/agent/teacher-agent.ts");
const { askSystemPrompt } = await import("../src/agent/ask-prompt.ts");
const { classFactsTools } = await import("../src/agent/tools/class-facts.ts");
const { concludeTool } = await import("../src/agent/tools/practice.ts");
const { classChangeLines } = await import("../components/class-change-card.tsx");
const { TeachingFeedbackView, FeedbackForm } = await import("../components/session-feedback.tsx");
const { CourseBody } = await import("../components/course-page.tsx");
const courseRoute = await import("../app/api/courses/[id]/route.ts");
const settingsRoute = await import("../app/api/chats/[id]/settings/route.ts");
const undoRoute = await import("../app/api/chats/[id]/class-changes/[toolCallId]/route.ts");
const changesRoute = await import("../app/api/chats/[id]/class-changes/route.ts");

import type { PiEngine } from "../src/agent/models.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { TeachingNote } from "../src/core/class-notes.ts";
type CoursePayload = import("../components/course-page.tsx").CoursePayload;

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

// ─── fixtures (the shapes tests/class-notes.test.tsx uses) ───────────────────

const DAY = 86_400_000;
const T0 = "2026-11-30T10:00:00.000Z";

function reset() {
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	courses.clearCourseEvidenceCache();
}

/** An approved class: a → b (b requires a), c, d (independent). */
function approvedCourse(title = "Anatomy") {
	const course = courseStore.createCourse(title);
	courseStore.updateCourse(course.id, {
		status: "draft",
		draft: {
			createdAt: "t",
			summary: "s",
			skills: [
				{ key: "s1", name: "Bones", statement: "Name the bones of the arm", requires: [], restsOn: [] },
				{ key: "s2", name: "Joints", statement: "Name the joints between them", requires: ["s1"], restsOn: [] },
				{ key: "s3", name: "Muscles", statement: "Name the arm's muscles", requires: [], restsOn: [] },
				{ key: "s4", name: "Nerves", statement: "Name the arm's nerves", requires: [], restsOn: [] },
			],
		},
	});
	const approved = courses.approveCourse(course.id);
	assert.ok(approved.ok);
	const byName = Object.fromEntries(mergeSkillLines(skillStore.readSkillLines()).map((s) => [s.name, s.id]));
	return { courseId: course.id, a: byName.Bones!, b: byName.Joints!, c: byName.Muscles!, d: byName.Nerves! };
}

const ASSISTANT_BASE = { api: "faux", provider: "faux", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse" } as const;

/** A course practice session with one solved problem on `skill`: the skill becomes learned. */
function learn(courseId: string, skill: string, at = Date.now() - DAY) {
	const chat = chatStore.createChat("p", "practice", { courseId, mode: "practice", skillIds: [skill] });
	const messages = [
		{ id: `p1${at}${skill}`, role: "assistant", content: [{ type: "toolCall", id: `pose${at}${skill}`, name: "problem", arguments: { statement: "x", skills: [skill] } }], ...ASSISTANT_BASE, timestamp: at },
		{ id: `p2${at}${skill}`, role: "toolResult", toolCallId: `pose${at}${skill}`, toolName: "problem", content: [{ type: "text", text: "ok" }], isError: false, timestamp: at },
		{ id: `p3${at}${skill}`, role: "assistant", content: [{ type: "toolCall", id: `done${at}${skill}`, name: "conclude", arguments: { outcome: "solved" } }], ...ASSISTANT_BASE, timestamp: at + 1000 },
		{ id: `p4${at}${skill}`, role: "toolResult", toolCallId: `done${at}${skill}`, toolName: "conclude", content: [{ type: "text", text: "ok" }], isError: false, details: { grades: [{ skill, grade: "good" }] }, timestamp: at + 1000 },
	] as unknown as LhMessage[];
	chatStore.saveMessages(chat.id, messages);
	courses.clearCourseEvidenceCache();
}

function pinModel(chatId: string) {
	const settings = chatStore.getChat(chatId)!.settings ?? {};
	chatStore.saveSettings(chatId, { ...settings, model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
}

function scripted(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}
const reply = (text = "Got it: no analogies from now on.") => scripted([fauxAssistantMessage([fauxText(text)])]);

/** One turn on a class chat (an Ask-shaped agent on the handler's own build options, as tests/class-notes.test.tsx does). */
async function runInput(chatId: string, input: unknown, engine: PiEngine): Promise<Response> {
	const req = new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId, input }) });
	const ask = chatStore.getChat(chatId)?.course?.mode === "ask";
	const ack = await handleChatRequest(req, (opts) => createAskAgent(ask ? { classFacts: classFactsTools(changes.classFactsPort(chatId)!) } : {}, { ...opts, engine }));
	if (ack.status !== 200) return ack;
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	else await ack.clone().text();
	return ack;
}

function session(courseId: string, mode: "ask" | "learn" | "practice" | "review" | "placement", skillId?: string) {
	const out = courses.createCourseSession(courseId, mode, skillId);
	assert.ok(out.ok, !out.ok ? out.error : "");
	pinModel(out.value.id);
	return out.value.id;
}

const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
const json = (body: unknown, method = "POST") => new Request("http://test/x", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const getCourse = (id: string) => courseStore.getCourse(id)!;
const liveNotes = (courseId: string) => N.liveTeachingNotes(getCourse(courseId).teachingNotes);
const markers = (chatId: string, type: string) => chatStore.getChat(chatId)!.messages.filter((m) => m.role === "custom" && (m as { customType?: string }).customType === type) as unknown as Array<{ id: string; content: string; details: Record<string, unknown> }>;
const undo = (chatId: string, key: string) => undoRoute.POST(new Request("http://x"), params({ id: chatId, toolCallId: key }));
const statuses = async (chatId: string) => (await (await changesRoute.GET(new Request("http://x"), params({ id: chatId }))).json()) as Record<string, string>;
const note = (over: Partial<TeachingNote> & { id: string; text: string }): TeachingNote => ({ source: "class-page", createdAt: T0, updatedAt: T0, ...over });

const QUIZ = { question: "Which bone is on the thumb side?", options: [{ label: "Radius" }, { label: "Ulna" }, { label: "Humerus" }], correctAnswer: "Radius", explanation: "The radius.", type: "check", nodeId: "n1", level: "recall", conceptIds: [] };
/** A lesson with its quiz question open (the tutor's last message poses it). */
function withOpenQuestion(chatId: string, callId = "quiz1") {
	const msgs = chatStore.getChat(chatId)!.messages;
	chatStore.saveMessages(chatId, [...msgs, { id: `q_${callId}`, role: "assistant", content: [{ type: "toolCall", id: callId, name: "quiz", arguments: QUIZ }], ...ASSISTANT_BASE, timestamp: Date.now() } as unknown as LhMessage]);
}
function quizAnswer(callId = "quiz1") {
	const options = normalizeOptions(QUIZ.options);
	return buildAnswer({ id: callId, kind: "quiz", question: QUIZ.question, mode: "single-select", options, correctIndices: resolveCorrect(QUIZ.correctAnswer, options).indices, explanation: QUIZ.explanation, createdAt: new Date().toISOString() }, { values: ["Radius"] });
}

// ─── 1. a Feedback note and its card land together ───────────────────────────

describe("1. Feedback: the turn is claimed before the note is written; note and card are one idempotent operation", () => {
	beforeEach(reset);

	it("a running turn refuses it with nothing saved", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "practice");
		assert.ok(beginTurn(chatId));
		try {
			const res = await runInput(chatId, { type: "feedback", text: "No analogies", scope: "class", requestId: "req_running_1" }, reply());
			assert.equal(res.status, 409);
		} finally {
			endTurn(chatId);
		}
		assert.deepEqual(liveNotes(courseId), [], "a refusal changes nothing");
		assert.deepEqual(markers(chatId, N.TEACHING_FEEDBACK_MARKER), []);
	});

	it("two tabs at once: one note and one card, never a note without its card", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "practice");
		const [one, two] = await Promise.all([
			runInput(chatId, { type: "feedback", text: "No analogies", scope: "class", requestId: "req_tab_one_1" }, reply()),
			runInput(chatId, { type: "feedback", text: "Shorter problems", scope: "class", requestId: "req_tab_two_1" }, reply()),
		]);
		const ok = [one, two].filter((r) => r.status === 200);
		assert.equal(ok.length, 1, `one wins: ${one.status} / ${two.status}`);
		assert.equal([one, two].filter((r) => r.status === 409).length, 1, "the other is refused");
		const cards = markers(chatId, N.TEACHING_FEEDBACK_MARKER);
		assert.equal(cards.length, 1);
		assert.deepEqual(liveNotes(courseId).map((n) => n.text), [cards[0]!.details.text], "the one note is the one with the card");
	});

	it("a failed chat write takes the note back; the retry (same request id) writes note and card once; a second retry adds nothing", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "practice");
		const input = { type: "feedback", text: "Give me the answer when I say I don't know", scope: "class", requestId: "req_retry_1" };
		const save = chatStore.saveMessages.bind(chatStore);
		let fail = true;
		(chatStore as { saveMessages: typeof chatStore.saveMessages }).saveMessages = (id, messages) => {
			if (fail && messages.some((m) => (m as { customType?: string }).customType === N.TEACHING_FEEDBACK_MARKER)) {
				fail = false;
				throw new Error("disk full");
			}
			save(id, messages);
		};
		try {
			const failed = await runInput(chatId, input, reply());
			assert.equal(failed.status, 500);
			assert.deepEqual(liveNotes(courseId), [], "no orphan note");
			assert.deepEqual(markers(chatId, N.TEACHING_FEEDBACK_MARKER), []);
			const retried = await runInput(chatId, input, reply());
			assert.equal(retried.status, 200);
			const [saved] = liveNotes(courseId);
			assert.equal(saved!.id, notes.feedbackNoteId(chatId, "req_retry_1"), "the note's id comes from the request id");
			assert.equal(liveNotes(courseId).length, 1);
			const [card] = markers(chatId, N.TEACHING_FEEDBACK_MARKER);
			assert.equal(card!.details.requestId, "req_retry_1");
			assert.equal((card!.details.change as { id: string }).id, saved!.id, "the card names the note it wrote");
			assert.equal((await statuses(chatId))[card!.id], "applied", "Undo is offered");
			const again = await runInput(chatId, input, reply());
			assert.equal(again.status, 200);
			assert.equal(liveNotes(courseId).length, 1, "a retry after success adds no note");
			assert.equal(markers(chatId, N.TEACHING_FEEDBACK_MARKER).length, 1, "and no second card");
		} finally {
			(chatStore as { saveMessages: typeof chatStore.saveMessages }).saveMessages = save;
		}
	});

	it("the request id is checked; another chat's id cannot claim the note", () => {
		assert.throws(() => parseChatInput({ type: "feedback", text: "x", scope: "class", requestId: "bad id!" }), ChatInputError);
		assert.equal((parseChatInput({ type: "feedback", text: "x", scope: "class", requestId: "abcdefgh" }) as { requestId?: string }).requestId, "abcdefgh");
		assert.notEqual(notes.feedbackNoteId("chat_a", "req_x_1234"), notes.feedbackNoteId("chat_b", "req_x_1234"));
	});
});

// ─── 2. compaction between two updates ───────────────────────────────────────

describe("2. a class-notes update carries every note in force, so a compaction cut never hides one", () => {
	beforeEach(reset);

	it("A, then B on a later turn, then a cut between the two updates with a summary that omits A: the model still reads A", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "practice");
		notes.addTeachingNote(courseId, { text: "Note A: no analogies", source: "class-page" });
		await runInput(chatId, { type: "text", text: "hi" }, reply("Hello."));
		notes.addTeachingNote(courseId, { text: "Note B: short problems", source: "class-page" });
		await runInput(chatId, { type: "text", text: "next" }, reply("Sure."));
		const [m1, m2] = markers(chatId, N.CLASS_NOTES_UPDATE_MARKER);
		assert.ok(m1 && m2, "two updates");
		assert.match(m2!.content, /New note: "Note B: short problems"/);
		assert.match(m2!.content, /Every teaching note in force for this session now[\s\S]*"Note A: no analogies"[\s\S]*"Note B: short problems"/, "the later update lists both");
		// the cut: keep from the user message right before the second update; the summary never mentions A
		const msgs = chatStore.getChat(chatId)!.messages;
		const at = msgs.findIndex((m) => m.id === m2!.id);
		const firstKept = msgs[at - 1]!;
		assert.equal((firstKept as { role: string }).role, "user");
		const compacted = [...msgs, newCompactionMarker("The learner practised arm bones.", { firstKeptMessageId: firstKept.id } as never)];
		chatStore.saveMessages(chatId, compacted);
		const visible = JSON.stringify(toLlmMessages(compacted as never));
		assert.doesNotMatch(visible, new RegExp(m1!.id), "the first update is behind the cut");
		assert.match(visible, /Note A: no analogies/, "the model still reads A");
		assert.equal(notes.classNotesUpdateFor(chatId, compacted), null, "and the server, rightly, owes nothing more");
	});

	it("a cut that drops the only update re-delivers it, complete", () => {
		const birth = N.classNotesSnapshot([], undefined, "practice");
		const live = [note({ id: "tn_a", text: "A" })];
		const u = N.classNotesUpdate(birth, live, undefined, "practice")!;
		const text = N.classNotesUpdateText(u, "practice");
		assert.match(text, /New note: "A"[\s\S]*in force[\s\S]*- "A"[\s\S]*Material in force: mixed/);
		const removed = N.classNotesUpdateText(N.classNotesUpdate(u.state, [], undefined, "practice")!, "practice");
		assert.match(removed, /No longer in force: "A"[\s\S]*No teaching note of the class is in force for this session now/);
	});
});

// ─── 3. lost-turn recovery ───────────────────────────────────────────────────

describe("3. owesTutorReply ignores a trailing class-notes update", () => {
	it("after a learner message, and after an answered question", () => {
		const user = newUserMessage("hi") as LhMessage;
		const update = newClassNotesUpdateMarker("[x]", { notes: [] }) as LhMessage;
		assert.equal(owesTutorReply([user]), true);
		assert.equal(owesTutorReply([user, update]), true, "the update rides after the input, which is still owed");
		const call = { id: "q", role: "assistant", content: [{ type: "toolCall", id: "quiz1", name: "quiz", arguments: QUIZ }], ...ASSISTANT_BASE, timestamp: 1 } as unknown as LhMessage;
		const answered = inputAppends({ messages: [call] }, { type: "answer", toolCallId: "quiz1", answer: quizAnswer() as never });
		assert.equal(owesTutorReply([call, ...answered, update]), owesTutorReply([call, ...answered]));
		assert.equal(owesTutorReply([call, ...answered, update]), true);
		const tutor = { id: "a", role: "assistant", content: [{ type: "text", text: "ok" }], ...ASSISTANT_BASE, stopReason: "stop", timestamp: 2 } as unknown as LhMessage;
		assert.equal(owesTutorReply([user, tutor, update]), false, "after the tutor's reply nothing is owed");
	});
});

// ─── 4. skipped skills ───────────────────────────────────────────────────────

describe("4. a skipped skill starts no lesson, practice or check; the page shows it as skipped with Un-skip", () => {
	beforeEach(reset);

	it("single ids and sets are refused (409, a clear message); Un-skip on the class PATCH lets them start again", async () => {
		const { courseId, a, c } = approvedCourse();
		learn(courseId, a);
		assert.ok(notes.setSkillFocus(courseId, { [c]: "skip", [a]: "skip" }).ok);
		const lesson = courses.createCourseSession(courseId, "learn", c);
		assert.equal(lesson.ok, false);
		assert.equal(!lesson.ok && lesson.status, 409);
		assert.match(!lesson.ok ? lesson.error : "", /Muscles is skipped in this class\. Un-skip it first/);
		const one = courses.createCourseSession(courseId, "practice", a);
		assert.equal(!one.ok && one.status, 409);
		const set = courses.createCourseSession(courseId, "practice", undefined, undefined, [a, c]);
		assert.equal(!set.ok && set.status, 409);
		assert.match(!set.ok ? set.error : "", /Skipped in this class: (Bones, Muscles|Muscles, Bones)\. Un-skip them first, or leave them out\./);
		const check = courses.createCourseSession(courseId, "check", a);
		assert.equal(!check.ok && check.status, 409);
		// Un-skip from the class page
		const patched = await courseRoute.PATCH(json({ skillFocus: { [c]: null } }, "PATCH"), params({ id: courseId }));
		assert.equal(patched.status, 200);
		assert.ok(courses.createCourseSession(courseId, "learn", c).ok, "un-skipped: it starts");
		assert.equal((await courseRoute.PATCH(json({ skillFocus: { [c]: "later" } }, "PATCH"), params({ id: courseId }))).status, 400);
	});

	it("the class page: a Skipped section with Un-skip, no Learn or Practice for it, never ticked in Choose skills", () => {
		const { courseId, a, c } = approvedCourse();
		learn(courseId, a);
		notes.setSkillFocus(courseId, { [c]: "skip", [a]: "skip" });
		const data = courses.courseView(courseId)! as unknown as CoursePayload;
		const html = renderToStaticMarkup(<CourseBody data={data} busy={false} error={null} onDraft={() => {}} onApprove={() => {}} onStart={() => {}} materialCount={1} onAsk={() => {}} />);
		assert.match(html, /data-testid="course-skipped"[\s\S]*Skipped[\s\S]*Left out of Next up, lessons, practice and reviews/);
		const skipped = html.slice(html.indexOf('data-testid="course-skipped"'));
		assert.match(skipped, new RegExp(`data-testid="skill-${c}"`));
		assert.match(skipped, new RegExp(`data-testid="skill-${a}"`), "a learned skill that is skipped shows there too");
		assert.match(html, new RegExp(`data-testid="skill-skipped-${c}"`), "the row says skipped");
		const known = html.slice(html.indexOf('data-testid="course-known"') >= 0 ? html.indexOf('data-testid="course-known"') : html.length, html.indexOf('data-testid="course-skipped"'));
		assert.doesNotMatch(known, new RegExp(`data-testid="skill-${a}"`), "it shows once");
	});
});

// ─── 5. honest conclusion after a reveal or surrender ────────────────────────

describe("5. after a reveal or \"I don't know\", conclude takes only taught / surrendered, a retest and (a reveal) the recall miss", () => {
	const run = async (gate: { hints?: { size: "reveal" | "cue" | "nudge" }[]; surrendered?: boolean }, input: { outcome: string; missClass: string | null; retest: boolean }) => {
		const tool = concludeTool({ problemActive: true, skills: [], sketch: null, hints: gate.hints ?? [], surrendered: gate.surrendered ?? false } as never);
		return (await tool.execute("c1", { verdict: "v", rung: null, ...input } as never)) as { isError?: boolean; content: Array<{ text?: string }> };
	};
	const refused = (r: { isError?: boolean }) => r.isError === true;

	it("a revealed fact: dismissed, moved on, taught without a retest or with another miss class are refused; taught + cue + retest is accepted", async () => {
		const reveal = { hints: [{ size: "reveal" as const }] };
		assert.ok(refused(await run(reveal, { outcome: "dismissed", missClass: "cue", retest: true })));
		assert.ok(refused(await run(reveal, { outcome: "movedOn", missClass: "cue", retest: true })));
		const noRetest = await run(reveal, { outcome: "taught", missClass: null, retest: false });
		assert.ok(refused(noRetest));
		assert.match(JSON.stringify(noRetest), /retest true[\s\S]*classify the miss as cue/);
		assert.ok(refused(await run(reveal, { outcome: "taught", missClass: "execution", retest: true })));
		assert.ok(refused(await run(reveal, { outcome: "solvedWithHints", missClass: null, retest: false })));
		assert.ok(!refused(await run(reveal, { outcome: "taught", missClass: "cue", retest: true })));
		assert.ok(!refused(await run({ hints: [{ size: "cue" }] }, { outcome: "solvedWithHints", missClass: null, retest: false })), "a cue alone keeps the solve rules");
	});

	it("\"I don't know\": surrendered or taught with a retest and any miss class but none", async () => {
		const gave = { surrendered: true };
		assert.ok(refused(await run(gave, { outcome: "dismissed", missClass: "cue", retest: true })));
		assert.ok(refused(await run(gave, { outcome: "surrendered", missClass: null, retest: true })));
		assert.ok(refused(await run(gave, { outcome: "surrendered", missClass: "execution", retest: false })));
		assert.ok(!refused(await run(gave, { outcome: "surrendered", missClass: "execution", retest: true })));
		assert.ok(!refused(await run(gave, { outcome: "taught", missClass: "cue", retest: true })));
		assert.ok(!refused(await run({}, { outcome: "movedOn", missClass: null, retest: false })), "nothing given: unchanged");
		assert.deepEqual(H.givenConcludeProblems({ outcome: "solved", missClass: null, retest: false }, { revealed: false, surrendered: false }), []);
	});
});

// ─── 6. the hint prompts ─────────────────────────────────────────────────────

describe("6. the answer ban covers reasoning hints and cues only; a recall gap is revealed after one failed cue", () => {
	it("practice and lesson hint prompts, and the doctrine", () => {
		const practice = H.practiceHintPrompt({ n: 2, earlier: [{ size: "cue", text: "It starts with R." }] });
		assert.match(practice, /reveal: a cue already failed \(an earlier hint on this problem was a cue\), they said they don't know or don't remember, or they never met the fact/);
		assert.match(practice, /For a slip, nudge, carry or cue: never the committed solution, the final answer[\s\S]*A reveal is the one exception: it states the fact, even when the fact is the final answer/);
		assert.doesNotMatch(practice, /\nNever the committed solution/, "no unscoped ban left");
		const lesson = H.hintPrompt({ n: 1, earlier: [] });
		assert.match(lesson, /For a REASONING STALL, give it at this level:\n1:[\s\S]*\n3:/);
		assert.match(lesson, /For a RECALL GAP the levels do not apply\. Give ONE retrieval cue[\s\S]*no earlier hint on this question was a cue\. Otherwise REVEAL it[\s\S]*when a cue already failed, when they said they don't know or don't remember, or when they never met it/);
		assert.match(lesson, /For a reasoning hint or a retrieval cue: never a worked step[\s\S]*A reveal for a recall gap is the one exception/);
		assert.doesNotMatch(lesson, /\nNever a worked step/, "no unscoped ban left");
		const doctrine = fs.readFileSync("src/agent/prompts/practice/10-doctrine.md", "utf8");
		assert.match(doctrine, /\*\*Reveal the fact plainly\*\* with a one-line memory hook after one failed cue, when they say they don't know or don't remember, or when they never met it\. The rules against giving the answer govern the ladder's rungs and the retrieval cue only/);
	});
});

// ─── 7. focus / skip sync ────────────────────────────────────────────────────

describe("7. focus / skip merges three-way per skill", () => {
	const merge = (base: unknown, local: unknown, remote: unknown) => {
		const course = (over: Record<string, unknown>, at: string) => ({ id: "course_x", title: "T", createdAt: T0, updatedAt: at, status: "active", skills: [], ...over });
		const out = mergeFile({ kind: "course", path: "courses/course_x.json", base: base === null ? null : JSON.stringify(course(base as never, T0)), local: JSON.stringify(course(local as never, "2026-11-30T11:00:00.000Z")), remote: JSON.stringify(course(remote as never, "2026-11-30T10:30:00.000Z")), prefer: "local" } as never) as { content: string };
		return JSON.parse(out.content).skillFocus as Record<string, { state: string }> | undefined;
	};
	const at = (state: string, t = T0) => ({ state, updatedAt: t });

	it("two offline edits to different skills both stay; a clear racing an edit elsewhere stays cleared", () => {
		const both = merge({}, { skillFocus: { A: at("skip", "2026-11-30T11:00:00.000Z") } }, { skillFocus: { B: at("focus", "2026-11-30T10:30:00.000Z") } });
		assert.deepEqual(Object.fromEntries(Object.entries(both!).map(([k, v]) => [k, v.state])), { A: "skip", B: "focus" });
		const cleared = merge({ skillFocus: { A: at("skip"), B: at("focus") } }, { skillFocus: { B: at("focus") } }, { skillFocus: { A: at("skip"), B: at("skip", "2026-11-30T10:30:00.000Z") } });
		assert.deepEqual(Object.fromEntries(Object.entries(cleared!).map(([k, v]) => [k, v.state])), { B: "skip" }, "A cleared on one device, B changed on the other");
		const allCleared = merge({ skillFocus: { A: at("skip") } }, {}, { skillFocus: { A: at("skip") } });
		assert.equal(allCleared, undefined, "clearing the last one leaves no map");
		const sameSkill = merge({ skillFocus: {} }, { skillFocus: { A: at("skip", "2026-11-30T09:00:00.000Z") } }, { skillFocus: { A: at("focus", "2026-11-30T09:30:00.000Z") } });
		assert.equal(sameSkill!.A!.state, "focus", "both changed one skill: the later stamp wins");
		const noBase = merge(null, { skillFocus: { A: at("skip") } }, { skillFocus: { B: at("focus") } });
		assert.deepEqual(Object.keys(noBase!).sort(), ["A", "B"], "without a base nothing is dropped");
	});
});

// ─── 8. Feedback over an open question ───────────────────────────────────────

describe("8. Feedback works while a question is open: held for the answer, its result kept next to its call", () => {
	beforeEach(reset);

	it("\"This class\": saved and shown at once, no turn; the answer carries it in, after its result; the tutor answers both", async () => {
		const { courseId, b } = approvedCourse();
		const chatId = session(courseId, "learn", courses.courseView(courseId)!.nextUp.find((id) => id !== b));
		withOpenQuestion(chatId);
		const before = chatStore.getChat(chatId)!.messages.length;
		const res = await runInput(chatId, { type: "feedback", text: "Stop explaining with analogies", scope: "class", requestId: "req_held_1" }, reply());
		assert.equal(res.status, 200);
		assert.equal(chatStore.getChat(chatId)!.messages.length, before, "nothing joins the transcript while the question is open");
		assert.deepEqual(liveNotes(courseId).map((n) => n.text), ["Stop explaining with analogies"], "saved to the class at once");
		const held = chatStore.getChat(chatId)!.settings!.heldFeedback!;
		assert.equal(held.length, 1);
		assert.equal((await statuses(chatId))[held[0]!.id], "applied", "its card has Undo already");
		// a replace-whole settings write cannot erase it
		assert.equal((await settingsRoute.PUT(json({ pace: "crash" }, "PUT"), params({ id: chatId }))).status, 200);
		assert.equal(chatStore.getChat(chatId)!.settings!.heldFeedback!.length, 1);
		pinModel(chatId); // (that replace-whole write dropped the test's model pin)
		// the same Feedback again (a retry) changes nothing
		await runInput(chatId, { type: "feedback", text: "Stop explaining with analogies", scope: "class", requestId: "req_held_1" }, reply());
		assert.equal(chatStore.getChat(chatId)!.settings!.heldFeedback!.length, 1);
		assert.equal(liveNotes(courseId).length, 1);
		// the answer
		const ack = await runInput(chatId, { type: "answer", toolCallId: "quiz1", answer: quizAnswer() }, reply("Right, the radius. Got it: no analogies."));
		assert.equal(ack.status, 200, await ack.clone().text());
		const msgs = chatStore.getChat(chatId)!.messages;
		const call = msgs.findIndex((m) => m.id === "q_quiz1");
		assert.equal((msgs[call + 1] as { role: string; toolCallId?: string }).role, "toolResult", "the result stays next to its call");
		assert.equal((msgs[call + 2] as { customType?: string }).customType, N.TEACHING_FEEDBACK_MARKER, "the Feedback follows the result");
		assert.equal(msgs[call + 2]!.id, held[0]!.id, "the same card (the same Undo key)");
		assert.deepEqual(markers(chatId, N.CLASS_NOTES_UPDATE_MARKER), [], "its own note is not delivered back");
		assert.equal((msgs.at(-1) as { role: string }).role, "assistant", "the tutor answered");
		assert.equal(chatStore.getChat(chatId)!.settings!.heldFeedback, undefined, "released");
		assert.equal((await undo(chatId, held[0]!.id)).status, 200);
		assert.deepEqual(liveNotes(courseId), []);
	});

	it("\"Only this session\" is held too; a refusal of the hold changes nothing", async () => {
		const { courseId, b } = approvedCourse();
		const chatId = session(courseId, "learn", courses.courseView(courseId)!.nextUp.find((id) => id !== b));
		withOpenQuestion(chatId);
		assert.ok(beginTurn(chatId));
		try {
			assert.equal((await runInput(chatId, { type: "feedback", text: "x", scope: "class", requestId: "req_held_busy" }, reply())).status, 409);
		} finally {
			endTurn(chatId);
		}
		assert.deepEqual(liveNotes(courseId), []);
		assert.equal((await runInput(chatId, { type: "feedback", text: "Slower today", scope: "session", requestId: "req_held_2" }, reply())).status, 200);
		assert.equal((chatStore.getChat(chatId)!.settings!.heldFeedback![0]!.details as { scope?: string }).scope, "session");
		assert.deepEqual(liveNotes(courseId), []);
		assert.throws(() => inputAppends(chatStore.getChat(chatId)!, { type: "feedback", text: "x", scope: "session" }), /open question/, "never appended next to the open call");
	});

	it("the popover says it waits for the answer; the held card says so", () => {
		assert.match(renderToStaticMarkup(<FeedbackForm mode="learn" heldForQuestion onSave={() => {}} onCancel={() => {}} />), /data-testid="feedback-held"[^>]*>The question stays open with your answer\. The tutor reads this with it\./);
		assert.match(renderToStaticMarkup(<TeachingFeedbackView data={{ text: "x", scope: "class" }} status="applied" held onUndo={() => {}} />), /The tutor reads it with your answer to the open question\./);
	});
});

// ─── 9. the Hint call sees a pending change ──────────────────────────────────

describe("9. the Hint side call includes a class-notes change not yet delivered, without consuming it", () => {
	beforeEach(reset);

	it("edit a note in Short question, press Hint on the waiting problem: the hint call reads it; the next main turn still delivers it", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "practice");
		const pose = [
			{ id: "m_pose", role: "assistant", timestamp: 2, ...ASSISTANT_BASE, content: [{ type: "toolCall", id: "pc1", name: "problem", arguments: { statement: "Name the bone on the thumb side.", mode: "recall", modelSolution: "The radius." } }] },
			{ id: "m_pose_r", role: "toolResult", toolCallId: "pc1", toolName: "problem", content: [{ type: "text", text: "ok" }], details: { ok: true }, isError: false, timestamp: 3 },
		] as unknown as LhMessage[];
		chatStore.saveMessages(chatId, [...chatStore.getChat(chatId)!.messages, ...pose]);
		notes.addTeachingNote(courseId, { text: "Hints: give the first letter", source: "short-question" });
		const contexts: unknown[] = [];
		const faux = createFauxCore({});
		faux.setResponses([((ctx: unknown) => (contexts.push(ctx), fauxAssistantMessage([fauxText("SIZE: cue\nIt starts with R.")]))) as never]);
		const res = await handleHintRequest(chatId, { toolCallId: "pc1" }, { model: faux.getModel(), streamFn: faux.streamSimple });
		assert.equal(res.status, 200, await res.clone().text());
		assert.match(JSON.stringify(contexts[0]), /Hints: give the first letter/, "the hint call follows the new note");
		assert.deepEqual(markers(chatId, N.CLASS_NOTES_UPDATE_MARKER), [], "nothing was delivered by the hint");
		await runInput(chatId, { type: "thinking", problemCallId: "pc1", text: "radius?" }, reply("Yes."));
		assert.equal(markers(chatId, N.CLASS_NOTES_UPDATE_MARKER).length, 1, "the main turn delivers it as usual");
	});
});

// ─── 10. focus orders Practice all and the review batch ─────────────────────

describe("10. focus goes first in Practice all and in the review batch", () => {
	beforeEach(reset);

	it("Practice all: the focused skill first, every time", () => {
		const { courseId, a, c, d } = approvedCourse();
		learn(courseId, a);
		learn(courseId, c);
		learn(courseId, d);
		notes.setSkillFocus(courseId, { [d]: "focus" });
		for (let i = 0; i < 6; i++) {
			const out = courses.createCourseSession(courseId, "practice");
			assert.ok(out.ok);
			assert.equal(chatStore.getChat(out.value.id)!.course!.skillIds[0], d);
		}
	});

	it("the review batch: a focused due skill is taken first, the batch keeps its size", () => {
		assert.deepEqual(F.focusedReviewBatch(["s1", "s2", "s3"], ["s1", "s2", "s3", "s4", "s5"], new Set(["s5"])), ["s5", "s1", "s2"]);
		assert.deepEqual(F.focusedReviewBatch(["s1", "s2", "s3"], ["s1", "s2", "s3", "s4"], new Set(["s2", "s4"])), ["s2", "s4", "s1"], "focused in the pick's order, then the pool's");
		assert.deepEqual(F.focusedReviewBatch(["s1", "s2"], ["s1", "s2"], new Set()), ["s1", "s2"], "no focus: unchanged");
		assert.deepEqual(F.focusedReviewBatch(["s1", "s2"], ["s1", "s2", "s3"], new Set(["x"])), ["s1", "s2"], "a focused skill not due: unchanged");
	});
});

// ─── 11. a re-draft's card and Undo ──────────────────────────────────────────

describe("11. skill_map_redraft has a change card; Undo cancels the request or restores the earlier proposal", () => {
	beforeEach(reset);

	const classWithFile = () => {
		const ids = approvedCourse();
		const m = materialStore.add(ids.courseId, { kind: "text", name: "Syllabus.md", ext: ".md", bytes: new TextEncoder().encode("# Arm\n") });
		materialStore.update(ids.courseId, m.id, { status: "ready", profile: "P" });
		return ids;
	};

	it("the card names the request; Undo while it runs cancels it and the class is as before", async () => {
		const { courseId } = classWithFile();
		const chatId = session(courseId, "ask");
		const tools = classFactsTools(changes.classFactsPort(chatId)!);
		const out = await tools.skill_map_redraft!.execute("rd1", { instruction: "I want to learn the hand too" });
		const change = (out.details as { change: { kind: string; requestId: string; previous: unknown } }).change;
		assert.equal(change.kind, "redraft");
		assert.equal(change.previous, null);
		// class redesign phase 1: the new map activates as it lands
		assert.match((out.content[0] as { text: string }).text, /becomes the class's map as soon as it is ready/);
		assert.equal(courses.draftRequestState(courseId, change.requestId), "running");
		assert.deepEqual(classChangeLines(change as never), { eyebrow: "Skill map · Re-draft", title: "I want to learn the hand too", lines: ["Becomes the class's map as soon as it is ready (Skill map); Undo stops it while it drafts"] });
		// the card's status and Undo read the tool result from the record (read at once: with no model in tests the run
		// settles within a few ticks)
		const msgs = chatStore.getChat(chatId)!.messages;
		chatStore.saveMessages(chatId, [...msgs, { id: "r1", role: "toolResult", toolCallId: "rd1", toolName: "skill_map_redraft", content: out.content, details: out.details, isError: false, timestamp: Date.now() } as unknown as LhMessage]);
		assert.equal(changes.classChangeStatuses(chatId).rd1, "applied");
		assert.ok(changes.undoClassChange(chatId, "rd1").ok, "Undo while it runs");
		assert.equal(courses.courseDrafting(courseId), false, "cancelled");
		assert.equal(getCourse(courseId).status, "active");
		assert.equal(getCourse(courseId).draft, undefined);
		assert.equal((await statuses(chatId)).rd1, "changed");
		assert.equal((await undo(chatId, "rd1")).status, 409);
	});

	it("its proposal waiting: Undo puts back the proposal that waited before; once replaced or approved, no Undo", () => {
		const { courseId } = classWithFile();
		const previous = { createdAt: "t0", summary: "older", skills: [] };
		courseStore.updateCourse(courseId, { draft: { createdAt: "t1", summary: "from the request", requestId: "rd_x", skills: [] } });
		assert.equal(courses.draftRequestState(courseId, "rd_x"), "waiting");
		const undone = courses.undoDraftRequest(courseId, "rd_x", previous);
		assert.ok(undone.ok);
		assert.equal(getCourse(courseId).draft!.summary, "older");
		assert.equal(courses.draftRequestState(courseId, "rd_x"), "gone");
		assert.equal(courses.undoDraftRequest(courseId, "rd_x", previous).ok, false);
	});
});

// ─── 12. "I don't know" on a plugin problem ──────────────────────────────────

describe("12. a plugin problem takes \"I don't know\" without its editor, for its exact occurrence", () => {
	const snapshot = { protocolVersion: 1, problemId: "problem-one", pluginId: "example", typeId: "code", label: "Code", contractVersion: 1, input: { statement: "Code", mode: "composition", modelSolution: "s", payload: {} }, problemSchema: {}, submissionSchema: { type: "string" }, requiresSubmissionRefinement: false, requiresProcessing: false };
	const record = { kind: "practice", messages: [
		{ id: "pose", role: "assistant", ...ASSISTANT_BASE, content: [{ type: "toolCall", id: "call", name: "code_problem", arguments: snapshot.input }] },
		{ id: "ack", role: "toolResult", toolCallId: "call", toolName: "code_problem", content: [], isError: false, details: { pluginProblem: snapshot } },
	] as unknown as LhMessage[] };
	const occurrence = { messageId: "pose", contentIndex: 0, toolCallId: "call", toolName: "code_problem" };

	it("accepted with the occurrence (text only); refused without it, with images, or as a plain thinking", () => {
		const out = inputAppends(record, parseChatInput({ type: "thinking", problemCallId: "call", occurrence, text: "no idea", surrender: true }));
		const marker = out.at(-1) as { customType?: string; details?: { surrender?: boolean } };
		assert.equal(marker.customType, "practice-thinking");
		assert.equal(marker.details!.surrender, true);
		assert.throws(() => inputAppends(record, parseChatInput({ type: "thinking", problemCallId: "call", text: "", surrender: true })), /exact occurrence/);
		assert.throws(() => inputAppends(record, parseChatInput({ type: "thinking", problemCallId: "call", occurrence: { ...occurrence, messageId: "other" }, text: "", surrender: true })), /no longer active/);
		assert.throws(() => inputAppends(record, parseChatInput({ type: "thinking", problemCallId: "call", occurrence, text: "my answer" })), /registered submission editor/);
	});
});

// ─── 14. the prompts against the base ────────────────────────────────────────

describe("14. prompt digests: identical to the base (eea43fe3) apart from the WP11 doctrine and Ask fragments", () => {
	const sha = (s: string) => createHash("sha256").update(s).digest("hex");
	const fixture = (name: string) => fs.readFileSync(`tests/fixtures/wp11-prompt-base/${name}`, "utf8");
	const now = (file: string) => fs.readFileSync(`src/agent/prompts/${file}`, "utf8");
	/** The base's own prompt digests (computed on eea43fe3 with these exact calls). */
	const BASE = {
		prober: "e89c7f740dff261c1853f4202852e7d41ff5b4e9b0e4516c843e176a8b7dc17a",
		teacher: "5ffcee63073b28196e64f0a9b7747a21b6e05b60fdbbd96610fa5ce5a83aea81",
		practice: "d0d86424eb9cc8ef0d4af43afe26e665936c4eab9fb7add2dbc7fcb237ac4374",
		placement: "bc5d8d5ba97c0409c844d30d2f70f233979da5ff27b15fde0f3a31618c68d6df",
		ask: "9eca6a5e0c1f4234e1deb2c09881111f815c0cf5e4e250b564d45785107834fd",
	};
	const learner = "<learner>\nL\n</learner>";
	const askPrompt = (tools: string[]) => askSystemPrompt({ caps: { tools, sources: { pdf: false, other: true, notes: false } }, now: Date.parse("2026-11-30T10:00:00Z"), timeZone: "UTC" });
	/** The intended edits, undone: each changed fragment's text replaced by its base text. */
	const undoEdits = (prompt: string, edits: Array<[current: string, base: string]>) =>
		edits.reduce((p, [cur, base]) => {
			const at = p.indexOf(cur.trim());
			assert.ok(at >= 0, "the fragment is in the prompt as it is on disk");
			return p.slice(0, at) + base.trim() + p.slice(at + cur.trim().length);
		}, prompt);

	it("no class notes: the prober and placement prompts are the base's byte for byte; the teacher's only moved by the class redesign's depth edits", () => {
		for (const kind of ["prober", "placement"] as const) assert.equal(sha(agentSystemPrompt(kind, { learner })), BASE[kind], kind);
		// class redesign phase 1 (S3): 05-method and 10-planning learned the required depth on purpose; undone, it is the base
		const teacher = agentSystemPrompt("teacher", { learner });
		assert.notEqual(sha(teacher), BASE.teacher, "the depth edits changed the teacher on purpose");
		const cr1 = (name: string) => fs.readFileSync(`tests/fixtures/cr1-prompt-base/${name}`, "utf8");
		const back = undoEdits(teacher, [
			[now("teacher/05-method.md"), cr1("teacher-05-method.md")],
			[now("teacher/10-planning.md"), cr1("teacher-10-planning.md")],
			[now("teacher/30-question-principles.md"), cr1("teacher-30-question-principles.md")],
		]);
		assert.equal(sha(back), BASE.teacher, "nothing else in the teacher prompt moved");
		assert.equal(sha(agentSystemPrompt("practice", { learner, classNotes: "" })), sha(agentSystemPrompt("practice", { learner })));
	});

	it("the practice prompt is the base plus exactly the doctrine §VI and short-session edits (the latter also carries the class redesign's depth and format line)", () => {
		const current = agentSystemPrompt("practice", { learner });
		assert.notEqual(sha(current), BASE.practice, "the doctrine changed on purpose");
		const back = undoEdits(current, [
			[now("practice/10-doctrine.md"), fixture("practice-10-doctrine.md")],
			[now("practice/30-short-sessions.md"), fixture("practice-30-short-sessions.md")],
		]);
		assert.equal(sha(back), BASE.practice, "nothing else in the practice prompt moved");
	});

	it("Short question with the base's tools is the base plus the class-page refusal edit; the WP11 tools add one fragment", () => {
		const baseTools = ["material_search", "assessment_save", "assessments_list", "record_self_report", "class_update"];
		const current = askPrompt(baseTools);
		assert.equal(sha(undoEdits(current, [[now("ask/42-class-page.md"), fixture("ask-42-class-page.md")]])), BASE.ask);
		const withTeaching = askPrompt([...baseTools, "class_note_save"]);
		const fragment = now("ask/43-teaching.md").trim();
		assert.ok(withTeaching.includes(fragment));
		assert.equal(withTeaching.replace(`\n\n---\n\n${fragment}`, ""), current, "the teaching tools add their fragment (and its separator) and nothing else");
	});
});

// ─── 15. a removed note's card ───────────────────────────────────────────────

describe("15. a removed note's card speaks in the past tense", () => {
	it("Short question's card and the Feedback card after Undo", () => {
		const removed = classChangeLines({ kind: "teaching-note", courseId: "c", action: "removed", before: { text: "No analogies" }, after: null });
		assert.deepEqual(removed.lines, ["Sessions of this class no longer follow it"]);
		assert.doesNotMatch(JSON.stringify(removed), /follows it/);
		assert.deepEqual(classChangeLines({ kind: "teaching-note", courseId: "c", action: "removed", before: { text: "x", mode: "practice" }, after: null }).lines, ["Was followed only in practice; no session follows it now"]);
		assert.deepEqual(classChangeLines({ kind: "teaching-note", courseId: "c", action: "added", before: null, after: { text: "x" } }).lines, ["Every session of this class follows it"]);
		const undone = renderToStaticMarkup(<TeachingFeedbackView data={{ text: "x", scope: "class" }} status="undone" onUndo={() => {}} />);
		assert.match(undone, /No longer in the class notes/);
		assert.doesNotMatch(undone, /follows it/);
	});
});
