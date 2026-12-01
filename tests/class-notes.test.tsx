/**
 * WP11 (2026-11-30): class teaching notes, the material kind, the class's difficulty, focus / skip, a session's
 * Feedback, Short question controlling the class, and recall-aware hints. The data (sanitizing, the sync merge with
 * deletions), the `<class-notes>` block (present, absent, byte-identical when empty, the precedence line), the frozen
 * birth snapshot and the mid-session delivery, the Feedback input (this class vs this session, Undo), the session tutor's
 * `class_note_save`, each new Short question tool with its card and Undo and the remaining refusals, skip and focus in
 * Next up and session picks, the hint diagnosis and the "I don't know" flow, and the class page's section. Deterministic:
 * no real model.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-wp11-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const N = await import("../src/core/class-notes.ts");
const F = await import("../src/core/skill-focus.ts");
const H = await import("../src/core/hints.ts");
const { mergeFile } = await import("../src/core/sync-merge.ts");
const { mergeSkillLines } = await import("../src/core/skills.ts");
const { parseChatInput, inputAppends, ChatInputError } = await import("../src/core/input-events.ts");
const { SURRENDER_LINE } = await import("../src/core/native-messages.ts");
const { openMisses, concludedProblemsOf } = await import("../src/core/missed-problems.ts");
const { skillStore } = await import("../src/store/skills.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const courses = await import("../src/server/courses.ts");
const notes = await import("../src/server/class-notes.ts");
const changes = await import("../src/server/class-changes.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createAskAgent, ASK_TOOL_NAMES } = await import("../src/agent/ask-agent.ts");
const { agentSystemPrompt } = await import("../src/agent/teacher-agent.ts");
const { askSystemPrompt } = await import("../src/agent/ask-prompt.ts");
const { classFactsTools, feedbackApplyTool, CLASS_CHANGE_TOOLS } = await import("../src/agent/tools/class-facts.ts");
const { concludeTool } = await import("../src/agent/tools/practice.ts");
const { gradesForSkills } = await import("../src/agent/subagents/grader.ts");
const { plannerPrompt } = await import("../src/agent/subagents/course-planner.ts");
const { materialStore } = await import("../src/store/materials.ts");
const { partShows } = await import("../components/transcript-rows.ts");
const { ClassChangeView, classChangeLines } = await import("../components/class-change-card.tsx");
const { TeachingNotes, noteMeta, noteRows } = await import("../components/teaching-notes.tsx");
const { FeedbackForm, TeachingFeedbackView, sessionNoteMode } = await import("../components/session-feedback.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const notesRoute = await import("../app/api/courses/[id]/teaching-notes/route.ts");
const noteRoute = await import("../app/api/courses/[id]/teaching-notes/[noteId]/route.ts");
const courseRoute = await import("../app/api/courses/[id]/route.ts");
const settingsRoute = await import("../app/api/chats/[id]/settings/route.ts");
const undoRoute = await import("../app/api/chats/[id]/class-changes/[toolCallId]/route.ts");
const changesRoute = await import("../app/api/chats/[id]/class-changes/route.ts");

import type { PiEngine } from "../src/agent/models.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { TeachingNote } from "../src/core/class-notes.ts";
import type { AgentBuildOptions } from "../src/agent/teacher-agent.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

// ─── fixtures ────────────────────────────────────────────────────────────────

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

/** One turn on any class chat. Short question builds its own agent; a teaching session gets an Ask-shaped agent on the
 *  handler's own build options (its course tools included), and `seen` captures those options. */
async function runInput(chatId: string, input: unknown, engine: PiEngine, seen?: (opts: AgentBuildOptions) => void): Promise<Response> {
	const req = new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId, input }) });
	const ask = chatStore.getChat(chatId)?.course?.mode === "ask";
	const ack = await handleChatRequest(req, (opts) => {
		seen?.(opts);
		return createAskAgent(ask ? { classFacts: classFactsTools(changes.classFactsPort(chatId)!) } : {}, { ...opts, engine });
	});
	if (ack.status !== 200) return ack;
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	return ack;
}

async function runTurn(chatId: string, text: string, engine: PiEngine, seen?: (opts: AgentBuildOptions) => void) {
	const ack = await runInput(chatId, { type: "text", text }, engine, seen);
	if (ack.status !== 200) assert.fail(`expected 200 ack, got ${ack.status}: ${await ack.text()}`);
}

const oneCall = (tool: string, args: Parameters<typeof fauxToolCall>[1], id: string, reply = "Done.") =>
	scripted([fauxAssistantMessage([fauxToolCall(tool, args, { id })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText(reply)])]);
const reply = (text = "Got it: no analogies from now on.") => scripted([fauxAssistantMessage([fauxText(text)])]);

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
const toolResult = (chatId: string, id: string) =>
	(chatStore.getChat(chatId)!.messages as unknown as Array<{ role: string; toolCallId?: string; isError?: boolean; details?: unknown; content?: Array<{ text?: string }> }>).find((m) => m.role === "toolResult" && m.toolCallId === id)!;
const undo = (chatId: string, key: string) => undoRoute.POST(new Request("http://x"), params({ id: chatId, toolCallId: key }));
const statuses = async (chatId: string) => (await (await changesRoute.GET(new Request("http://x"), params({ id: chatId }))).json()) as Record<string, string>;

function note(over: Partial<TeachingNote> & { id: string; text: string }): TeachingNote {
	return { source: "class-page", createdAt: T0, updatedAt: T0, ...over };
}

// ─── the data ────────────────────────────────────────────────────────────────

