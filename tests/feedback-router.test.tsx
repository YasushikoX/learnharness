/**
 * Class redesign phase 1, stream S4 (2026-11-30): feedback changes anything. The change vocabulary's validation (each
 * kind, class vs session vs global, duplicates, references), the feedback_apply tool in a class session and in Short
 * question, grouped cards with "Undo all" and per-row Undo, Undo refused after a later change, a half-written feedback
 * taken back, no extra model call in the Feedback turn, live-session delivery for each kind, the owner's over-teach rule
 * (lowering below the exams is said), the precedence text, and the cards' rendering. Deterministic: no real model.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-s4-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const FC = await import("../src/core/feedback-changes.ts");
const N = await import("../src/core/class-notes.ts");
const { mergeSkillLines } = await import("../src/core/skills.ts");
const { skillStore } = await import("../src/store/skills.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { settingsStore } = await import("../src/store/settings.ts");
const courses = await import("../src/server/courses.ts");
const assessments = await import("../src/server/assessments.ts");
const notes = await import("../src/server/class-notes.ts");
const changes = await import("../src/server/class-changes.ts");
const classDepth = await import("../src/server/class-depth.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createAskAgent } = await import("../src/agent/ask-agent.ts");
const { askSystemPrompt } = await import("../src/agent/ask-prompt.ts");
const { classFactsTools, feedbackApplyTool } = await import("../src/agent/tools/class-facts.ts");
const { ClassChangeView, FeedbackChangesView, classChangeLines } = await import("../components/class-change-card.tsx");
const { partShows } = await import("../components/transcript-rows.ts");
const undoRoute = await import("../app/api/chats/[id]/class-changes/[toolCallId]/route.ts");
const changesRoute = await import("../app/api/chats/[id]/class-changes/route.ts");

import type { PiEngine } from "../src/agent/models.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

// ─── fixtures ────────────────────────────────────────────────────────────────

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

/** An approved class: Krebs (a), Glycolysis (b, requires a), Enzymes (c), Membranes (d). */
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
				{ key: "s4", name: "Membranes", statement: "Explain membrane transport", requires: [], restsOn: [] },
			],
		},
	});
	assert.ok(courses.approveCourse(course.id).ok);
	const byName = Object.fromEntries(mergeSkillLines(skillStore.readSkillLines()).map((s) => [s.name, s.id]));
	return { courseId: course.id, a: byName["Krebs cycle steps"]!, b: byName.Glycolysis!, c: byName["Enzyme kinetics"]!, d: byName.Membranes! };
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

/** The tutor applies a feedback in one call, then answers in one line. */
const applying = (changesArg: Array<Record<string, unknown>>, id: string, scope?: "class" | "session", reply = "Got it: done.") =>
	scripted([fauxAssistantMessage([fauxToolCall("feedback_apply", { ...(scope ? { scope } : {}), changes: changesArg } as Parameters<typeof fauxToolCall>[1], { id })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText(reply)])]);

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
	// a practice session with nothing learned yet practises one named skill (allowed since class redesign phase 1)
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
const toolResult = (chatId: string, id: string) =>
	(chatStore.getChat(chatId)!.messages as unknown as Array<{ role: string; toolCallId?: string; isError?: boolean; details?: { changes?: Array<Record<string, unknown>>; notStored?: string[] }; content?: Array<{ text?: string }> }>).find((m) => m.role === "toolResult" && m.toolCallId === id)!;
const resultText = (chatId: string, id: string) => toolResult(chatId, id).content!.map((c) => c.text).join("");
const learnerNote = () => settingsStore.readSettings()?.learner?.note;

// ─── the vocabulary (pure) ───────────────────────────────────────────────────

