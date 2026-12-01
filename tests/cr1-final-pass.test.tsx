/**
 * Class redesign phase 1, final pass (2026-11-30): the S4 review's fixes on the merged branch, and the last leftovers.
 *
 *   1  a class Feedback the tutor did not apply (prose only, a provider error, Stop, held then finished) is kept as a
 *      teaching note with a deterministic id and its card's Undo; a Retry's feedback_apply supersedes it
 *   2  two changes naming one thing by different names are refused before any write
 *   3  "lowered below the exams" is said on every path (feedback_apply on an assessment, skill_depth_set, the page),
 *      against the assessment's evidence, else the class's, incl. the exams kept under a learner entry
 *   4  a rollback step that fails is reported; Undo all checks every change before writing any
 *   5  the change cards' read gate and optimistic statuses
 *   6  pace / problem size reset to the class default in the running session; language reaches it
 *   7  prompts and the tool schema (over-teach wording, one routing, no scope in Short question)
 *   8  a material kind the session set itself is not echoed back; a compaction cut re-delivers a note it wrote
 *   9  no-op changes make no card
 *   11 validation
 *   leftovers: conditions Undo restores absence; locked rows offer Check; page Undo survives a restart
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cr1-final-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const FC = await import("../src/core/feedback-changes.ts");
const N = await import("../src/core/class-notes.ts");
const { mergeSkillLines } = await import("../src/core/skills.ts");
const { newCompactionMarker } = await import("../src/core/compaction.ts");
const { feedbackMarkerFor } = await import("../src/core/input-events.ts");
const { mergeFile } = await import("../src/core/sync-merge.ts");
const { skillStore } = await import("../src/store/skills.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { settingsStore } = await import("../src/store/settings.ts");
const courses = await import("../src/server/courses.ts");
const assessments = await import("../src/server/assessments.ts");
const notes = await import("../src/server/class-notes.ts");
const changes = await import("../src/server/class-changes.ts");
const classDepth = await import("../src/server/class-depth.ts");
const fallback = await import("../src/server/feedback-fallback.ts");
const { feedbackPortFor } = await import("../src/server/feedback-apply.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createAskAgent } = await import("../src/agent/ask-agent.ts");
const { askSystemPrompt } = await import("../src/agent/ask-prompt.ts");
const { classFactsTools, feedbackApplyTool } = await import("../src/agent/tools/class-facts.ts");
const { cardReadGate, statusesAfterRead, statusesAfterUndo } = await import("../components/class-change-card.tsx");
const { TeachingFeedbackView, FeedbackForm } = await import("../components/session-feedback.tsx");
const undoRoute = await import("../app/api/chats/[id]/class-changes/[toolCallId]/route.ts");
const changesRoute = await import("../app/api/chats/[id]/class-changes/route.ts");
const depthRoute = await import("../app/api/courses/[id]/skill-depths/route.ts");

import type { PiEngine } from "../src/agent/models.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

// ─── fixtures (as tests/feedback-router.test.tsx) ────────────────────────────

const T0 = "2026-11-30T10:00:00.000Z";

function reset() {
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	courses.clearCourseEvidenceCache();
	const record = settingsStore.readSettings();
	if (record?.learner) {
		const { learner: _l, ...rest } = record;
		settingsStore.writeSettings(rest);
	}
}

function approvedCourse() {
	const course = courseStore.createCourse("Biochemistry");
	courseStore.updateCourse(course.id, {
		status: "draft",
		draft: {
			createdAt: "t",
			summary: "s",
			skills: [
				{ key: "s1", name: "Krebs cycle steps", statement: "Name the steps of the Krebs cycle", requires: [], restsOn: [] },
				{ key: "s2", name: "Glycolysis", statement: "Trace glycolysis", requires: ["s1"], restsOn: [] },
				{ key: "s3", name: "Enzyme kinetics", statement: "Use Michaelis-Menten", requires: [], restsOn: [] },
			],
		},
	});
	assert.ok(courses.approveCourse(course.id).ok);
	const byName = Object.fromEntries(mergeSkillLines(skillStore.readSkillLines()).map((s) => [s.name, s.id]));
	return { courseId: course.id, a: byName["Krebs cycle steps"]!, b: byName.Glycolysis!, c: byName["Enzyme kinetics"]! };
}

function pinModel(chatId: string) {
	const settings = chatStore.getChat(chatId)!.settings ?? {};
	chatStore.saveSettings(chatId, { ...settings, model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
}

function scripted(steps: FauxResponseStep[]): PiEngine & { faux: ReturnType<typeof createFauxCore> } {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple, faux };
}

const applying = (changesArg: Array<Record<string, unknown>>, id: string, scope?: "class" | "session", reply = "Got it: done.") =>
	scripted([fauxAssistantMessage([fauxToolCall("feedback_apply", { ...(scope ? { scope } : {}), changes: changesArg } as Parameters<typeof fauxToolCall>[1], { id })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText(reply)])]);
const prose = (text = "Got it: I'll keep it shorter.") => scripted([fauxAssistantMessage([fauxText(text)])]);
const failing = () => scripted([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider overloaded" })]);

async function runInput(chatId: string, input: unknown, engine: PiEngine): Promise<Response> {
	const req = new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId, input }) });
	const ask = chatStore.getChat(chatId)?.course?.mode === "ask";
	const ack = await handleChatRequest(req, (opts) => createAskAgent(ask ? { classFacts: classFactsTools(changes.classFactsPort(chatId)!) } : {}, { ...opts, engine }));
	if (ack.status !== 200) return ack;
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	return ack;
}

function session(courseId: string, mode: "ask" | "learn" | "practice" | "review", skillId?: string) {
	const out = courses.createCourseSession(courseId, mode, skillId ?? (mode === "practice" ? getCourse(courseId).skills[0] : undefined));
	assert.ok(out.ok, !out.ok ? out.error : "");
	pinModel(out.value.id);
	return out.value.id;
}

const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
const getCourse = (id: string) => courseStore.getCourse(id)!;
const liveNotes = (courseId: string) => N.liveTeachingNotes(getCourse(courseId).teachingNotes);
const undo = (chatId: string, key: string) => undoRoute.POST(new Request("http://x"), params({ id: chatId, toolCallId: key }));
const statuses = async (chatId: string) => (await (await changesRoute.GET(new Request("http://x"), params({ id: chatId }))).json()) as Record<string, string>;
const feedbackMarkers = (chatId: string) => chatStore.getChat(chatId)!.messages.filter((m) => m.role === "custom" && (m as { customType?: string }).customType === N.TEACHING_FEEDBACK_MARKER) as unknown as Array<{ id: string; details: Record<string, unknown> }>;
const toolResult = (chatId: string, id: string) =>
	(chatStore.getChat(chatId)!.messages as unknown as Array<{ role: string; toolCallId?: string; isError?: boolean; details?: { changes?: Array<Record<string, unknown>>; alreadySet?: string[] }; content?: Array<{ text?: string }> }>).find((m) => m.role === "toolResult" && m.toolCallId === id)!;
const resultText = (chatId: string, id: string) => toolResult(chatId, id).content!.map((c) => c.text).join("");
const json = (body: unknown) => new Request("http://x", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// ─── 1. a class Feedback is never lost ───────────────────────────────────────

describe("1. a class Feedback the tutor did not apply is kept as a teaching note", () => {
	beforeEach(reset);

	it("a reply in prose only: the note (deterministic id), the card with Undo; settling again adds nothing", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		assert.equal((await runInput(chatId, { type: "feedback", text: "Shorter explanations please", scope: "class", onlyThisMode: true, requestId: "req_prose_1" }, prose())).status, 200);
		const live = liveNotes(courseId);
		assert.deepEqual(live.map((n) => [n.id, n.text, n.source, n.mode, n.chatId]), [[notes.feedbackNoteId(chatId, "req_prose_1"), "Shorter explanations please", "session", "practice", chatId]]);
		const [marker] = feedbackMarkers(chatId);
		assert.equal(marker!.details.fallback, true);
		assert.equal((marker!.details.change as { id: string }).id, live[0]!.id);
		assert.equal((await statuses(chatId))[marker!.id], "applied", "its card has Undo");
		assert.equal(fallback.settleClassFeedback(chatId, new Set()), false, "a second settle changes nothing");
		assert.equal(liveNotes(courseId).length, 1);
		const html = renderToStaticMarkup(<TeachingFeedbackView data={marker!.details as never} status="applied" onUndo={() => {}} />);
		assert.match(html, /Feedback · Saved as a class note[\s\S]*Shorter explanations please[\s\S]*didn&#x27;t change any setting for it, so your words were kept as a teaching note[\s\S]*teaching-feedback-undo/);
		assert.equal((await undo(chatId, marker!.id)).status, 200);
		assert.deepEqual(liveNotes(courseId), []);
	});

	it("a session-only Feedback, or one the tutor applied, saves no fallback", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "feedback", text: "Slower today", scope: "session", requestId: "req_sess_f" }, prose());
		assert.deepEqual(liveNotes(courseId), []);
		await runInput(chatId, { type: "feedback", text: "No analogies", scope: "class", requestId: "req_applied_f" }, applying([{ kind: "note", text: "No analogies" }], "fb_ok"));
		assert.deepEqual(liveNotes(courseId).map((n) => n.text), ["No analogies"], "only the tutor's own note");
		assert.equal(feedbackMarkers(chatId).at(-1)!.details.change, undefined);
	});

	it("a provider error: kept; the Retry's feedback_apply supersedes the fallback note (removed, the marker says so)", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "feedback", text: "Go faster", scope: "class", requestId: "req_err_1" }, failing());
		const kept = liveNotes(courseId);
		assert.deepEqual(kept.map((n) => n.text), ["Go faster"], "kept despite the failure");
		const marker = feedbackMarkers(chatId)[0]!;
		assert.equal(marker.details.fallback, true);
		const ack = await runInput(chatId, { type: "retry" }, applying([{ kind: "setting", field: "pace", value: "crash" }], "fb_retry"));
		assert.equal(ack.status, 200, await ack.clone().text());
		assert.equal(getCourse(courseId).pace, "crash", "the tutor's own change");
		assert.deepEqual(liveNotes(courseId), [], "the fallback note is superseded");
		const after = feedbackMarkers(chatId)[0]!;
		assert.equal(after.details.change, undefined);
		assert.equal(after.details.superseded, true);
		assert.equal((await statuses(chatId)).fb_retry, "applied");
	});

	it("Stop (an aborted reply): kept; the next message's feedback_apply supersedes it", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "feedback", text: "Exam-sized problems", scope: "class", requestId: "req_stop_1" }, scripted([fauxAssistantMessage([fauxText("Got it")], { stopReason: "aborted" })]));
		assert.deepEqual(liveNotes(courseId).map((n) => n.text), ["Exam-sized problems"]);
		await runInput(chatId, { type: "text", text: "you stopped — please apply it" }, applying([{ kind: "setting", field: "difficulty", value: "exam" }], "fb_after_stop"));
		assert.equal(getCourse(courseId).difficulty, "exam");
		assert.deepEqual(liveNotes(courseId), [], "superseded: no finished reply came between");
	});

	it("a finished reply in between: a later feedback_apply does not take the note back", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "feedback", text: "No analogies", scope: "class", requestId: "req_keep_1" }, prose());
		await runInput(chatId, { type: "text", text: "and go faster" }, applying([{ kind: "setting", field: "pace", value: "crash" }], "fb_later"));
		assert.deepEqual(liveNotes(courseId).map((n) => n.text), ["No analogies"]);
	});

	it("held over a question, then read by a prose-only reply: kept; held in a session that is finished: kept at once", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		// held: the marker waits in the chat's settings
		const marker = feedbackMarkerFor({ type: "feedback", text: "Fewer hints", scope: "class", requestId: "req_held_f" }, chatStore.getChat(chatId)!.course);
		assert.ok(notes.holdFeedback(chatId, marker));
		assert.equal(fallback.settleClassFeedback(chatId, new Set()), false, "a session still open: it waits for the answer");
		assert.deepEqual(liveNotes(courseId), []);
		// the session is finished (the learner ended it) with the Feedback still held
		const msgs = chatStore.getChat(chatId)!.messages;
		chatStore.saveMessages(chatId, [...msgs, { id: "fin_1", role: "custom", customType: "lesson-finished", content: "finished", display: true, details: {}, timestamp: Date.now() } as unknown as LhMessage]);
		assert.equal(fallback.settleClassFeedback(chatId, new Set()), true);
		assert.deepEqual(liveNotes(courseId).map((n) => [n.id, n.text]), [[notes.feedbackNoteId(chatId, "req_held_f"), "Fewer hints"]]);
		const held = notes.heldFeedbackOf(chatStore.getChat(chatId));
		assert.equal(held[0]!.details && (held[0]!.details as { fallback?: boolean }).fallback, true);
		assert.equal((await statuses(chatId))[held[0]!.id], "applied", "its card (held) has Undo");
	});

	it("sync keeps the further-settled copy of a Feedback marker", () => {
		const base = { id: "c1", title: "t", createdAt: T0, updatedAt: T0, messages: [] as unknown[], version: 1 };
		const marker = { id: "m1", role: "custom", customType: "teaching-feedback", content: "x", display: true, details: { text: "x", scope: "class" }, timestamp: 1 };
		const settled = { ...marker, details: { ...marker.details, change: { kind: "teaching-note" }, fallback: true } };
		const local = JSON.stringify({ ...base, messages: [settled], updatedAt: "2026-11-30T10:00:00.000Z" });
		const remote = JSON.stringify({ ...base, messages: [marker], updatedAt: "2026-11-30T11:00:00.000Z" });
		const out = mergeFile({ path: "chats/c1.json", base: null, local, remote, prefer: "remote" });
		const merged = JSON.parse(out.content!) as { messages: Array<{ details: { fallback?: boolean } }> };
		assert.equal(merged.messages[0]!.details.fallback, true);
	});
});

// ─── 2. duplicates on canonical keys ─────────────────────────────────────────

describe("2. two changes naming one thing by different names are refused before any write", () => {
	beforeEach(reset);

	it("a skill by id and by name; an assessment by id and title; a note by id and by text", () => {
		const { courseId, a } = approvedCourse();
		const chatId = session(courseId, "practice");
		const port = changes.sessionFeedbackPort(chatId)!;
		const refused = (list: unknown[]) => {
			const out = port.apply({ scope: "class", changes: list });
			assert.equal(out.ok, false);
			return (out as { error: string }).error;
		};
		assert.match(refused([{ kind: "setting", field: "pace", value: "crash" }, { kind: "depth", skills: [a], depth: "recall" }, { kind: "depth", skills: ["Krebs cycle steps"], depth: "recognize" }]), /two changes edit the same thing \(depth [^)]*\)/);
		assert.equal(getCourse(courseId).pace, undefined, "nothing written");
		const quiz = assessments.createAssessment(courseId, { kind: "quiz", title: "Quiz #3", date: "2026-12-10" }, "manual");
		assert.ok(quiz.ok);
		const qid = quiz.value.after!.id;
		assert.match(refused([{ kind: "conditions", assessment: qid, minutes: 30 }, { kind: "conditions", assessment: "Quiz 3", showWork: true }]), /same thing \(conditions/);
		const n = notes.addTeachingNote(courseId, { text: "No analogies in this class", source: "class-page" });
		assert.ok(n.ok);
		assert.match(refused([{ kind: "note_edit", note: n.value.id, text: "Few analogies" }, { kind: "note_remove", note: "No analogies in this class" }]), /same thing \(note/);
		assert.deepEqual(liveNotes(courseId).map((x) => x.text), ["No analogies in this class"]);
	});

	it("note_edit and note_remove end to end, with Undo", async () => {
		const { courseId } = approvedCourse();
		const n1 = notes.addTeachingNote(courseId, { text: "No analogies in this class", source: "class-page" });
		const n2 = notes.addTeachingNote(courseId, { text: "Always show units", source: "class-page" });
		assert.ok(n1.ok && n2.ok);
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "text", text: "analogies are fine now, and drop the units rule" }, applying([{ kind: "note_edit", note: "No analogies", text: "Analogies only for kinetics" }, { kind: "note_remove", note: "Always show units" }], "fb_notes"));
		assert.deepEqual(liveNotes(courseId).map((x) => x.text), ["Analogies only for kinetics"]);
		assert.equal((await undo(chatId, "fb_notes")).status, 200);
		assert.deepEqual(liveNotes(courseId).map((x) => x.text).sort(), ["Always show units", "No analogies in this class"]);
	});
});

// ─── 3. lowered below the exams, on every path ───────────────────────────────

describe("3. lowering below the exams is said on every path", () => {
	beforeEach(reset);

	it("feedback_apply for one assessment while the exam evidence is on the class", () => {
		const { courseId, a } = approvedCourse();
		courseStore.updateCourse(courseId, { skillDepths: { [a]: { depth: "derive", source: "exams", reason: "2024 exam asks to derive it", updatedAt: T0 } } });
		const quiz = assessments.createAssessment(courseId, { kind: "quiz", title: "Quiz 3", date: "2026-12-10", skillIds: [a] }, "manual");
		assert.ok(quiz.ok);
		const chatId = session(courseId, "practice");
		const out = changes.sessionFeedbackPort(chatId)!.apply({ scope: "class", changes: [{ kind: "depth", skills: ["Krebs cycle steps"], depth: "recognize", assessment: "Quiz 3" }] });
		assert.ok(out.ok);
		assert.deepEqual((out.value.changes[0] as { lowered?: unknown }).lowered, [{ skillId: a, exams: "derive", reason: "2024 exam asks to derive it" }]);
	});

	it("skill_depth_set in Short question, and the exams kept under a learner entry", () => {
		const { courseId, a } = approvedCourse();
		courseStore.updateCourse(courseId, { skillDepths: { [a]: { depth: "apply", source: "learner", updatedAt: T0, exams: { depth: "derive", source: "exams", reason: "2024 task 3", updatedAt: T0 } } } });
		const ask = session(courseId, "ask");
		const out = changes.classFactsPort(ask)!.setDepths!({ skillIds: [a], depth: "recall" });
		assert.ok(out.ok);
		assert.deepEqual((out.change as { lowered?: unknown }).lowered, [{ skillId: a, exams: "derive", reason: "2024 task 3" }]);
	});

	it("the class page's PUT returns it; raising or 'default' says nothing", async () => {
		const { courseId, a } = approvedCourse();
		courseStore.updateCourse(courseId, { skillDepths: { [a]: { depth: "apply", source: "exams", updatedAt: T0 } } });
		const res = await depthRoute.PUT(json({ edits: { [a]: "recognize" } }), params({ id: courseId }));
		assert.equal(res.status, 200);
		assert.deepEqual(((await res.json()) as { change: { lowered?: unknown } }).change.lowered, [{ skillId: a, exams: "apply" }]);
		const up = classDepth.setSkillDepths(courseId, { [a]: "derive" });
		assert.ok(up.ok && up.value.change.lowered === undefined);
		const def = classDepth.setSkillDepths(courseId, { [a]: null });
		assert.ok(def.ok && def.value.change.lowered === undefined);
	});
});

// ─── 4. rollback and Undo all ────────────────────────────────────────────────

describe("4. a rollback step that fails is reported; Undo all checks every change first", () => {
	beforeEach(reset);

	it("a failed write whose earlier change cannot be taken back says so (never 'nothing was changed')", () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		const full = Array.from({ length: N.TEACHING_NOTES_MAX }, (_, i) => ({ id: `tn_${i}`, text: `note ${i}`, source: "class-page" as const, createdAt: T0, updatedAt: T0 }));
		courseStore.updateCourse(courseId, { teachingNotes: full });
		const port = feedbackPortFor(chatId, () => "the class changed meanwhile")!;
		const out = port.apply({ scope: "class", changes: [{ kind: "setting", field: "material", value: "memorization" }, { kind: "note", text: "one more" }] });
		assert.equal(out.ok, false);
		assert.equal((out as { partial?: boolean }).partial, true);
		assert.match((out as { error: string }).error, /taken back except setting material \(the class changed meanwhile\): those are still changed/);
		assert.doesNotMatch((out as { error: string }).error, /nothing was changed/);
		const tool = feedbackApplyTool(port);
		return tool.execute("t", { changes: [{ kind: "setting", field: "pace", value: "crash" }, { kind: "note", text: "one more" }] } as never).then((r) => {
			assert.match((r.content[0] as { text: string }).text, /^Not all of it went through:/);
		});
	});

	it("final re-check 2: the session write fails and the class's own restore fails too: reported as still changed", () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		const port = feedbackPortFor(chatId, () => null)!;
		const realUpdate = courseStore.updateCourse.bind(courseStore);
		let writes = 0;
		courseStore.updateCourse = ((id: string, patch: Parameters<typeof realUpdate>[1]) => {
			writes++;
			if (writes === 1) {
				const out = realUpdate(id, patch);
				chatStore.deleteChat(chatId); // the session goes away mid-turn: its write fails
				return out;
			}
			return null; // and the class restore fails as well
		}) as typeof courseStore.updateCourse;
		try {
			const out = port.apply({ scope: "class", changes: [{ kind: "setting", field: "pace", value: "crash" }] });
			assert.equal(out.ok, false);
			assert.equal((out as { partial?: boolean }).partial, true);
			assert.match((out as { error: string }).error, /setting pace/);
			assert.doesNotMatch((out as { error: string }).error, /nothing was changed/);
		} finally {
			courseStore.updateCourse = realUpdate;
		}
		assert.equal(getCourse(courseId).pace, "crash", "the class value is still the new one, as reported");
	});

	it("final re-check 1: the failed-start settle (no turn messages) keeps a saved class Feedback as a note", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		const marker = feedbackMarkerFor({ type: "feedback", text: "Fewer analogies, please", scope: "class", requestId: "rq_start" } as never, "class");
		chatStore.saveMessages(chatId, [...chatStore.getChat(chatId)!.messages, marker as LhMessage]);
		// what the handler's finally does when the input is saved but the turn never started
		assert.equal(fallback.settleClassFeedback(chatId, new Set()), true);
		const saved = (getCourse(courseId).teachingNotes ?? []).filter((n) => !("deleted" in n && n.deleted));
		assert.equal(saved.length, 1);
	});

	it("Undo all refused while any change of the group no longer holds: none of the others is undone", async () => {
		const { courseId, a } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "text", text: "faster, recall krebs" }, applying([{ kind: "setting", field: "pace", value: "crash" }, { kind: "depth", skills: [a], depth: "recall" }], "fb_g4"));
		courseStore.updateCourse(courseId, { pace: "efficient" });
		assert.equal((await undo(chatId, "fb_g4")).status, 409);
		assert.equal(getCourse(courseId).skillDepths?.[a]?.depth, "recall", "the depth row was not undone");
	});

	it("a session-setting whose session was deleted: no longer offered", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "text", text: "slower today" }, applying([{ kind: "setting", field: "pace", value: "thorough" }], "fb_s4", "session"));
		const change = toolResult(chatId, "fb_s4").details!.changes![0]!;
		const other = session(courseId, "practice");
		chatStore.deleteChat(chatId);
		assert.equal(changes.changeStatus(getCourse(courseId), change as never), "changed");
		assert.ok(other);
	});
});

// ─── 5. the cards' read gate ─────────────────────────────────────────────────

describe("5. change cards: a stale read never re-enables Undo all; one Undo at a time", () => {
	it("the gate", () => {
		const g = cardReadGate();
		const before = g.read();
		assert.ok(g.beginUndo());
		assert.equal(g.beginUndo(), false, "a second click while one runs does nothing");
		assert.equal(g.lands(before), false, "a read in flight when Undo started never lands");
		const during = g.read();
		assert.equal(g.lands(during), false, "none while an Undo runs");
		g.endUndo();
		const afterUndo = g.read();
		assert.equal(g.lands(during), false);
		assert.equal(g.lands(afterUndo), true, "the newest read lands");
	});

	it("optimistic statuses: a row's Undo ends Undo all; Undo all undoes every row; a later read keeps undone", () => {
		const keys = ["fb", "fb.0", "fb.1"];
		const all = ["applied", "applied", "applied"] as const;
		assert.deepEqual(statusesAfterUndo([...all], keys, 1), ["changed", "undone", "applied"]);
		assert.deepEqual(statusesAfterUndo([...all], keys, 0), ["undone", "undone", "undone"]);
		assert.deepEqual(statusesAfterUndo(["applied"], ["m1"], 0), ["undone"]);
		assert.deepEqual(statusesAfterRead(["changed", "undone", "applied"], keys, { fb: "changed", "fb.0": "changed", "fb.1": "applied" }), ["changed", "undone", "applied"]);
	});
});

// ─── 6. resets reach the running session ─────────────────────────────────────

describe("6. pace / problem size back to the default, and language, reach the running session", () => {
	beforeEach(reset);

	it("class scope: pace null puts the session on the class default (efficient), not left on crash; difficulty null too", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		const port = changes.sessionFeedbackPort(chatId)!;
		assert.ok(port.apply({ scope: "class", changes: [{ kind: "setting", field: "pace", value: "crash" }, { kind: "setting", field: "difficulty", value: "exam" }] }).ok);
		assert.deepEqual([chatStore.getChat(chatId)!.settings!.pace, chatStore.getChat(chatId)!.settings!.difficulty], ["crash", "exam"]);
		const out = port.apply({ scope: "class", changes: [{ kind: "setting", field: "pace", value: null }, { kind: "setting", field: "difficulty", value: null }] });
		assert.ok(out.ok);
		assert.deepEqual([getCourse(courseId).pace, getCourse(courseId).difficulty], [undefined, undefined]);
		assert.equal(chatStore.getChat(chatId)!.settings!.pace, "efficient", "the class default, as a new session gets");
		assert.equal(chatStore.getChat(chatId)!.settings!.difficulty, undefined, "the class's own (none): the global default");
	});

	it("session scope: pace null writes the class default, never absence (which reads as thorough)", () => {
		const { courseId } = approvedCourse();
		courseStore.updateCourse(courseId, { pace: "crash" });
		const chatId = session(courseId, "practice");
		const port = changes.sessionFeedbackPort(chatId)!;
		assert.ok(port.apply({ scope: "session", changes: [{ kind: "setting", field: "pace", value: "thorough" }] }).ok);
		assert.ok(port.apply({ scope: "session", changes: [{ kind: "setting", field: "pace", value: null }] }).ok);
		assert.equal(chatStore.getChat(chatId)!.settings!.pace, "crash", "back to the class's pace");
	});

	it("language: the class's change reaches the session; Undo puts both back", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		const was = chatStore.getChat(chatId)!.settings!.language;
		await runInput(chatId, { type: "text", text: "teach this class in Norwegian" }, applying([{ kind: "setting", field: "language", value: "nb" }], "fb_lang"));
		assert.equal(getCourse(courseId).language, "nb");
		assert.equal(chatStore.getChat(chatId)!.settings!.language, "nb", "read per turn: the next turn is in Norwegian");
		assert.equal((await undo(chatId, "fb_lang")).status, 200);
		assert.equal(chatStore.getChat(chatId)!.settings!.language, was);
	});
});

// ─── 7. prompts and schema ───────────────────────────────────────────────────

describe("7. prompts: over-teach wording, one routing, the mode checkbox, no scope in Short question", () => {
	beforeEach(reset);

	it("Short question's feedback_apply has no scope; a session's does", () => {
		const { courseId } = approvedCourse();
		const ask = session(courseId, "ask");
		const askTool = classFactsTools(changes.classFactsPort(ask)!).feedback_apply!;
		assert.equal((askTool.parameters as { properties: Record<string, unknown> }).properties.scope, undefined);
		assert.match(askTool.description, /a direct depth edit on its own[\s\S]*skill_depth_set/);
		const chatId = session(courseId, "practice");
		const sessTool = feedbackApplyTool(changes.sessionFeedbackPort(chatId)!);
		assert.ok((sessTool.parameters as { properties: Record<string, unknown> }).properties.scope);
	});

	it("42 and 43 agree: direct depth edits to skill_depth_set, feedback to feedback_apply; the profile is the one Settings exception", () => {
		const { courseId } = approvedCourse();
		const ask = session(courseId, "ask");
		const tools = Object.keys(classFactsTools(changes.classFactsPort(ask)!));
		const text = askSystemPrompt({ caps: { tools, sources: { pdf: false, other: true, notes: false } }, now: Date.parse(T0), timeZone: "UTC" });
		assert.match(text, /A direct depth edit, where they state the depth itself[\s\S]*`skill_depth_set`[\s\S]*goes through `feedback_apply` instead/);
		assert.match(text, /A direct depth edit on its own[\s\S]*is `skill_depth_set`/);
		assert.match(text, /except their general profile line through `feedback_apply`/);
		assert.match(text, /lower a depth only when they explicitly say they don't need it that deeply, or that the exam itself only asks for less\. Exam pressure alone/);
		assert.doesNotMatch(text, /"I only need to recognize X for the quiz"/, "no example routed two ways");
	});

	it("the Feedback marker and the form say what the mode checkbox scopes", () => {
		assert.match(N.teachingFeedbackText({ text: "x", scope: "class", mode: "practice" }), /limited the notes to practice; a setting it changes is the whole class's[\s\S]*exam pressure alone changes the pace or the style/);
		assert.match(renderToStaticMarkup(<FeedbackForm mode="practice" onSave={() => {}} onCancel={() => {}} />), /Notes only in practice[\s\S]*settings change for the whole class/);
	});
});

// ─── 8. what the session knows it wrote ──────────────────────────────────────

describe("8. a session's own writes: material is not echoed; a compaction cut re-delivers a note it wrote", () => {
	beforeEach(reset);

	it("material set by the session's own feedback_apply: no update note on its next turn", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "text", text: "this class is mostly memorizing" }, applying([{ kind: "setting", field: "material", value: "memorization" }], "fb_mat"));
		assert.equal(getCourse(courseId).material, "memorization");
		assert.equal(notes.classNotesUpdateFor(chatId, chatStore.getChat(chatId)!.messages), null);
	});

	it("a note written by feedback_apply before a compaction cut is delivered again after it", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "text", text: "no analogies please" }, applying([{ kind: "note", text: "No analogies" }], "fb_cut"));
		assert.equal(notes.classNotesUpdateFor(chatId, chatStore.getChat(chatId)!.messages), null, "its own write is known");
		await runInput(chatId, { type: "text", text: "next" }, prose("Sure."));
		const msgs = chatStore.getChat(chatId)!.messages;
		const lastUser = [...msgs].reverse().find((m) => m.role === "user")!;
		const compacted = [...msgs, newCompactionMarker("Practised Krebs.", { firstKeptMessageId: lastUser.id } as never)];
		const update = notes.classNotesUpdateFor(chatId, compacted as LhMessage[]);
		assert.ok(update, "the cut hid the write: delivered again");
		assert.match((update as { content: string }).content, /No analogies/);
	});
});

// ─── 9. no-ops ───────────────────────────────────────────────────────────────

describe("9. no-op changes make no card", () => {
	beforeEach(reset);

	it("a profile line it already has, a setting the class already has", async () => {
		const { courseId } = approvedCourse();
		settingsStore.writeSettings({ ...(settingsStore.readSettings() ?? { version: 1 }), learner: { note: "Worked examples first" } } as never);
		courseStore.updateCourse(courseId, { material: "memorization" });
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "text", text: "always worked examples first; this class is memorizing" }, applying([{ kind: "profile", text: "worked examples first" }, { kind: "setting", field: "material", value: "memorization" }], "fb_noop"));
		const r = toolResult(chatId, "fb_noop");
		assert.equal(r.isError, false);
		assert.deepEqual(r.details!.changes, []);
		assert.equal(r.details!.alreadySet!.length, 2);
		assert.match(resultText(chatId, "fb_noop"), /Already so \(nothing to change\)/);
		assert.equal((await statuses(chatId)).fb_noop, undefined, "no card");
	});

	it("the class already has the pace but this session differs: only the session follows (its own card)", () => {
		const { courseId } = approvedCourse();
		courseStore.updateCourse(courseId, { pace: "crash" });
		const chatId = session(courseId, "practice");
		chatStore.saveSettings(chatId, { ...chatStore.getChat(chatId)!.settings, pace: "thorough" });
		const out = changes.sessionFeedbackPort(chatId)!.apply({ scope: "class", changes: [{ kind: "setting", field: "pace", value: "crash" }] });
		assert.ok(out.ok);
		assert.deepEqual(out.value.changes.map((c) => [c.kind, (c as { followsClass?: boolean }).followsClass]), [["session-setting", true]]);
		assert.equal(chatStore.getChat(chatId)!.settings!.pace, "crash");
	});
});

// ─── 11. validation ──────────────────────────────────────────────────────────

describe("11. validation: refused, never cut or dropped", () => {
	const bad = (raw: unknown, why: RegExp) => {
		const out = FC.parseFeedbackChange(raw);
		assert.equal(out.ok, false, JSON.stringify(raw).slice(0, 80));
		assert.match((out as { error: string }).error, why);
	};
	it("note_edit text over the cap, too many skills, a long reference, an unknown field to clear", () => {
		bad({ kind: "note_edit", note: "x", text: "y".repeat(501) }, /at most 500/);
		bad({ kind: "depth", skills: Array.from({ length: 41 }, (_, i) => `s${i}`), depth: "recall" }, /at most 40 skills/);
		bad({ kind: "focus", skills: ["x".repeat(201)], state: "skip" }, /at most 200 characters/);
		bad({ kind: "depth", skills: ["a"], depth: "recall", assessment: "q".repeat(201) }, /at most 200 characters/);
		bad({ kind: "conditions", clear: ["aids", "calculator"] }, /clear holds "calculator"/);
		bad({ kind: "conditions", clear: "aids" }, /clear must be a list/);
	});
});

// ─── leftovers ───────────────────────────────────────────────────────────────

describe("leftovers", () => {
	beforeEach(reset);

	it("Undo of a first conditions edit on an assessment that had none restores absence (Read exams may fill it again)", () => {
		const { courseId } = approvedCourse();
		const quiz = assessments.createAssessment(courseId, { kind: "quiz", title: "Quiz 3", date: "2026-12-10" }, "manual");
		assert.ok(quiz.ok);
		const id = quiz.value.after!.id;
		const raw = () => (getCourse(courseId).assessments as unknown as Array<{ id: string; conditions?: unknown }>).find((e) => e.id === id)!;
		assert.equal("conditions" in raw(), false);
		const out = classDepth.setConditions(courseId, id, { minutes: 30 });
		assert.ok(out.ok);
		assert.equal(out.value.change.beforeAbsent, true);
		assert.ok(classDepth.revertConditionsChange(courseId, out.value.change).ok);
		assert.equal("conditions" in raw(), false, "absent, not null");
		// a learner's explicit clear (null) is kept as null by its own Undo
		const set = classDepth.setConditions(courseId, id, { minutes: 30 });
		assert.ok(set.ok);
		const cleared = classDepth.setConditions(courseId, id, null);
		assert.ok(cleared.ok && cleared.value.change.beforeAbsent === undefined);
	});

	it("page Undo survives a restart (persisted, capped); another class's id is refused", async () => {
		const { courseId, a } = approvedCourse();
		const res = await depthRoute.PUT(json({ edits: { [a]: "derive" } }), params({ id: courseId }));
		const { changeId } = (await res.json()) as { changeId: string };
		classDepth.forgetPageChangesCache();
		assert.ok(fs.existsSync(path.join(TMP_DATA, "page-changes", "depth.json")));
		const other = approvedCourse();
		assert.equal((await depthRoute.PUT(json({ restore: changeId }), params({ id: other.courseId }))).status, 404);
		const back = await depthRoute.PUT(json({ restore: changeId }), params({ id: courseId }));
		assert.equal(back.status, 200);
		assert.equal(getCourse(courseId).skillDepths?.[a], undefined);
		classDepth.forgetPageChangesCache();
		assert.equal((await depthRoute.PUT(json({ restore: changeId }), params({ id: courseId }))).status, 404, "used up, also after a restart");
		for (let i = 0; i < classDepth.PAGE_CHANGES_MAX + 5; i++) classDepth.rememberDepthChange(courseId, { before: { [a]: null }, after: { [a]: null } });
		classDepth.forgetPageChangesCache();
		const saved = JSON.parse(fs.readFileSync(path.join(TMP_DATA, "page-changes", "depth.json"), "utf8")) as unknown[];
		assert.equal(saved.length, classDepth.PAGE_CHANGES_MAX);
	});
});