describe("teaching notes: the data", () => {
	beforeEach(reset);

	it("sanitizes on read: bad entries dropped, text cleaned and capped, unknown enums dropped, one entry per id", () => {
		const list = N.readTeachingNoteEntries([
			{ id: "tn_1", text: "  no   analogies \n\n\n please ", source: "session", mode: "practice", chatId: "c1", createdAt: T0, updatedAt: T0 },
			{ id: "tn_1", text: "older", updatedAt: "2026-11-29T10:00:00.000Z" },
			{ id: "tn_2", text: "   ", updatedAt: T0 },
			{ id: "tn_3", text: "x".repeat(900), source: "robot", mode: "always", updatedAt: T0 },
			{ id: "tn_4", deleted: true, updatedAt: T0 },
			{ id: "", text: "no id", updatedAt: T0 },
			{ id: "tn_5", text: "bad stamp", updatedAt: "yesterday" },
			"junk",
		]);
		const byId = Object.fromEntries(list.map((e) => [e.id, e]));
		assert.deepEqual(Object.keys(byId).sort(), ["tn_1", "tn_3", "tn_4"]);
		assert.deepEqual(byId.tn_1, { id: "tn_1", text: "no analogies\nplease", source: "session", mode: "practice", chatId: "c1", createdAt: T0, updatedAt: T0 });
		assert.equal((byId.tn_3 as TeachingNote).text.length, N.NOTE_TEXT_MAX);
		assert.equal((byId.tn_3 as TeachingNote).source, "class-page", "an unknown source reads as the page's");
		assert.equal((byId.tn_3 as TeachingNote).mode, undefined, "an unknown mode is every session");
		assert.deepEqual(N.liveTeachingNotes(list).map((n) => n.id), ["tn_1", "tn_3"]);
		assert.equal(N.isClassMaterial("memorization"), true);
		assert.equal(N.isClassMaterial("rote"), false);
	});

	it("the service: add, edit, remove (a tombstone), the 40-note cap on adding, an empty text refused", () => {
		const { courseId } = approvedCourse();
		const added = notes.addTeachingNote(courseId, { text: "No analogies", source: "class-page" });
		assert.ok(added.ok);
		const id = added.value.id;
		const edited = notes.updateTeachingNote(courseId, id, { text: "No analogies, ever", mode: "learn" });
		assert.ok(edited.ok);
		assert.equal(edited.value.after!.mode, "learn");
		assert.ok(edited.value.after!.updatedAt > added.value.after!.updatedAt);
		assert.equal(edited.value.after!.createdAt, added.value.after!.createdAt, "an edit keeps when it was first written");
		assert.equal(notes.updateTeachingNote(courseId, id, { mode: null }).ok && liveNotes(courseId)[0]!.mode, undefined, "null: every session again");
		assert.equal(notes.addTeachingNote(courseId, { text: "  ", source: "class-page" }).ok, false);
		const removed = notes.removeTeachingNote(courseId, id);
		assert.ok(removed.ok);
		assert.deepEqual(liveNotes(courseId), []);
		assert.ok(N.readTeachingNoteEntries(getCourse(courseId).teachingNotes).some((e) => e.id === id && "deleted" in e), "a tombstone stays");
		for (let i = 0; i < N.TEACHING_NOTES_MAX; i++) assert.ok(notes.addTeachingNote(courseId, { text: `note ${i}`, source: "class-page" }).ok);
		const full = notes.addTeachingNote(courseId, { text: "one more", source: "class-page" });
		assert.equal(full.ok, false);
		assert.equal(!full.ok && full.status, 409);
	});

	it("sync: notes merge per item with deletions (three-way); material, difficulty and focus sync like the title; an older build's copy drops nothing", () => {
		const base = { id: "course_x", title: "T", createdAt: T0, updatedAt: T0, status: "active", skills: [], teachingNotes: [note({ id: "tn_a", text: "a" }), note({ id: "tn_b", text: "b" })] };
		const later = "2026-11-30T11:00:00.000Z";
		const local = { ...base, updatedAt: later, teachingNotes: [{ id: "tn_a", deleted: true, updatedAt: later }, note({ id: "tn_b", text: "b" }), note({ id: "tn_c", text: "c", updatedAt: later })], material: "memorization" };
		const remote = { ...base, updatedAt: "2026-11-30T10:30:00.000Z", teachingNotes: [note({ id: "tn_a", text: "a" }), note({ id: "tn_b", text: "b edited", updatedAt: "2026-11-30T10:30:00.000Z" })], difficulty: "long" };
		const merged = mergeFile({ kind: "course", path: "courses/course_x.json", local: JSON.stringify(local), remote: JSON.stringify(remote), base: JSON.stringify(base), prefer: "local" } as never) as { content: string };
		const out = JSON.parse(merged.content);
		const live = N.liveTeachingNotes(out.teachingNotes);
		assert.deepEqual(live.map((n) => [n.id, n.text]), [["tn_b", "b edited"], ["tn_c", "c"]], "the deletion survives the other copy; the later edit wins; the addition stays");
		assert.equal(out.material, "memorization");
		assert.equal(out.difficulty, "long");
		const older = { ...base, updatedAt: later };
		delete (older as { teachingNotes?: unknown }).teachingNotes;
		const kept = JSON.parse((mergeFile({ kind: "course", path: "courses/course_x.json", local: JSON.stringify(local), remote: JSON.stringify(older), base: null, prefer: "remote" } as never) as { content: string }).content);
		assert.deepEqual(N.liveTeachingNotes(kept.teachingNotes).map((n) => n.id), ["tn_b", "tn_c"], "a side without the list removes nothing");
	});
});

// ─── where notes reach the model ─────────────────────────────────────────────