describe("the change vocabulary: mapping table", () => {
	const ok = (raw: unknown) => {
		const out = FC.parseFeedbackChange(raw);
		assert.ok(out.ok, !out.ok ? out.error : "");
		return out.change;
	};
	const bad = (raw: unknown, why: RegExp) => {
		const out = FC.parseFeedbackChange(raw);
		assert.equal(out.ok, false, JSON.stringify(raw));
		assert.match((out as { error: string }).error, why);
	};

	it("each kind: what it accepts and what it refuses", () => {
		assert.deepEqual(ok({ kind: "note", text: "  More practice,   fewer explanations ", mode: "practice" }), { kind: "note", text: "More practice, fewer explanations", mode: "practice" });
		assert.deepEqual(ok({ kind: "note", text: "x", mode: "all" }), { kind: "note", text: "x" });
		bad({ kind: "note", text: " " }, /note's text/);
		bad({ kind: "note", text: "x", mode: "lectures" }, /mode must be/);
		bad({ kind: "note", text: "x".repeat(501) }, /at most 500/);
		assert.deepEqual(ok({ kind: "note_edit", note: "No analogies", mode: "all" }), { kind: "note_edit", note: "No analogies", mode: null });
		bad({ kind: "note_edit", note: "No analogies" }, /new text or mode/);
		bad({ kind: "note_edit", note: "x", text: "" }, /empty/);
		assert.deepEqual(ok({ kind: "note_remove", note: "No analogies" }), { kind: "note_remove", note: "No analogies" });
		bad({ kind: "note_remove" }, /the note to remove/);
		for (const [field, value] of [["pace", "efficient"], ["pace", null], ["difficulty", "exam"], ["material", "memorization"], ["language", "nb"]] as const) assert.deepEqual(ok({ kind: "setting", field, value }), { kind: "setting", field, value });
		bad({ kind: "setting", field: "pace", value: "fast" }, /pace must be thorough, efficient, crash/);
		bad({ kind: "setting", field: "language", value: null }, /language must be en or nb/);
		bad({ kind: "setting", field: "title", value: "x" }, /field must be pace, difficulty, material, language/);
		bad({ kind: "setting", field: "pace" }, /give the value/);
		assert.deepEqual(ok({ kind: "focus", skills: ["Krebs", " Krebs "], state: "skip" }), { kind: "focus", skills: ["Krebs"], state: "skip" });
		bad({ kind: "focus", skills: [], state: "skip" }, /name the skills/);
		bad({ kind: "focus", skills: ["x"], state: "later" }, /focus, skip or normal/);
		assert.deepEqual(ok({ kind: "depth", skills: ["sk"], depth: "recall", assessment: "Quiz 3", reason: "only for the quiz" }), { kind: "depth", skills: ["sk"], depth: "recall", assessment: "Quiz 3", reason: "only for the quiz" });
		assert.equal((ok({ kind: "depth", skills: ["sk"], depth: "default" }) as { depth: unknown }).depth, null);
		bad({ kind: "depth", skills: ["sk"], depth: "memorize" }, /recognize, recall, apply, derive or default/);
		assert.deepEqual(ok({ kind: "conditions", assessment: "Final", aids: ["formula sheet"], format: { open: 80, mc: 20 } }), { kind: "conditions", assessment: "Final", edit: { aids: ["formula sheet"], format: { open: 0.8, mc: 0.2 } } });
		assert.deepEqual(ok({ kind: "conditions", clearAll: true }), { kind: "conditions", edit: null });
		assert.deepEqual(ok({ kind: "conditions", clear: ["aids"] }), { kind: "conditions", edit: { aids: null } });
		bad({ kind: "conditions" }, /say what changes/);
		bad({ kind: "conditions", format: { open: 0.5, mc: 0.1 } }, /add up/);
		assert.deepEqual(ok({ kind: "profile", text: "I like  worked examples first" }), { kind: "profile", text: "I like worked examples first" });
		bad({ kind: "profile", text: "x".repeat(301) }, /at most 300/);
		bad({ kind: "vibe" }, /kind must be one of note, note_edit, note_remove, setting, focus, depth, conditions, profile/);
	});

	it("scope: class to the class (pace and problem size to the session too), session only to the session, profile global; Short question has no session", () => {
		const raw = [
			{ kind: "setting", field: "pace", value: "efficient" },
			{ kind: "setting", field: "material", value: "memorization" },
			{ kind: "note", text: "No analogies" },
			{ kind: "depth", skills: ["a"], depth: "recall" },
			{ kind: "profile", text: "Worked examples first" },
		];
		const cls = FC.planFeedback(raw, "class", true);
		assert.ok(cls.ok);
		assert.deepEqual(cls.plan.map((p) => p.target), ["class", "class", "class", "class", "global"]);
		const only = FC.planFeedback(raw, "session", true);
		assert.ok(only.ok);
		assert.deepEqual(only.plan.map((p) => p.target), ["session", "not-stored", "not-stored", "not-stored", "not-stored"], "only this session: its pace; nothing else is stored");
		assert.match((FC.planFeedback(raw, "session", false) as { error: string }).error, /Short question changes the class/);
		assert.match((FC.planFeedback([], "class", true) as { error: string }).error, /at least one/);
		assert.match((FC.planFeedback(Array.from({ length: 13 }, () => ({ kind: "note", text: "x" })), "class", true) as { error: string }).error, /at most 12/);
		assert.match((FC.planFeedback([{ kind: "setting", field: "pace", value: "crash" }, { kind: "setting", field: "pace", value: "efficient" }], "class", true) as { error: string }).error, /two changes edit the same thing \(setting:pace\)/);
		assert.match((FC.planFeedback([{ kind: "depth", skills: ["A"], depth: "recall" }, { kind: "depth", skills: ["a"], depth: "derive" }], "class", true) as { error: string }).error, /same thing/);
		assert.ok(FC.planFeedback([{ kind: "depth", skills: ["a"], depth: "recall", assessment: "Quiz" }, { kind: "depth", skills: ["a"], depth: "derive" }], "class", true).ok, "the class and one quiz are different things");
		assert.match((FC.planFeedback([{ kind: "note" }], "class", true) as { error: string }).error, /^change 1: note:/);
	});

	it("references: skills by id or name, assessments by id or title, notes by id, quoted text or a unique part", () => {
		const skills = [{ id: "sk_1", name: "Krebs cycle steps" }, { id: "sk_2", name: "Glycolysis" }];
		assert.deepEqual(FC.resolveSkillRefs(["sk_2", "krebs  CYCLE steps", "“Glycolysis”", "Fourier"], skills), { ids: ["sk_2", "sk_1"], unknown: ["Fourier"] });
		const list = [{ id: "as_1", title: "Quiz 3" }, { id: "as_2", title: "Midterm" }, { id: "as_3", title: "Quiz #3" }];
		assert.equal(FC.resolveAssessmentRef("as_2", list), "as_2");
		assert.equal(FC.resolveAssessmentRef("midterm", list), "as_2");
		assert.equal(FC.resolveAssessmentRef("quiz 3", list), null, "two match: ask");
		const ns = [{ id: "tn_1", text: "No analogies in this class" }, { id: "tn_2", text: "Short problems in practice" }];
		assert.equal(FC.resolveNoteRef("tn_2", ns), "tn_2");
		assert.equal(FC.resolveNoteRef('"No analogies in this class"', ns), "tn_1");
		assert.equal(FC.resolveNoteRef("short problems", ns), "tn_2", "a unique part of 8+ characters");
		assert.equal(FC.resolveNoteRef("in", ns), null);
	});

	it("over-teach: lowering below what the exams say is detected; a learner's or estimated entry is not", () => {
		const e = (depth: "recognize" | "recall" | "apply" | "derive", source: "exams" | "learner" | "estimated", reason?: string) => ({ depth, source, updatedAt: T0, ...(reason ? { reason } : {}) });
		const ev = (x: ReturnType<typeof e> | null) => FC.examEvidenceOf(x);
		assert.deepEqual(FC.loweredBelowExams({ a: ev(e("derive", "exams", "the 2024 exam asks to derive it")), b: ev(e("derive", "learner")), c: ev(e("recall", "exams")), d: ev(null), f: ev(e("derive", "estimated")) }, "recall"), [{ skillId: "a", exams: "derive", reason: "the 2024 exam asks to derive it" }]);
		assert.deepEqual(FC.loweredBelowExams({ a: ev(e("derive", "exams")) }, null), [], "default goes back to the exams");
		// S4 review 3: the exams' result a learner entry keeps under itself is exam evidence too
		const kept = { ...e("apply", "learner"), exams: { depth: "derive" as const, source: "exams" as const, reason: "2024 task 3", updatedAt: T0 } };
		assert.deepEqual(FC.examEvidenceOf(kept), { depth: "derive", reason: "2024 task 3" });
	});

	it("the profile only grows by a line; a repeat adds nothing; a full note refuses", () => {
		assert.equal(FC.profileWithLine(undefined, "Worked examples first"), "Worked examples first");
		assert.equal(FC.profileWithLine("I am a visual learner", "Worked examples first"), "I am a visual learner\nWorked examples first");
		assert.equal(FC.profileWithLine("Worked examples first", "worked examples first"), "Worked examples first");
		assert.equal(FC.profileWithLine("x".repeat(990), "Worked examples first"), null);
	});
});

// ─── in a session ────────────────────────────────────────────────────────────

describe("Feedback in a session: the tutor applies it, in the turn it answers in", () => {
	beforeEach(reset);

	it("one Feedback, three changes: grouped card, the class and this session follow it, no extra model call; Undo all puts everything back", async () => {
		const { courseId, a } = approvedCourse();
		const chatId = session(courseId, "learn", a);
		const before = chatStore.getChat(chatId)!.settings!.pace;
		const engine = applying(
			[
				{ kind: "setting", field: "pace", value: "crash" },
				{ kind: "depth", skills: ["Krebs cycle steps"], depth: "recall", reason: "only need to recall the steps" },
				{ kind: "note", text: "More practice, fewer explanations" },
			],
			"fb_g",
			"class",
			"Got it: pace set to crash course and Krebs cycle steps set to recall for this class.",
		);
		const ack = await runInput(chatId, { type: "feedback", text: "This is too slow; I only need to recall the Krebs steps. More practice, fewer explanations.", scope: "class", requestId: "req_group_1" }, engine);
		assert.equal(ack.status, 200);
		assert.equal(engine.faux.state.callCount, 2, "the tool call and the one-line reply: no extra model call");
		assert.equal(engine.faux.getPendingResponseCount(), 0);
		const c = getCourse(courseId);
		assert.equal(c.pace, "crash");
		assert.equal(chatStore.getChat(chatId)!.settings!.pace, "crash", "this session follows it from its next turn (pace is read per turn)");
		assert.deepEqual([c.skillDepths?.[a]?.depth, c.skillDepths?.[a]?.source], ["recall", "learner"]);
		assert.deepEqual(liveNotes(courseId).map((n) => [n.text, n.source]), [["More practice, fewer explanations", "session"]]);
		assert.match(resultText(chatId, "fb_g"), /^Applied 3 changes:\n- Changed the class's pace: \(none\) → crash \(this session's too\)\.\n- Set the depth: Krebs cycle steps recall\.\n- Saved to the class's teaching notes: "More practice, fewer explanations"[\s\S]*one card with Undo\. Then reply in ONE short line that starts "Got it:"/);
		const st = await statuses(chatId);
		assert.deepEqual([st.fb_g, st["fb_g.0"], st["fb_g.1"], st["fb_g.2"]], ["applied", "applied", "applied", "applied"]);
		const last = chatStore.getChat(chatId)!.messages.at(-1) as { role: string };
		assert.equal(last.role, "assistant");
		assert.equal((await undo(chatId, "fb_g")).status, 200, "Undo all");
		const back = getCourse(courseId);
		assert.equal(back.pace, undefined);
		assert.equal(chatStore.getChat(chatId)!.settings!.pace, before, "the session's own pace back too");
		assert.equal(back.skillDepths?.[a], undefined);
		assert.deepEqual(liveNotes(courseId), []);
		assert.equal((await statuses(chatId)).fb_g, "changed");
		assert.equal((await undo(chatId, "fb_g")).status, 409);
	});

	it("Undo is refused after a later change; the other rows keep their own Undo; Undo all ends", async () => {
		const { courseId, a, c } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "text", text: "go faster, and I need to be able to derive the kinetics" }, applying([{ kind: "setting", field: "pace", value: "efficient" }, { kind: "depth", skills: [c], depth: "derive" }], "fb_l"));
		assert.equal(getCourse(courseId).skillDepths?.[c]?.depth, "derive");
		// the class page changes the depth afterwards
		assert.ok(classDepth.setSkillDepths(courseId, { [c]: "apply" }).ok);
		const st = await statuses(chatId);
		assert.deepEqual([st.fb_l, st["fb_l.0"], st["fb_l.1"]], ["changed", "applied", "changed"]);
		assert.equal((await undo(chatId, "fb_l")).status, 409, "Undo all never clobbers the later edit");
		assert.equal((await undo(chatId, "fb_l.1")).status, 409);
		assert.equal((await undo(chatId, "fb_l.0")).status, 200, "the pace row still undoes");
		assert.equal(getCourse(courseId).pace, undefined);
		assert.equal(getCourse(courseId).skillDepths?.[c]?.depth, "apply", "the later edit stays");
		assert.equal(getCourse(courseId).skillDepths?.[a], undefined);
	});

	it("\"Only this session\": this session's pace changes, the class keeps everything, the rest is said as not stored", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		const engine = applying([{ kind: "setting", field: "pace", value: "thorough" }, { kind: "note", text: "Slower today" }, { kind: "setting", field: "material", value: "memorization" }], "fb_s", "session");
		assert.equal((await runInput(chatId, { type: "feedback", text: "Slower today please", scope: "session", requestId: "req_sess_1" }, engine)).status, 200);
		assert.equal(chatStore.getChat(chatId)!.settings!.pace, "thorough");
		const course = getCourse(courseId);
		assert.deepEqual([course.pace, course.material, liveNotes(courseId).length], [undefined, undefined, 0]);
		const r = toolResult(chatId, "fb_s");
		assert.equal(r.details!.changes!.length, 1);
		assert.equal(r.details!.changes![0]!.kind, "session-setting");
		assert.deepEqual(r.details!.notStored, ['the note "Slower today"', "material memorization"]);
		assert.match(resultText(chatId, "fb_s"), /Changed this session's pace: efficient → thorough \(the class keeps its own\)[\s\S]*Not stored \(only this session\): the note "Slower today"; material memorization\. Teach that way/);
		assert.equal((await statuses(chatId)).fb_s, "applied");
		assert.equal((await undo(chatId, "fb_s")).status, 200);
		assert.equal(chatStore.getChat(chatId)!.settings!.pace, "efficient", "back to the pace it was born with");
	});

	it("a bad reference changes nothing and tells the tutor the class's names; a write that fails midway is taken back", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "text", text: "skip fourier, go faster" }, applying([{ kind: "setting", field: "pace", value: "crash" }, { kind: "focus", skills: ["Fourier series"], state: "skip" }], "fb_bad"));
		const r = toolResult(chatId, "fb_bad");
		assert.equal(r.isError, true);
		assert.match(resultText(chatId, "fb_bad"), /Nothing changed: change 2 \(focus\): no skill of this class is called "Fourier series"; its skills \(id :: name\): [\s\S]*Krebs cycle steps/);
		assert.equal(getCourse(courseId).pace, undefined, "checked whole before anything is written");
		// a class at the 40-note cap: the pace is written, the note refused, so the pace is taken back
		const full = Array.from({ length: N.TEACHING_NOTES_MAX }, (_, i) => ({ id: `tn_${i}`, text: `note ${i}`, source: "class-page" as const, createdAt: T0, updatedAt: T0 }));
		courseStore.updateCourse(courseId, { teachingNotes: full });
		const port = changes.sessionFeedbackPort(chatId)!;
		const out = port.apply({ scope: "class", changes: [{ kind: "setting", field: "pace", value: "crash" }, { kind: "note", text: "one more" }] });
		assert.equal(out.ok, false);
		assert.match((out as { error: string }).error, /at most 40 teaching notes[\s\S]*nothing was changed/);
		assert.equal(getCourse(courseId).pace, undefined, "the pace it wrote was taken back");
		assert.equal(chatStore.getChat(chatId)!.settings!.pace, "efficient", "and the session's own (class sessions default to efficient)");
	});

	it("owner rule: lowering below the exams is applied, and the tutor is told to say so; the card says it too", async () => {
		const { courseId, a } = approvedCourse();
		courseStore.updateCourse(courseId, { skillDepths: { [a]: { depth: "derive", source: "exams", reason: "the 2024 exam asks to derive it", updatedAt: T0 } } });
		const chatId = session(courseId, "learn", a);
		await runInput(chatId, { type: "text", text: "I only need to recall the Krebs steps" }, applying([{ kind: "depth", skills: [a], depth: "recall" }], "fb_low"));
		assert.equal(getCourse(courseId).skillDepths?.[a]?.depth, "recall");
		assert.match(resultText(chatId, "fb_low"), /The class's exams ask for derive on Krebs cycle steps \(the 2024 exam asks to derive it\): lowered anyway\. Tell the learner that in your reply, and that they can say so to put it back\./);
		const change = toolResult(chatId, "fb_low").details!.changes![0]!;
		assert.deepEqual(change.lowered, [{ skillId: a, exams: "derive", reason: "the 2024 exam asks to derive it" }]);
		assert.ok(classChangeLines(change as never).lines.includes("The exams ask for Derive on Krebs cycle steps (the 2024 exam asks to derive it)"));
		// Undo restores the exams' entry
		assert.equal((await undo(chatId, "fb_low")).status, 200);
		assert.equal(getCourse(courseId).skillDepths?.[a]?.source, "exams");
	});

	it("the tool's guidance: when to use it, the vocabulary, over-teach, the scope; the Feedback marker asks for one call", () => {
		const { courseId } = approvedCourse();
		const tool = feedbackApplyTool(changes.sessionFeedbackPort(session(courseId, "practice"))!);
		assert.match(tool.description, /ONE call with every change it implies/);
		assert.match(tool.description, /Never for a one-off answer/);
		assert.match(tool.description, /change the pace or the style first; lower a depth only when they explicitly say they don't need it that deeply, or that the exam itself only asks for less/);
		assert.match(tool.description, /Exam pressure alone[\s\S]*changes the pace or the style, never the depth/);
		assert.match(tool.description, /profile only when they say it holds for ALL their classes/);
		assert.match(tool.description, /scope: class \(the default\) unless they chose only this session/);
		assert.match(N.teachingFeedbackText({ text: "too slow", scope: "class" }), /ONE feedback_apply call \(scope "class"\)[\s\S]*teaching note in their words for whatever fits no setting[\s\S]*change the pace or the style first[\s\S]*starts "Got it:" and names what changed/);
		assert.match(N.teachingFeedbackText({ text: "too slow", scope: "session" }), /for this session only[\s\S]*set this session's with ONE feedback_apply call \(scope "session"\)/);
	});
});

// ─── Short question and the global profile ───────────────────────────────────

describe("Short question: feedback maps to the structured changes; the global profile only when said for every class", () => {
	beforeEach(reset);

	it("feedback_apply is offered with the WP11 tools and its fragment says how to map feedback; a profile line is written, never over a class setting, with Undo", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "ask");
		const tools = Object.keys(classFactsTools(changes.classFactsPort(chatId)!));
		assert.ok(tools.includes("feedback_apply"));
		const prompt = askSystemPrompt({ caps: { tools, sources: { pdf: false, other: true, notes: false } }, now: Date.parse(T0), timeZone: "UTC" });
		assert.match(prompt, /Feedback on how they are taught[\s\S]*`feedback_apply`, ONE call with every change it implies[\s\S]*change the pace or the style first/);
		assert.match(prompt, /only when they say it holds for all their classes/);
		settingsStore.writeSettings({ ...(settingsStore.readSettings() ?? { version: 1 }), learner: { note: "I am a visual learner" } });
		await runInput(chatId, { type: "text", text: "In every class, always show me a worked example first. And this class is mostly memorizing." }, applying([{ kind: "profile", text: "Always show a worked example first" }, { kind: "setting", field: "material", value: "memorization" }], "fb_p"));
		assert.equal(learnerNote(), "I am a visual learner\nAlways show a worked example first");
		assert.equal(getCourse(courseId).material, "memorization");
		const kinds = toolResult(chatId, "fb_p").details!.changes!.map((ch) => ch.kind);
		assert.deepEqual(kinds, ["profile", "setting"]);
		assert.equal((await statuses(chatId))["fb_p.0"], "applied");
		// the learner edits the note in Settings: the profile row's Undo is refused, the material's still works
		settingsStore.writeSettings({ ...settingsStore.readSettings()!, learner: { note: "edited" } });
		assert.equal((await undo(chatId, "fb_p.0")).status, 409);
		assert.equal((await undo(chatId, "fb_p.1")).status, 200);
		assert.equal(getCourse(courseId).material, undefined);
		settingsStore.writeSettings({ ...settingsStore.readSettings()!, learner: { note: "I am a visual learner\nAlways show a worked example first" } });
		assert.equal((await undo(chatId, "fb_p.0")).status, 200);
		assert.equal(learnerNote(), "I am a visual learner");
	});

	it("precedence, in the block every class session reads: notes > the learner's class settings > exams > estimates > profile > method", () => {
		const block = N.classNotesSection({ notes: [{ id: "tn_1", text: "No analogies", source: "class-page", createdAt: T0, updatedAt: T0 }], mode: "learn" });
		assert.match(block, /Precedence: class teaching notes > the learner's class settings \(depth, pace, problem size, material\) > what the class's exams say > estimates > the learner profile \(<learner>\) > the default method\./);
		assert.match(block, /the learner profile never overrides a class setting/);
	});
});