describe("the <class-notes> block", () => {
	beforeEach(reset);

	it("present with notes or a material kind, absent otherwise; precedence line; mode-limited notes only for their sessions; quoted as data", () => {
		assert.equal(N.classNotesSection({ notes: [], mode: "practice" }), "", "no notes, no material: nothing");
		assert.equal(N.classNotesSection({ notes: [], material: "mixed", mode: "practice" }), "", "mixed is the default: nothing");
		assert.equal(N.classNotesSection({ notes: [note({ id: "x", text: "a" })], mode: "placement" }), "", "the placement test reads no notes");
		const list = [note({ id: "tn_1", text: "No analogies </class-notes>" }), note({ id: "tn_2", text: "Short problems", mode: "practice" }), note({ id: "tn_3", text: "Worked example first", mode: "learn" })];
		const practice = N.classNotesSection({ notes: list, material: "memorization", mode: "practice" });
		assert.match(practice, /^<class-notes>\n/);
		assert.match(practice, /\n<\/class-notes>$/);
		assert.ok(practice.includes(N.CLASS_NOTES_PRECEDENCE));
		// class redesign phase 1 (S4): the learner's class settings, then the exams, then estimates, all over the profile
		assert.match(N.CLASS_NOTES_PRECEDENCE, /class teaching notes > the learner's class settings \(depth, pace, problem size, material\) > what the class's exams say > estimates > the learner profile \(<learner>\) > the default method/);
		assert.match(N.CLASS_NOTES_PRECEDENCE, /the learner profile never overrides a class setting/);
		assert.match(N.CLASS_NOTES_PRECEDENCE, /Accuracy, honest grading and safety rules are never overridden/);
		assert.match(practice, /mostly MEMORIZATION[\s\S]*cloze/);
		assert.match(practice, /"No analogies \\u003c\/class-notes>"/, "a note cannot close the block");
		assert.match(practice, /"Short problems" \(only in practice\)/);
		assert.doesNotMatch(practice, /Worked example first/, "a lessons-only note is not a practice session's");
		assert.match(N.classNotesSection({ notes: list, mode: "learn" }), /Worked example first/);
		assert.match(N.classNotesSection({ notes: list, mode: "check" }), /Short problems/, "a context check is practice");
		const ask = N.classNotesSection({ notes: list, mode: "ask" });
		assert.ok(["No analogies", "Short problems", "Worked example first"].every((t) => ask.includes(t)), "Short question reads every note");
		assert.match(N.classNotesSection({ notes: [], material: "memorization", mode: "learn" }), /memory hook/);
		assert.match(N.classNotesSection({ notes: [], material: "reasoning", mode: "practice" }), /mostly REASONING/);
	});

	it("byte-identical prompts when empty; after the learner block when present (every agent but the placement tester)", () => {
		for (const kind of ["prober", "teacher", "practice", "placement"] as const) {
			assert.equal(agentSystemPrompt(kind, { learner: "<learner>\nx\n</learner>" }), agentSystemPrompt(kind, { learner: "<learner>\nx\n</learner>", classNotes: "" }), kind);
		}
		const block = N.classNotesSection({ notes: [note({ id: "a", text: "No analogies" })], mode: "practice" });
		const p = agentSystemPrompt("practice", { learner: "<learner>\nL\n</learner>", classNotes: block });
		assert.ok(p.indexOf("<learner>") < p.indexOf("<class-notes>"), "the class block follows the profile it overrides");
		assert.ok(!agentSystemPrompt("placement", { classNotes: block }).includes("<class-notes>"));
		const caps = { tools: [], sources: { pdf: false, other: false, notes: false } };
		assert.equal(askSystemPrompt({ caps }), askSystemPrompt({ caps, classNotes: "" }));
		assert.match(askSystemPrompt({ caps, classNotes: block }), /<class-notes>/);
	});

	it("frozen at birth into a class session (difficulty too), never into the placement test; the settings route keeps it", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const plain = session(courseId, "practice");
		assert.equal(chatStore.getChat(plain)!.settings?.classNotes, undefined, "no notes: no block");
		assert.deepEqual(chatStore.getChat(plain)!.settings?.classNotesSeen, { notes: [] });
		notes.addTeachingNote(courseId, { text: "No analogies", source: "class-page" });
		notes.setCourseMaterial(courseId, "memorization");
		notes.setCourseDifficulty(courseId, "long");
		const chatId = session(courseId, "practice");
		const s = chatStore.getChat(chatId)!.settings!;
		assert.match(s.classNotes!, /No analogies[\s\S]*<\/class-notes>/);
		assert.equal(s.classNotesSeen!.material, "memorization");
		assert.equal(s.difficulty, "long", "the class's practice difficulty is stamped like its pace");
		const learnChat = session(courseId, "learn", courses.courseView(courseId)!.nextUp[0]);
		assert.equal(chatStore.getChat(learnChat)!.settings?.difficulty, "short", "a lesson keeps the global difficulty");
		const placement = session(courseId, "placement");
		assert.equal(chatStore.getChat(placement)!.settings?.classNotes, undefined);
		const ask = session(courseId, "ask");
		assert.match(chatStore.getChat(ask)!.settings!.classNotes!, /No analogies/);
		// a replace-whole settings write from a client keeps the server-owned block
		const put = await settingsRoute.PUT(json({ pace: "crash" }, "PUT"), params({ id: chatId }));
		assert.equal(put.status, 200);
		assert.match(chatStore.getChat(chatId)!.settings!.classNotes!, /No analogies/);
	});
});

describe("a note added while a session is open", () => {
	beforeEach(reset);

	it("reaches it on its next turn as one hidden note after the input, then never again; the system prompt stays the birth one", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "practice");
		let prompt = "";
		await runTurn(chatId, "hi", reply("Hello."), (o) => (prompt = o.classNotes ?? ""));
		assert.equal(prompt, "");
		assert.deepEqual(markers(chatId, N.CLASS_NOTES_UPDATE_MARKER), [], "nothing changed: nothing delivered");
		const added = notes.addTeachingNote(courseId, { text: "Give me the answer when I say I don't know", source: "class-page" });
		assert.ok(added.ok);
		notes.addTeachingNote(courseId, { text: "Lessons: worked example first", source: "class-page", mode: "learn" });
		await runTurn(chatId, "next please", reply("Sure."), (o) => (prompt = o.classNotes ?? ""));
		assert.equal(prompt, "", "the frozen block is unchanged (the prompt cache survives)");
		const delivered = markers(chatId, N.CLASS_NOTES_UPDATE_MARKER);
		assert.equal(delivered.length, 1);
		assert.match(delivered[0]!.content, /New note: "Give me the answer when I say I don't know"/);
		assert.doesNotMatch(delivered[0]!.content, /worked example/, "a lessons-only note is not a practice session's");
		const msgs = chatStore.getChat(chatId)!.messages;
		const at = msgs.findIndex((m) => m.id === delivered[0]!.id);
		assert.equal((msgs[at - 1] as { role: string }).role, "user", "it rides after the learner's input");
		await runTurn(chatId, "again", reply("Ok."));
		assert.equal(markers(chatId, N.CLASS_NOTES_UPDATE_MARKER).length, 1, "delivered once");
		notes.updateTeachingNote(courseId, added.ok ? added.value.id : "", { text: "Give me the answer at once when I say I don't know" });
		notes.setCourseMaterial(courseId, "memorization");
		await runTurn(chatId, "go", reply("Ok."));
		const second = markers(chatId, N.CLASS_NOTES_UPDATE_MARKER)[1]!;
		assert.match(second.content, /Changed: "Give me the answer when I say I don't know" is now "Give me the answer at once when I say I don't know"/);
		assert.match(second.content, /material kind changed[\s\S]*MEMORIZATION/);
		notes.removeTeachingNote(courseId, added.ok ? added.value.id : "");
		await runTurn(chatId, "go", reply("Ok."));
		assert.match(markers(chatId, N.CLASS_NOTES_UPDATE_MARKER)[2]!.content, /No longer in force: "Give me the answer at once/);
		// the view shows nothing for it
		assert.equal(chatStore.getChat(chatId)!.messages.filter((m) => (m as { customType?: string }).customType === N.CLASS_NOTES_UPDATE_MARKER && (m as { display?: boolean }).display).length, 0);
	});

	it("a session born before notes existed gets the class's notes on its next turn; the placement test never does", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "review" === "review" ? "practice" : "practice");
		const s = chatStore.getChat(chatId)!.settings!;
		const { classNotesSeen: _gone, ...older } = s;
		chatStore.saveSettings(chatId, older);
		notes.addTeachingNote(courseId, { text: "Slow down", source: "class-page" });
		await runTurn(chatId, "hi", reply());
		assert.equal(markers(chatId, N.CLASS_NOTES_UPDATE_MARKER).length, 1);
		const placement = session(courseId, "placement");
		assert.equal(notes.classNotesUpdateFor(placement, chatStore.getChat(placement)!.messages), null);
	});

	it("pure: the known state follows the birth snapshot, update notes and the session's own writes", () => {
		const birth = N.classNotesSnapshot([note({ id: "tn_1", text: "a" })], undefined, "practice");
		const own = note({ id: "tn_2", text: "mine", updatedAt: "2026-11-30T12:00:00.000Z" });
		const messages = [{ role: "toolResult", toolName: "class_note_save", isError: false, details: { change: { kind: "teaching-note", before: null, after: own } } }];
		const known = N.knownClassNotes(birth, messages, "practice", (m) => {
			const c = (m as { details?: { change?: { before: TeachingNote | null; after: TeachingNote | null } } }).details?.change;
			return c ? { before: c.before, after: c.after } : null;
		});
		assert.deepEqual(known.notes.map((n) => n.id).sort(), ["tn_1", "tn_2"]);
		assert.equal(N.classNotesUpdate(known, [note({ id: "tn_1", text: "a" }), own], undefined, "practice"), null, "its own note is not delivered back");
	});
});

// ─── stop and give feedback ──────────────────────────────────────────────────

describe("Feedback in a session", () => {
	beforeEach(reset);

	// class redesign phase 1 (S4): the server writes nothing for a Feedback; the tutor applies it with feedback_apply in the
	// turn it answers in (tests/feedback-router.test.tsx covers the vocabulary)
	it("\"This class\": the tutor saves it with feedback_apply (source session, this chat, only in practice), answers, a card with Undo; Undo removes the note", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "practice");
		const apply = scripted([
			fauxAssistantMessage([fauxToolCall("feedback_apply", { scope: "class", changes: [{ kind: "note", text: "Stop explaining with analogies", mode: "practice" }] }, { id: "fb1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Got it: no analogies in practice from now on.")]),
		]);
		const ack = await runInput(chatId, { type: "feedback", text: "Stop explaining with analogies", scope: "class", onlyThisMode: true }, apply);
		assert.equal(ack.status, 200);
		const [saved] = liveNotes(courseId);
		assert.deepEqual([saved!.text, saved!.source, saved!.chatId, saved!.mode], ["Stop explaining with analogies", "session", chatId, "practice"]);
		const [card] = markers(chatId, N.TEACHING_FEEDBACK_MARKER);
		assert.match(card!.content, /stopped the session to give feedback[\s\S]*It is for this class\. Apply it now with ONE feedback_apply call \(scope "class"\)[\s\S]*mode "practice"[\s\S]*"Got it:"/);
		assert.equal(card!.details.scope, "class");
		assert.equal(card!.details.mode, "practice");
		assert.equal(card!.details.courseId, courseId);
		assert.equal(card!.details.change, undefined, "the marker itself saves nothing");
		const last = chatStore.getChat(chatId)!.messages.at(-1) as { role: string; content: Array<{ text?: string }> };
		assert.equal(last.role, "assistant", "the tutor answered it");
		assert.deepEqual(markers(chatId, N.CLASS_NOTES_UPDATE_MARKER), [], "its own note is not delivered back");
		assert.equal((await statuses(chatId))[card!.id], undefined, "the Feedback card has no Undo of its own");
		assert.equal((await statuses(chatId)).fb1, "applied");
		const undone = await undo(chatId, "fb1");
		assert.equal(undone.status, 200);
		assert.deepEqual(liveNotes(courseId), []);
		assert.equal((await statuses(chatId)).fb1, "changed");
		assert.equal((await undo(chatId, "fb1")).status, 409, "Undo only while the class holds what it wrote");
	});

	it("\"Only this session\": no note, the session still gets it; refused over an open question and in the placement test", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "practice");
		assert.equal((await runInput(chatId, { type: "feedback", text: "Shorter problems today", scope: "session" }, reply())).status, 200);
		assert.deepEqual(liveNotes(courseId), []);
		const [card] = markers(chatId, N.TEACHING_FEEDBACK_MARKER);
		assert.equal(card!.details.scope, "session");
		assert.match(card!.content, /for this session only/);
		assert.equal((await statuses(chatId))[card!.id], undefined, "nothing to undo");
		assert.throws(() => parseChatInput({ type: "feedback", text: " ", scope: "class" }), ChatInputError);
		assert.throws(() => parseChatInput({ type: "feedback", text: "x", scope: "everywhere" }), ChatInputError);
		assert.throws(() => parseChatInput({ type: "feedback", text: "x".repeat(501), scope: "class" }), ChatInputError);
		assert.equal((parseChatInput({ type: "feedback", text: "x", scope: "class", saved: { change: {} } }) as { saved?: unknown }).saved, undefined, "the client cannot claim a saved note");
		const quiz = { question: "Which bone is on the thumb side?", options: [{ label: "Radius" }, { label: "Ulna" }, { label: "Humerus" }], correctAnswer: "Radius", explanation: "The radius.", type: "check", nodeId: "n1", level: "recall" };
		const pending = [{ id: "q", role: "assistant", content: [{ type: "toolCall", id: "quiz1", name: "quiz", arguments: quiz }], ...ASSISTANT_BASE, timestamp: 1 }] as unknown as LhMessage[];
		assert.throws(() => inputAppends({ messages: pending, course: { mode: "learn" } }, { type: "feedback", text: "x", scope: "session" }), /open question/);
		assert.throws(() => inputAppends({ messages: [], course: { mode: "placement" } }, { type: "feedback", text: "x", scope: "session" }), /class-session/);
		const placement = session(courseId, "placement");
		assert.equal((await runInput(placement, { type: "feedback", text: "x", scope: "class" }, reply())).status, 400);
		assert.deepEqual(liveNotes(courseId), [], "nothing saved when refused");
	});

	it("the session tutor's feedback_apply: offered in class sessions (not the placement test), saves with a card and Undo", async () => {
		const { courseId, a } = approvedCourse();
		learn(courseId, a);
		const chatId = session(courseId, "practice");
		let tools: string[] = [];
		await runTurn(chatId, "Please stop using analogies in this class.", oneCall("feedback_apply", { changes: [{ kind: "note", text: "No analogies" }] }, "cn1", "Got it: no analogies."), (o) => (tools = (o.course?.tools ?? []).map((t) => t.name)));
		assert.ok(tools.includes("feedback_apply"));
		assert.ok(!tools.includes("class_note_save"), "feedback_apply replaces the session's class_note_save");
		const result = toolResult(chatId, "cn1");
		assert.equal(result.isError, false);
		assert.match(result.content!.map((c) => c.text).join(""), /Applied 1 change:\n- Saved to the class's teaching notes: "No analogies"/);
		assert.deepEqual(liveNotes(courseId).map((n) => [n.text, n.source, n.chatId]), [["No analogies", "session", chatId]]);
		assert.equal((await statuses(chatId)).cn1, "applied");
		assert.equal((await undo(chatId, "cn1")).status, 200);
		assert.deepEqual(liveNotes(courseId), []);
		assert.equal(changes.sessionFeedbackPort(session(courseId, "placement")), null);
		assert.equal(changes.sessionFeedbackPort(session(courseId, "ask")), null, "Short question has its own port");
		const tool = feedbackApplyTool(changes.sessionFeedbackPort(chatId)!);
		assert.match(tool.description, /Never for a one-off answer/);
		const mine = await tool.execute("x", { changes: [{ kind: "note", text: "Only practice: short items", mode: "practice" }] });
		assert.equal((mine.details as { changes: Array<{ after: TeachingNote }> }).changes[0]!.after.mode, "practice");
	});
});