// ─── live sessions ───────────────────────────────────────────────────────────

describe("a change reaches a session that is already open", () => {
	beforeEach(reset);

	it("depth and conditions on its next turn (its course section is composed per turn); notes and material by WP11's update note; focus in the picks; the profile in new sessions", async () => {
		const { courseId, a, d } = approvedCourse();
		const quiz = assessments.createAssessment(courseId, { kind: "quiz", title: "Quiz 3", date: "2026-12-10", topics: "Krebs", skillIds: [a] }, "manual");
		assert.ok(quiz.ok);
		const open = session(courseId, "learn", a);
		const ask = session(courseId, "ask");
		const sectionBefore = courses.courseForTurn(open)!.section;
		assert.doesNotMatch(sectionBefore, /the learner set it/);
		const port = changes.classFactsPort(ask)!.feedback!;
		const out = port.apply({
			scope: "class",
			changes: [
				{ kind: "depth", skills: [a], depth: "recognize" },
				{ kind: "conditions", aids: ["formula sheet"], minutes: 30 },
				{ kind: "note", text: "No analogies" },
				{ kind: "setting", field: "material", value: "memorization" },
				{ kind: "focus", skills: ["Membranes"], state: "skip" },
				{ kind: "profile", text: "Short answers suit me" },
			],
		});
		assert.ok(out.ok, !out.ok ? out.error : "");
		const section = courses.courseForTurn(open)!.section;
		assert.match(section, /Recognize \(the learner set it/, "depth: the open session's next turn");
		assert.match(section, /formula sheet[\s\S]*30 minutes/, "conditions: the open session's next turn");
		const update = notes.classNotesUpdateFor(open, chatStore.getChat(open)!.messages);
		assert.ok(update, "notes and material: one hidden update note on the next input");
		assert.match((update as { content: string }).content, /New note: "No analogies"[\s\S]*material kind changed/);
		assert.ok(!courses.courseView(courseId)!.nextUp.includes(d), "skip: out of the picks");
		assert.equal(chatStore.getChat(open)!.settings?.learnerProfile?.includes("Short answers suit me") ?? false, false, "the profile is frozen at a session's birth");
		const fresh = session(courseId, "practice");
		assert.match(chatStore.getChat(fresh)!.settings!.learnerProfile!, /Short answers suit me/, "a new session reads it");
	});

	it("a session's own feedback is not delivered back to it (its feedback_apply result counts as known)", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "practice");
		await runInput(chatId, { type: "text", text: "no analogies please, in every lesson of this class" }, applying([{ kind: "note", text: "No analogies" }, { kind: "note", text: "Lessons: worked example first", mode: "learn" }], "fb_own"));
		assert.equal(notes.classNotesUpdateFor(chatId, chatStore.getChat(chatId)!.messages), null);
		// another chat's change still arrives
		assert.ok(notes.addTeachingNote(courseId, { text: "Shorter items", source: "class-page" }).ok);
		assert.match((notes.classNotesUpdateFor(chatId, chatStore.getChat(chatId)!.messages) as { content: string } | null)?.content ?? "", /New note: "Shorter items"/);
	});
});