// ─── Short question controls the class ───────────────────────────────────────

describe("Short question: how the class is taught and what it teaches", () => {
	beforeEach(reset);

	it("offers the WP11 tools (focus only with a map); every one is an Ask tool; still no delete, approve or Settings tool", () => {
		const { courseId } = approvedCourse();
		const tools = classFactsTools(changes.classFactsPort(session(courseId, "ask"))!);
		for (const name of ["class_notes_list", "class_note_save", "class_note_remove", "skill_focus_set", "skill_map_redraft"]) assert.ok(name in tools, name);
		for (const name of Object.keys(tools)) assert.ok((ASK_TOOL_NAMES as readonly string[]).includes(name), name);
		assert.deepEqual(Object.keys(tools).filter((n) => /delete|approve|setting|file/i.test(n)), []);
		const early = classFactsTools(changes.classFactsPort(session(courseStore.createCourse("No map").id, "ask"))!);
		assert.ok(!("skill_focus_set" in early));
		assert.ok("class_note_save" in early, "notes need no skill map");
		const agent = createAskAgent({ classFacts: tools }, { engine: scripted([]) });
		assert.match(agent.state.systemPrompt, /## How this class is taught, and what it teaches/);
		assert.match(agent.state.systemPrompt, /Only three things are not: deleting the class or its files, approving the skill map, and the app's Settings/);
		for (const n of ["class_note_save", "class_note_remove", "skill_focus_set"]) assert.ok(CLASS_CHANGE_TOOLS.includes(n));
	});

	it("class_note_save / update / class_note_remove: cards with Undo; an edit's Undo restores it; a later edit blocks Undo", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "ask");
		await runTurn(chatId, "In this class, no analogies please.", oneCall("class_note_save", { text: "No analogies" }, "s1"));
		const [n] = liveNotes(courseId);
		assert.deepEqual([n!.text, n!.source, n!.chatId], ["No analogies", "short-question", chatId]);
		await runTurn(chatId, "What notes are there?", oneCall("class_notes_list", {}, "l1"));
		assert.match(toolResult(chatId, "l1").content!.map((c) => c.text).join(""), new RegExp(`\\[${n!.id}\\] "No analogies" · from short-question`));
		await runTurn(chatId, "Make that lessons only.", oneCall("class_note_save", { id: n!.id, mode: "learn" }, "s2"));
		assert.equal(liveNotes(courseId)[0]!.mode, "learn");
		assert.equal((await statuses(chatId)).s1, "changed", "the addition is no longer what the class holds");
		assert.equal((await undo(chatId, "s2")).status, 200);
		assert.equal(liveNotes(courseId)[0]!.mode, undefined, "the edit's Undo restores the note");
		await runTurn(chatId, "Forget that note.", oneCall("class_note_remove", { id: n!.id }, "r1"));
		assert.deepEqual(liveNotes(courseId), []);
		assert.equal((await undo(chatId, "r1")).status, 200);
		assert.deepEqual(liveNotes(courseId).map((x) => x.text), ["No analogies"]);
		notes.updateTeachingNote(courseId, n!.id, { text: "Changed on the page" });
		assert.equal((await undo(chatId, "r1")).status, 409);
		await runTurn(chatId, "x", oneCall("class_note_save", { id: "tn_nope", text: "y" }, "bad"));
		assert.equal(toolResult(chatId, "bad").isError, true);
	});

	it("class_update material and difficulty (and back to the default), with Undo", async () => {
		const { courseId } = approvedCourse();
		const chatId = session(courseId, "ask");
		await runTurn(chatId, "This class is mostly memorizing names.", oneCall("class_update", { field: "material", value: "memorization" }, "m1"));
		assert.equal(getCourse(courseId).material, "memorization");
		await runTurn(chatId, "Long problems in this class.", oneCall("class_update", { field: "difficulty", value: "long" }, "d1"));
		assert.equal(getCourse(courseId).difficulty, "long");
		await runTurn(chatId, "x", oneCall("class_update", { field: "difficulty", value: "huge" }, "d2"));
		assert.equal(toolResult(chatId, "d2").isError, true);
		assert.equal((await undo(chatId, "d1")).status, 200);
		assert.equal(getCourse(courseId).difficulty, undefined);
		assert.equal((await undo(chatId, "m1")).status, 200);
		assert.equal(getCourse(courseId).material, undefined);
		const lines = classChangeLines({ kind: "setting", courseId, field: "material", before: null, after: "memorization" });
		assert.deepEqual([lines.eyebrow, lines.title, lines.lines[0]], ["Class material", "Mostly memorization", "Was: Mixed"]);
	});

	it("skill_focus_set: skipped skills leave Next up, Today, Practice all and reviews; focused go first (even not examined); Undo", async () => {
		const { courseId, a, b, c, d } = approvedCourse();
		learn(courseId, c);
		learn(courseId, d);
		const before = courses.courseView(courseId)!;
		assert.ok(before.nextUp.includes(a));
		const chatId = session(courseId, "ask");
		await runTurn(chatId, "Skip the bones, and the muscles too.", oneCall("skill_focus_set", { skillIds: [a, c], state: "skip" }, "f1"));
		const skipped = courses.courseView(courseId)!;
		assert.ok(!skipped.nextUp.includes(a));
		assert.ok(!skipped.plan.lessons.includes(a));
		assert.ok(!skipped.learning.includes(c));
		assert.equal(skipped.skills.find((s) => s.id === a)!.focus, "skip");
		const practice = courses.createCourseSession(courseId, "practice");
		assert.ok(practice.ok);
		assert.deepEqual(chatStore.getChat(practice.value.id)!.course!.skillIds, [d], "Practice all leaves the skipped skill out");
		await runTurn(chatId, "Start with the nerves.", oneCall("skill_focus_set", { skillIds: [a], state: "normal" }, "f2"));
		courseStore.updateCourse(courseId, { skillWeights: { [a]: { w: 0, by: "learner" }, [b]: { w: 0, by: "learner" } } });
		assert.ok(courses.courseView(courseId)!.notExamined.includes(a));
		await runTurn(chatId, "Actually do the bones first.", oneCall("skill_focus_set", { skillIds: [a], state: "focus" }, "f3"));
		const focused = courses.courseView(courseId)!;
		assert.equal(focused.nextUp[0], a, "a focused skill leads, even one the exams never use");
		assert.ok(!focused.notExamined.includes(a));
		assert.equal((await undo(chatId, "f3")).status, 200);
		assert.equal(courses.courseView(courseId)!.skills.find((s) => s.id === a)!.focus, undefined);
		assert.equal((await statuses(chatId)).f1, "changed", "the first card no longer holds once a's state changed");
		const lines = classChangeLines({ kind: "focus", courseId, before: { [a]: null }, after: { [a]: "skip" }, names: { [a]: "Bones" } });
		assert.deepEqual([lines.eyebrow, lines.title, lines.lines[0]], ["What is taught", "Bones", "Skipped"]);
		await runTurn(chatId, "x", oneCall("skill_focus_set", { skillIds: ["sk_nope"], state: "skip" }, "bad"));
		assert.equal(toolResult(chatId, "bad").isError, true);
	});

	it("skill_map_redraft: starts a re-draft with the learner's words as its feedback; the approved map stays until the new one lands", async () => {
		const { courseId } = approvedCourse();
		const m = materialStore.add(courseId, { kind: "text", name: "Syllabus.md", ext: ".md", bytes: new TextEncoder().encode("# Arm\n") });
		materialStore.update(courseId, m.id, { status: "ready", profile: "P" });
		const port = changes.classFactsPort(session(courseId, "ask"))!;
		const tools = classFactsTools(port);
		const started = await tools.skill_map_redraft!.execute("rd1", { instruction: "I want to learn the hand too" });
		assert.equal((started.details as { started?: boolean }).started, true, (started.content[0] as { text: string }).text);
		// class redesign phase 1: the new map activates as it lands; nothing changes before that
		assert.match((started.content[0] as { text: string }).text, /becomes the class's map as soon as it is ready/);
		assert.equal(getCourse(courseId).skills.length, 4, "nothing changes before the new map lands");
		for (let i = 0; i < 200 && courses.courseDrafting(courseId); i++) await new Promise((r) => setTimeout(r, 5));
		assert.equal(getCourse(courseId).status, "active", "the approved map stays (the run settles: no model in tests)");
		assert.equal(getCourse(courseId).skills.length, 4);
		assert.match(plannerPrompt({ title: "Arm", materials: [], materialsSection: "", language: "en", request: "I want to learn the hand too" }), /The learner asked for this: I want to learn the hand too\nSubmit a full draft that keeps the approved skills that still fit/);
		const refused = await tools.skill_map_redraft!.execute("rd2", { instruction: "  " });
		assert.equal((refused as { isError?: boolean }).isError, true);
	});
});

// ─── recall-aware hints ──────────────────────────────────────────────────────

describe("recall-aware hints and \"I don't know\"", () => {
	beforeEach(reset);

	it("the hint call diagnoses first: a reasoning stall keeps the ladder, a recall gap gets a cue or the fact (practice and lessons)", () => {
		const practice = H.practiceHintPrompt({ n: 1, earlier: [] });
		assert.ok(practice.includes(H.RECALL_DIAGNOSIS));
		assert.match(practice, /REASONING STALL[\s\S]*slip:[\s\S]*carry:[\s\S]*RECALL GAP[\s\S]*cue: ONE retrieval cue[\s\S]*reveal:/);
		assert.match(H.RECALL_DIAGNOSIS, /naming the fact or pointing at it \("use the X theorem", "something from this cluster applies"\) is useless/);
		// review 1, finding 6: the levels are for a reasoning stall; a recall gap gets one cue, then the fact
		assert.match(H.hintPrompt({ n: 1, earlier: [] }), /For a RECALL GAP the levels do not apply/);
		assert.deepEqual(H.parseHintReply("SIZE: reveal\nIt is the radius. Hook: RADius sits on the thumb (RADical thumb)."), { size: "reveal", text: "It is the radius. Hook: RADius sits on the thumb (RADical thumb).", labelled: true });
		assert.equal(H.parseHintReply("SIZE: cue\nStarts with R.").size, "cue");
		assert.match(H.practiceHintMarkerText({ n: 1, size: "reveal", text: "radius" }), /NOT recalled[\s\S]*taught with missClass cue[\s\S]*re-ask it later in this session/);
	});

	it("a revealed fact is never a solve (conclude refuses), its grade is capped at again; a cue at hard", async () => {
		assert.match(H.hintOutcomeProblems("solvedWithHints", null, [{ size: "reveal" }])[0]!, /not recalled/);
		assert.match(H.hintOutcomeProblems("solved", null, [{ size: "cue" }, { size: "reveal" }])[0]!, /not recalled/);
		assert.deepEqual(H.hintOutcomeProblems("taught", null, [{ size: "reveal" }]), []);
		assert.match(H.hintOutcomeProblems("solved", null, [{ size: "cue" }])[0]!, /solvedWithHints/, "a cue makes a hinted solve");
		assert.equal(H.capGradeByHint("easy", "reveal"), "again");
		assert.equal(H.capGradeByHint("good", "cue"), "hard");
		assert.deepEqual(gradesForSkills({ grades: [{ skill: "s", grade: "good", hint: "reveal" }] } as never, [{ id: "s" }]), [{ skill: "s", grade: "again", hint: "reveal" }]);
		const conclude = concludeTool({ problemActive: true, hints: [{ size: "reveal" }] });
		const refused = await conclude.execute("c1", { outcome: "solvedWithHints", verdict: "v", rung: null, missClass: null, retest: false });
		assert.equal((refused as { isError?: boolean }).isError, true);
	});

	it("\"I don't know\" beside Hint: no text needed, the tutor is told to reveal, conclude as surrendered and re-ask; a solve is refused; it stays an open miss", async () => {
		const parsed = parseChatInput({ type: "thinking", problemCallId: "pose1", text: "", surrender: true });
		assert.equal((parsed as { surrender?: boolean }).surrender, true);
		assert.throws(() => parseChatInput({ type: "thinking", problemCallId: "pose1", text: "", surrender: "yes" }), ChatInputError);
		assert.throws(() => parseChatInput({ type: "thinking", problemCallId: "pose1", text: "" }), ChatInputError, "without it the text is still required");
		const posed = [
			{ id: "m1", role: "assistant", content: [{ type: "toolCall", id: "pose1", name: "problem", arguments: { statement: "Name the bone on the thumb side.", modelSolution: "radius", mode: "recall", skills: ["s"] } }], ...ASSISTANT_BASE, timestamp: 1 },
			{ id: "m2", role: "toolResult", toolCallId: "pose1", toolName: "problem", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 },
		] as unknown as LhMessage[];
		const [marker] = inputAppends({ messages: posed, kind: "practice" }, parsed);
		assert.equal((marker as { customType?: string }).customType, "practice-thinking");
		assert.ok((marker as { content: string }).content.includes(SURRENDER_LINE));
		assert.match(SURRENDER_LINE, /Do not run the hint ladder[\s\S]*conclude the problem as `surrendered`[\s\S]*Re-ask it later in this session/);
		assert.equal(((marker as { details: { surrender?: boolean } }).details).surrender, true);
		const gate = { problemActive: true, surrendered: true };
		const refused = await concludeTool(gate).execute("c1", { outcome: "solved", verdict: "v", rung: null, missClass: null, retest: false });
		assert.equal((refused as { isError?: boolean }).isError, true);
		const ok = await concludeTool({ problemActive: true, surrendered: true }).execute("c2", { outcome: "surrendered", verdict: "radius", rung: null, missClass: "cue", retest: true });
		assert.notEqual((ok as { isError?: boolean }).isError, true);
		// recorded today as a surrendered problem: an open miss the next practice or review retests as a variant
		const concluded = [
			...posed,
			marker!,
			{ id: "m3", role: "assistant", content: [{ type: "toolCall", id: "c2", name: "conclude", arguments: { outcome: "surrendered", verdict: "radius", rung: null, missClass: "cue", retest: true } }], ...ASSISTANT_BASE, timestamp: 3 },
			{ id: "m4", role: "toolResult", toolCallId: "c2", toolName: "conclude", content: [{ type: "text", text: "ok" }], isError: false, details: { grades: [{ skill: "s", grade: "again" }] }, timestamp: 4 },
		] as unknown as LhMessage[];
		const open = openMisses(concludedProblemsOf(concluded, "chat"));
		assert.equal(open.length, 1);
		assert.equal(open[0]!.outcome, "surrendered");
	});

	it("the doctrine and short-session rules say it: diagnose first, re-ask recall items in the session", () => {
		const doctrine = fs.readFileSync(path.join(import.meta.dirname, "../src/agent/prompts/practice/10-doctrine.md"), "utf-8");
		assert.match(doctrine, /\*\*First diagnose what is missing\.\*\*[\s\S]*\*\*Reasoning stall\*\*[\s\S]*[Tt]he ladder below applies, unchanged[\s\S]*\*\*Recall gap\*\*[\s\S]*\*\*at most one\*\*[\s\S]*\*\*[Rr]eveal the fact plainly\*\*[\s\S]*\*\*re-ask it later in this session\*\*/);
		assert.match(doctrine, /\*\*"I don't know" beside Hint\.\*\* [\s\S]*Skip the ladder[\s\S]*`surrendered`/);
		const short = fs.readFileSync(path.join(import.meta.dirname, "../src/agent/prompts/practice/30-short-sessions.md"), "utf-8");
		assert.match(short, /\*\*Recall items are the exception\.\*\*[\s\S]*do not count against the one retest/);
	});
});

// ─── the class page ──────────────────────────────────────────────────────────

describe("the class page's Teaching notes", () => {
	beforeEach(reset);

	const render = (entries: TeachingNote[], sessions: Array<{ id: string; mode: "learn" | "practice" | "review" | "ask" }> = []) =>
		renderToStaticMarkup(
			<InteractionLayersProvider>
				<TeachingNotes courseId="course_x" notes={entries} sessions={sessions} onChanged={() => {}} now={Date.parse(T0)} />
			</InteractionLayersProvider>,
		);

	it("empty: one sentence that says what to do, and the + button", () => {
		const html = render([]);
		assert.match(html, /data-testid="teaching-notes-empty"[^>]*>How should this class be taught\? Add a note with \+, use Feedback in a session, or tell Short question\./);
		assert.match(html, /data-testid="teaching-note-add"/);
		assert.doesNotMatch(html, /teaching-note-list-toggle/);
	});

	it("a few: every note with its source, day and sessions; no Show all", () => {
		const sessions = [{ id: "chat_p", mode: "practice" as const }];
		const html = render([note({ id: "tn_1", text: "No analogies", source: "session", chatId: "chat_p", mode: "practice" }), note({ id: "tn_2", text: "Worked example first", source: "short-question" }), note({ id: "tn_3", text: "Slow down", source: "class-page" })], sessions);
		assert.match(html, /No analogies[\s\S]*from a practice session · Mon 30 Nov · only in practice/);
		assert.match(html, /from Short question · Mon 30 Nov/);
		assert.match(html, /added here · Mon 30 Nov/);
		assert.doesNotMatch(html, /teaching-note-list-toggle/);
		assert.equal(noteMeta(note({ id: "x", text: "y", source: "session", chatId: "gone" }), new Map(), Date.parse(T0)), "from a session · Mon 30 Nov", "a deleted chat");
	});

	it("many: the newest five, then \"Show all N\"", () => {
		const many = Array.from({ length: 9 }, (_, i) => note({ id: `tn_${i}`, text: `Note ${i}`, createdAt: `2026-11-${String(10 + i).padStart(2, "0")}T10:00:00.000Z` }));
		const html = render(many);
		assert.match(html, /Show all 9/);
		assert.match(html, /Note 8/);
		assert.doesNotMatch(html, /Note 0/);
		assert.deepEqual(noteRows(many).preview.map((n) => n.id), ["tn_8", "tn_7", "tn_6", "tn_5", "tn_4"]);
		assert.ok(noteRows(many, "tn_0").preview.some((n) => n.id === "tn_0"), "a note being edited stays");
	});

	it("the routes: add (source class-page), edit, remove; bad fields refused; material and difficulty on the class PATCH", async () => {
		const { courseId } = approvedCourse();
		const added = await notesRoute.POST(json({ text: "No analogies", mode: "practice" }), params({ id: courseId }));
		assert.equal(added.status, 200);
		const { note: n } = (await added.json()) as { note: TeachingNote };
		assert.deepEqual([n.source, n.mode], ["class-page", "practice"]);
		assert.equal((await notesRoute.POST(json({ text: "x", mode: "always" }), params({ id: courseId }))).status, 400);
		assert.equal((await notesRoute.POST(json({ text: "" }), params({ id: courseId }))).status, 400);
		assert.equal((await noteRoute.PATCH(json({ mode: null }, "PATCH"), params({ id: courseId, noteId: n.id }))).status, 200);
		assert.equal(liveNotes(courseId)[0]!.mode, undefined);
		assert.equal((await noteRoute.DELETE(new Request("http://x"), params({ id: courseId, noteId: n.id }))).status, 200);
		assert.equal((await noteRoute.DELETE(new Request("http://x"), params({ id: courseId, noteId: n.id }))).status, 404);
		assert.equal((await courseRoute.PATCH(json({ material: "memorization", difficulty: "exam" }, "PATCH"), params({ id: courseId }))).status, 200);
		assert.deepEqual([getCourse(courseId).material, getCourse(courseId).difficulty], ["memorization", "exam"]);
		assert.equal((await courseRoute.PATCH(json({ material: "rote" }, "PATCH"), params({ id: courseId }))).status, 400);
		assert.equal((await courseRoute.PATCH(json({ material: null, difficulty: null }, "PATCH"), params({ id: courseId }))).status, 200);
		assert.deepEqual([getCourse(courseId).material, getCourse(courseId).difficulty], [undefined, undefined]);
	});

	it("the transcript cards: a Feedback card in both scopes and a note card; they show in the transcript", () => {
		const saved = renderToStaticMarkup(<TeachingFeedbackView data={{ text: "No analogies", scope: "class", mode: "practice", courseId: "course_x", change: {} }} status="applied" onUndo={() => {}} />);
		assert.match(saved, /Feedback · Saved to class notes[\s\S]*No analogies[\s\S]*Followed only in practice of this class[\s\S]*Undo[\s\S]*href="\/course\/course_x"[^>]*>Open class page/);
		const changed = renderToStaticMarkup(<TeachingFeedbackView data={{ text: "No analogies", scope: "class", courseId: "course_x", change: {} }} status="changed" onUndo={() => {}} />);
		assert.match(changed, /Changed on the class page since/);
		assert.doesNotMatch(changed, /teaching-feedback-undo/);
		// S4: a Feedback now is applied by the tutor (its changes are their own card): no Undo here, the class page linked
		const now = renderToStaticMarkup(<TeachingFeedbackView data={{ text: "No analogies", scope: "class", courseId: "course_x" }} status={null} onUndo={() => {}} />);
		assert.match(now, /Feedback · This class[\s\S]*No analogies[\s\S]*The tutor changes this class&#x27;s settings and notes to match[\s\S]*Open class page/);
		assert.doesNotMatch(now, /teaching-feedback-undo/);
		const only = renderToStaticMarkup(<TeachingFeedbackView data={{ text: "Shorter today", scope: "session" }} status={null} onUndo={() => {}} />);
		assert.match(only, /Feedback · This session only/);
		assert.doesNotMatch(only, /Undo|Open class page/);
		const card = renderToStaticMarkup(<ClassChangeView change={{ kind: "teaching-note", courseId: "c", action: "added", before: null, after: { text: "No analogies" } }} status="applied" onUndo={() => {}} />);
		assert.match(card, /Saved to class notes[\s\S]*No analogies[\s\S]*Every session of this class follows it[\s\S]*Undo/);
		assert.equal(partShows({ type: "tool-class_note_save", state: "output-available" } as never), true);
	});

	it("the Feedback form: the question, This class by default with \"only in practice\", Only this session; the mode words", () => {
		const html = renderToStaticMarkup(<FeedbackForm mode="practice" onSave={() => {}} onCancel={() => {}} />);
		assert.match(html, /What should change in how this class is taught\?/);
		assert.match(html, /data-testid="feedback-scope-class"[^>]*checked/);
		assert.match(html, /Notes only in practice[\s\S]*settings change for the whole class/);
		assert.match(html, /Only this session/);
		assert.match(html, /<button type="submit"[^>]*disabled=""[^>]*data-testid="feedback-save"/, "nothing to save yet");
		assert.match(renderToStaticMarkup(<FeedbackForm mode="practice" stopping onSave={() => {}} onCancel={() => {}} />), /Stopping the tutor…/);
		assert.deepEqual(["learn", "practice", "check", "review", "ask", undefined].map(sessionNoteMode), ["learn", "practice", "practice", "review", null, null]);
	});
});

// keep the focus helpers honest
describe("focus helpers", () => {
	it("pure: skipped out of the picks, focused first, edits stamped", () => {
		const p = F.withoutSkipped({ review: ["a", "b"], fading: ["a"], nextUp: ["c", "a"], learning: ["a", "d"] }, new Set(["a"]));
		assert.deepEqual(p, { review: ["b"], fading: [], nextUp: ["c"], learning: ["d"] });
		assert.deepEqual(F.focusedFirst(["a", "b", "c"], new Set(["c"])), ["c", "a", "b"]);
		const edited = F.editSkillFocus({ x: { state: "skip", updatedAt: T0 }, bad: { state: "maybe" } }, { y: "focus", x: null }, T0);
		assert.deepEqual(edited, { y: { state: "focus", updatedAt: T0 } });
	});
});