// ─── the cards ───────────────────────────────────────────────────────────────

describe("the cards", () => {
	it("grouped: Applied N changes, Undo all while every one holds, a row each with its own Undo; undone and changed rows say so", () => {
		const list = [
			{ kind: "setting", courseId: "c", field: "pace", before: null, after: "crash", session: { chatId: "x", before: "efficient", after: "crash" } },
			{ kind: "depth", courseId: "c", before: { a: null }, after: { a: { depth: "recall", source: "learner" } }, names: { a: "Krebs cycle steps" } },
			{ kind: "teaching-note", courseId: "c", action: "added", before: null, after: { text: "More practice, fewer explanations" } },
		] as const;
		const html = renderToStaticMarkup(<FeedbackChangesView changes={list as never} status="applied" rowStatus={["applied", "applied", "applied"]} onUndoAll={() => {}} onUndoRow={() => {}} />);
		assert.match(html, /Applied 3 changes[\s\S]*data-testid="feedback-changes-undo-all"[^>]*>Undo all/);
		assert.match(html, /Class pace[\s\S]*crash[\s\S]*This session follows it now too[\s\S]*Krebs cycle steps: Recall[\s\S]*More practice, fewer explanations/);
		assert.equal((html.match(/data-testid="feedback-change-undo"/g) ?? []).length, 3);
		const partly = renderToStaticMarkup(<FeedbackChangesView changes={list as never} status="changed" rowStatus={["applied", "changed", "undone"]} onUndoAll={() => {}} onUndoRow={() => {}} />);
		assert.doesNotMatch(partly, /Undo all/);
		assert.equal((partly.match(/data-testid="feedback-change-undo"/g) ?? []).length, 1);
		assert.match(partly, /Undone or changed since\.[\s\S]*Undone\./);
		assert.equal(partShows({ type: "tool-feedback_apply", state: "output-available" } as never), true, "the card shows in the transcript");
		assert.equal(partShows({ type: "tool-feedback_apply", state: "input-available" } as never), false);
		const all = renderToStaticMarkup(<FeedbackChangesView changes={list as never} status="undone" rowStatus={["changed", "changed", "changed"]} onUndoAll={() => {}} onUndoRow={() => {}} />);
		assert.match(all, /Undid 3 changes/);
		assert.doesNotMatch(all, /feedback-change-undo"/);
	});

	it("this session's pace and the general profile have their own words", () => {
		const s = renderToStaticMarkup(<ClassChangeView change={{ kind: "session-setting", courseId: "c", chatId: "x", field: "pace", before: null, after: "thorough" }} status="applied" onUndo={() => {}} />);
		assert.match(s, /Pace · This session only[\s\S]*thorough[\s\S]*Was: default[\s\S]*The class keeps its own[\s\S]*Undo/);
		const p = renderToStaticMarkup(<ClassChangeView change={{ kind: "profile", courseId: "c", line: "Worked examples first", before: null, after: "Worked examples first" }} status="applied" onUndo={() => {}} />);
		assert.match(p, /How I learn best · Every class[\s\S]*Worked examples first[\s\S]*each class&#x27;s own settings and notes still come first/);
	});
});

