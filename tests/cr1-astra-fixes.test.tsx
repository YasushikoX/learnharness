/**
 * Class redesign phase 1, the GPT Astra review's fix pass (council/reviews/cr1-review-astra.md): writers patch one field
 * (2), mixed problems record a depth per skill (3), a lesson's final problem carries the depth it was posed at (4), a
 * finish with no answered final is no clean evidence (5), page Undo by a server-stored id (6), conditions per field
 * (7), "Let the exams decide" falls back to the exams' result (8), a check on a never-learned skill (9), a depth for an
 * assessment that lacks the skill (10), format guidance from all three shares (11), the pace deadline from the session's
 * target (12), the conditions form's dirty fields (14). Finding 1 (sync) is tests/cr1-astra-sync.test.ts; 13 is
 * tests/conclude-card-later.test.tsx. Deterministic: no network, no real model; LH_DATA_DIR isolates.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cr1-astra-"));
process.env.LH_DATA_DIR = TMP_DATA;

const mastery = await import("../src/core/mastery.ts");
const A = await import("../src/core/assessments.ts");
const DD = await import("../src/core/depth-data.ts");
const { resolveConditions } = await import("../src/core/depth.ts");
const { formatGuidance, conditionsBlock } = await import("../src/core/depth-prompts.ts");
const { stampFinalDepth } = await import("../src/core/final-problem.ts");
const { mergeFile } = await import("../src/core/sync-merge.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { skillStore } = await import("../src/store/skills.ts");
const courses = await import("../src/server/courses.ts");
const classDepth = await import("../src/server/class-depth.ts");
const { createPracticeGate, problemTool } = await import("../src/agent/tools/practice.ts");
const { lessonGradeHook } = await import("../src/agent/lesson-grade.ts");
const { installPracticeGrader } = await import("../src/agent/practice-grade.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { condBodyOf, condFormOf } = await import("../components/upcoming-list.tsx");
const { LEDGER_FILES } = await import("../config.ts");
import type { AfterToolCallContext } from "@earendil-works/pi-agent-core";
import type { CourseRecord, SkillLine } from "../src/core/contracts.ts";
import type { Assessment } from "../src/core/assessments.ts";
import type { ExamConditions, SkillDepth } from "../src/core/depth.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { TeacherToolContext } from "../src/agent/tools.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

const T1 = "2026-11-30T10:00:00.000Z";
const T2 = "2026-11-30T11:00:00.000Z";
const sd = (depth: SkillDepth["depth"], source: SkillDepth["source"], updatedAt = T1, reason?: string): SkillDepth => ({ depth, source, ...(reason ? { reason } : {}), updatedAt });
const cond = (source: ExamConditions["source"], updatedAt: string, extra: Partial<ExamConditions> = {}): ExamConditions => ({ ...extra, source, updatedAt });

const STAMPS = { api: "faux", provider: "test", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
let t = 1_000;
const assistant = (content: unknown[]): LhMessage => ({ id: `m${t}`, role: "assistant", content, ...STAMPS, stopReason: "toolUse", timestamp: t++ }) as unknown as LhMessage;
const block = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });
const call = (id: string, name: string, args: Record<string, unknown>): LhMessage => assistant([block(id, name, args)]);
const res = (toolCallId: string, toolName: string, details?: unknown): LhMessage =>
	({ id: `m${t}`, role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "ok" }], details, isError: false, timestamp: t++ }) as unknown as LhMessage;

const skillLine = (id: string, name: string, requires: string[] = []): SkillLine => ({ id, name, statement: `Do ${name}`, requires, restsOn: [], createdAt: "2026-11-01T00:00:00Z" });
function reset(): void {
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	fs.rmSync(LEDGER_FILES.skills, { force: true });
	courses.clearCourseEvidenceCache();
}
/** An active class: a, and b which builds on a (so b is locked until a is learned). */
function activeClass(patch: Partial<CourseRecord> = {}): string {
	const c = courses.createCourse("Calc");
	skillStore.appendSkillLines([skillLine("sk_a", "A"), skillLine("sk_b", "B", ["sk_a"])]);
	courseStore.updateCourse(c.id, { status: "active", skills: ["sk_a", "sk_b"], language: "en", ...patch });
	return c.id;
}
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const item = (id: string, over: Partial<Assessment> = {}): Assessment => ({ id, kind: "quiz", title: id, topics: "", skillIds: [], source: "manual", updatedAt: T1, ...over });
const stored = (courseId: string, id: string) => A.readAssessmentEntries(courseStore.getCourse(courseId)!.assessments).find((e) => e.id === id) as Assessment & { conditions?: ExamConditions | null };

// ─── 2: writers patch only the field they change ─────────────────────────────

describe("the assessment writers patch only the field they change (fix 2)", () => {
	beforeEach(reset);

	it("clearing the last override writes {}; a depth edit keeps a stored null; undoing conditions to none writes null; a merge keeps the clears", () => {
		const courseId = activeClass({ assessments: [item("as_q", { skillIds: ["sk_a"], skillDepths: { sk_a: sd("recall", "learner") }, conditions: null })] });
		// clear the last override: an explicit {} (never an absent field), and the stored conditions: null stays verbatim
		const cleared = classDepth.setSkillDepths(courseId, { sk_a: null }, { assessmentId: "as_q" });
		assert.ok(cleared.ok);
		assert.deepEqual(stored(courseId, "as_q").skillDepths, {});
		assert.equal(stored(courseId, "as_q").conditions, null, "the other field verbatim, its null included");
		// a depth edit keeps conditions: null too
		assert.ok(classDepth.setSkillDepths(courseId, { sk_a: "derive" }, { assessmentId: "as_q" }).ok);
		assert.equal(stored(courseId, "as_q").conditions, null);
		// conditions set, then undone back to none: null, and the depth map untouched
		const set = classDepth.setConditions(courseId, "as_q", { minutes: 45 });
		assert.ok(set.ok);
		const depthsBefore = stored(courseId, "as_q").skillDepths;
		assert.ok(classDepth.revertConditionsChange(courseId, set.value.change).ok);
		assert.equal(stored(courseId, "as_q").conditions, null);
		assert.deepEqual(stored(courseId, "as_q").skillDepths, depthsBefore);
		// clear it, set it again, then Undo that set: back to the explicit {} (never an absent field)
		assert.ok(classDepth.setSkillDepths(courseId, { sk_a: null }, { assessmentId: "as_q" }).ok);
		const reset = classDepth.setSkillDepths(courseId, { sk_a: "apply" }, { assessmentId: "as_q" });
		assert.ok(reset.ok);
		assert.ok(classDepth.revertDepthChange(courseId, reset.value.change).ok);
		assert.deepEqual(stored(courseId, "as_q").skillDepths, {});
		// a concurrent merge against a device that still holds the old override keeps the clear
		const baseFile = JSON.stringify({ id: courseId, version: 1, title: "Calc", updatedAt: T1, skills: ["sk_a"], assessments: [item("as_q", { skillIds: ["sk_a"], skillDepths: { sk_a: sd("recall", "learner") } })] }, null, "\t");
		const local = JSON.stringify(courseStore.getCourse(courseId), null, "\t");
		const otherDevice = JSON.parse(baseFile) as Record<string, unknown>;
		otherDevice.title = "Calc (renamed)";
		otherDevice.updatedAt = T2;
		const merged = mergeFile({ path: `courses/${courseId}.json`, base: baseFile, local, remote: JSON.stringify(otherDevice, null, "\t"), prefer: "local" });
		const out = (JSON.parse(merged.content!) as { assessments: Assessment[] }).assessments.find((a) => a.id === "as_q")!;
		assert.deepEqual(out.skillDepths, {}, "the clear survives: absence would have restored the base's recall");
	});
});

// ─── 3: a depth per tagged skill ─────────────────────────────────────────────

describe("a mixed problem records each skill at its own depth (fix 3)", () => {
	beforeEach(reset);

	it("problem → conclude → course view with unequal depths", async () => {
		const courseId = activeClass({ skillDepths: { sk_a: sd("recall", "learner"), sk_b: sd("derive", "learner") } });
		const out = courses.createCourseSession(courseId, "practice", undefined, undefined, ["sk_a", "sk_b"]);
		assert.ok(out.ok, !out.ok ? out.error : "");
		const chatId = out.value.id;
		const turn = courses.courseForTurn(chatId)!;
		assert.match(turn.section, /several skills, `depths` with each skill's id/);
		const gate = createPracticeGate({ chatId, chatStore: { getChat: () => ({ messages: [] }) } });
		const tool = problemTool(gate, undefined, turn.skills, undefined, turn.depths);
		// the names heal to ids, in `depths` too
		const prepared = tool.prepareArguments!({ statement: "State the definition, then derive the bound.", mode: "recall", modelSolution: "M", skills: ["A", "sk_b"], depths: { A: "recall", sk_b: "derive" } }) as Record<string, unknown>;
		assert.deepEqual(prepared.depths, { sk_a: "recall", sk_b: "derive" });
		const posed = await tool.execute("p1", prepared as never);
		assert.deepEqual(posed.details, { depths: { sk_a: "recall", sk_b: "derive" } });
		chatStore.saveMessages(chatId, [
			...chatStore.getChat(chatId)!.messages,
			call("p1", "problem", prepared),
			res("p1", "problem", posed.details),
			call("c1", "conclude", { outcome: "solved", verdict: "v", rung: null, missClass: null, retest: false }),
			res("c1", "conclude", { grades: [{ skill: "sk_a", grade: "good" }, { skill: "sk_b", grade: "good" }] }),
		]);
		courses.clearCourseEvidenceCache();
		const view = courses.courseView(courseId)!;
		assert.equal(view.skills.find((s) => s.id === "sk_a")!.depthShown, "recall", "the definition is shown at recall, never derive");
		assert.equal(view.skills.find((s) => s.id === "sk_b")!.depthShown, "derive");
		// a shared `depth` still applies to every tag when given alone
		const gate2 = createPracticeGate({ chatId, chatStore: { getChat: () => ({ messages: [] }) } });
		const shared = await problemTool(gate2, undefined, turn.skills, undefined, turn.depths).execute("p2", { statement: "S", mode: "recall", modelSolution: "M", skills: ["sk_a", "sk_b"], depth: "apply", depths: { sk_b: "derive" } } as never);
		assert.deepEqual(shared.details, { depths: { sk_a: "apply", sk_b: "derive" } });
	});
});

// ─── 4, 5: the lesson's final problem ────────────────────────────────────────

const finalArgs = { type: "final", nodeId: "goal", lead: "Last one.", question: "State the definition.", correctAnswer: "…", keyPoints: ["a", "b"], level: "recall", conceptIds: [] };
const answered = (id: string) => res(id, "explain", { kind: "explain", tool: "explain", dontKnow: false, text: "it is …" });
const finishMsg = (id: string) => assistant([{ type: "text", text: "Right." }, block(id, "finish_lesson", { summary: "s" })]);
const hookCall = (list: LhMessage[], details: unknown): AfterToolCallContext => {
	const message = list.at(-1) as unknown as { content: Array<{ id: string; type: string; name: string }> };
	const toolCall = message.content.find((b) => b.type === "toolCall")!;
	return { assistantMessage: message, toolCall, args: {}, result: { content: [], details }, isError: false, context: { systemPrompt: "", messages: list } } as unknown as AfterToolCallContext;
};

describe("a lesson's final problem carries the depth it was posed at (fix 4)", () => {
	afterEach(() => installPracticeGrader(null));

	it("the teacher stamps the final problem when it is posed, through its own hooks", async () => {
		let depth: "recall" | "derive" = "recall";
		const faux = createFauxCore({});
		faux.setResponses([
			fauxAssistantMessage([fauxText("Now one last problem, on your own."), fauxToolCall("explain", finalArgs, { id: "x1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Done.")]),
		]);
		const ctx = { chatId: "c", chatStore: { getChat: () => undefined }, jobStore: {}, spawn: () => {}, lesson: { skill: { id: "sk_a", name: "A" }, depth: () => depth } } as unknown as TeacherToolContext;
		const agent = createTeacherAgent(ctx, { engine: { model: faux.getModel(), streamFn: faux.streamSimple } } as never);
		await agent.prompt("Finish the lesson.");
		depth = "derive"; // the learner raises it in another tab after the question was posed
		const posed = agent.state.messages.flatMap((m) => ((m as { role?: string }).role === "assistant" ? ((m as { content: Array<{ type: string; id?: string; arguments?: Record<string, unknown> }> }).content) : [])).find((b) => b.type === "toolCall" && b.id === "x1");
		assert.equal(posed?.arguments?.depth, "recall", "the record's call holds the depth at pose time");
	});

	it("raise after pose: the finish graded against that final records the posed depth, not the raised one", async () => {
		const finalCall = assistant([block("x1", "explain", { ...finalArgs })]);
		stampFinalDepth((finalCall as unknown as { content: Array<{ name: string; arguments: unknown }> }).content[0]!, "recall");
		const list = [finalCall, answered("x1"), finishMsg("f1")];
		// the finish read the live depth after the raise: derive
		installPracticeGrader(async () => ({ grades: [{ skill: "sk_a", grade: "good" }] }));
		const out = await lessonGradeHook({ skill: { id: "sk_a", name: "A" } })(hookCall(list, { depths: { sk_a: "derive" } }));
		assert.deepEqual((out!.details as { depths: unknown }).depths, { sk_a: "recall" });
		// no grader installed: the stamp is still applied
		installPracticeGrader(null);
		const bare = await lessonGradeHook({ skill: { id: "sk_a", name: "A" } })(hookCall(list, { depths: { sk_a: "derive" } }));
		assert.deepEqual(bare, { details: { depths: { sk_a: "recall" } } });
		const events = mastery.skillEventsOf([...list, res("f1", "finish_lesson", out!.details)], { courseId: "c", mode: "learn", skillIds: ["sk_a"], depths: { sk_a: "recall" } });
		assert.equal(mastery.depthShown(events, "sk_a"), "recall", "never certifies derive");
		// stampFinalDepth leaves other calls alone
		const check = { name: "explain", arguments: { type: "check" } as Record<string, unknown> };
		stampFinalDepth(check, "derive");
		assert.equal(check.arguments.depth, undefined);
	});
});

describe("a finish with no answered final is no clean evidence (fix 5)", () => {
	afterEach(() => installPracticeGrader(null));

	it("the refusal budget ran out: the lesson still finishes, but depthShown gets nothing", async () => {
		installPracticeGrader(async () => ({ grades: [{ skill: "sk_a", grade: "good" }] }));
		const list = [finishMsg("f1")];
		const out = await lessonGradeHook({ skill: { id: "sk_a", name: "A" } })(hookCall(list, { depths: { sk_a: "apply" } }));
		assert.deepEqual(out, { details: { depths: { sk_a: "apply" }, noFinal: true } });
		const link = { courseId: "c", mode: "learn" as const, skillIds: ["sk_a"], depths: { sk_a: "apply" as const } };
		const events = mastery.skillEventsOf([...list, res("f1", "finish_lesson", out!.details)], link);
		assert.equal(events.length, 1);
		assert.equal(events[0]!.outcome, "finished");
		assert.equal(events[0]!.noFinal, true);
		assert.equal(mastery.depthShown(events, "sk_a"), undefined, "no clean evidence of any depth");
		assert.ok(mastery.foldSkills(events, () => []).get("sk_a"), "the lesson still makes the skill learned");
		// a legacy finish (no marker) is unchanged
		const legacy = mastery.skillEventsOf([...list, res("f1", "finish_lesson", null)], { courseId: "c", mode: "learn", skillIds: ["sk_a"] });
		assert.equal(mastery.depthShown(legacy, "sk_a"), "derive");
	});
});

// ─── 6: page Undo ────────────────────────────────────────────────────────────

describe("page Undo reverts what the server stored (fix 6)", () => {
	beforeEach(reset);

	it("by id only, bound to the class; a change the class could not have written is refused", () => {
		const courseId = activeClass({ skillDepths: { sk_a: sd("recall", "exams") } });
		const other = activeClass();
		const out = classDepth.setSkillDepths(courseId, { sk_a: "derive" });
		assert.ok(out.ok);
		const id = classDepth.rememberDepthChange(courseId, out.value.change);
		assert.equal(classDepth.revertPageDepthChange(other, id).ok, false, "another class cannot use the id");
		assert.equal(classDepth.revertPageDepthChange(courseId, { before: {}, after: {} }).ok, false, "never a client object");
		// mismatched key sets: the restore would write a skill the status check never looked at
		const forged = { before: { sk_a: null, sk_b: sd("derive", "learner") }, after: { sk_a: courseStore.getCourse(courseId)!.skillDepths!.sk_a! } };
		const refused = classDepth.revertDepthChange(courseId, forged);
		assert.ok(!refused.ok && refused.status === 422);
		const outsider = classDepth.revertDepthChange(courseId, { before: { sk_zz: null }, after: { sk_zz: null } });
		assert.ok(!outsider.ok && outsider.status === 422, "a skill not in the class");
		assert.equal(courseStore.getCourse(courseId)!.skillDepths!.sk_b, undefined);
		const back = classDepth.revertPageDepthChange(courseId, id);
		assert.ok(back.ok);
		assert.deepEqual(courseStore.getCourse(courseId)!.skillDepths!.sk_a, sd("recall", "exams"));
	});
});

// ─── 7: conditions per field ─────────────────────────────────────────────────

describe("conditions resolve per field with the learner's first (fix 7)", () => {
	beforeEach(reset);

	it("a class-wide learner format beats an estimated per-assessment format; the assessment's own learner minutes stay", () => {
		const quizConditions = cond("estimated", T1, { format: { open: 0.1, mc: 0.9 }, aids: ["calculator"] });
		const courseId = activeClass({
			examConditions: cond("learner", T2, { format: { open: 1, mc: 0 } }),
			assessments: [item("as_q", { date: inDays(3), skillIds: ["sk_a"], conditions: quizConditions })],
		});
		const course = courseStore.getCourse(courseId)!;
		const target = courses.sessionTargetOf(course, ["sk_a"], Date.now());
		const resolved = courses.sessionConditionsOf(course, target)!;
		assert.deepEqual(resolved.format, { open: 1, mc: 0 }, "all our exams are free response");
		assert.deepEqual(resolved.aids, ["calculator"], "an unrelated field still comes from the quiz");
		assert.deepEqual(resolved.fieldSources, { format: "learner", aids: "estimated" });
		const section = courses.courseForTurn(courses.createCourseSession(courseId, "practice", "sk_a").ok ? chatStore.listChats()[0]!.id : "")!.section;
		assert.match(section, /about 100% open response \(the learner set it\)/);
		// the order: learner (assessment) > learner (class) > exams (assessment) > exams (class) > estimated
		const r = resolveConditions(cond("learner", T1, { minutes: 90, showWork: true }), cond("learner", T2, { minutes: 30 }))!;
		assert.deepEqual([r.minutes, r.showWork], [30, true]);
		const e = resolveConditions(cond("exams", T1, { minutes: 90 }), cond("exams", T2, { minutes: 30 }))!;
		assert.equal(e.minutes, 30, "same source: the assessment's");
		const x = resolveConditions(cond("exams", T1, { minutes: 90 }), cond("estimated", T2, { minutes: 30 }))!;
		assert.equal(x.minutes, 90, "the class's exams beat the assessment's estimate");
	});
});

// ─── 8: "Let the exams decide" ───────────────────────────────────────────────

describe("\"Let the exams decide\" goes back to the exams' result (fix 8)", () => {
	beforeEach(reset);

	it("exam-derived → learner → reset, with no new run; a later run refreshes the kept result", () => {
		const exams = sd("derive", "exams", T1, "Exam 2025 task 1 asks for a proof");
		const courseId = activeClass({ skillDepths: { sk_a: exams } });
		const set = classDepth.setSkillDepths(courseId, { sk_a: "recall" }, { reason: "the prof said" });
		assert.ok(set.ok);
		assert.equal(courseStore.getCourse(courseId)!.skillDepths!.sk_a!.depth, "recall");
		const reset_ = classDepth.setSkillDepths(courseId, { sk_a: null });
		assert.ok(reset_.ok);
		assert.deepEqual(courseStore.getCourse(courseId)!.skillDepths!.sk_a, exams, "back to the exams' derive");
		assert.equal(courses.courseView(courseId)!.skills.find((s) => s.id === "sk_a")!.depth!.source, "exams");
		// a run while the learner's entry stands refreshes what is kept under it
		const again = classDepth.setSkillDepths(courseId, { sk_a: "recall" });
		assert.ok(again.ok);
		const refreshed = DD.withJobDepths(courseStore.getCourse(courseId)!.skillDepths, { sk_a: { depth: "apply", reason: "Exam 2026 task 2" } }, "exams", T2);
		courseStore.updateCourse(courseId, { skillDepths: refreshed });
		assert.equal(refreshed.sk_a!.depth, "recall", "the learner's stands");
		// Undo of the learner's set (a card) restores the newer kept result
		assert.ok(classDepth.revertDepthChange(courseId, again.value.change).ok);
		assert.deepEqual(courseStore.getCourse(courseId)!.skillDepths!.sk_a, sd("apply", "exams", T2, "Exam 2026 task 2"));
	});
});

// ─── 9: a check on a skill never learned ─────────────────────────────────────

describe("Check on a locked, never-learned skill (fix 9)", () => {
	beforeEach(reset);

	it("both Practice and Check start on the same locked skill; the check says nothing about another course; skip still holds", () => {
		const courseId = activeClass();
		assert.ok(courses.courseView(courseId)!.locked.includes("sk_b"));
		const practice = courses.createCourseSession(courseId, "practice", "sk_b");
		assert.ok(practice.ok, !practice.ok ? practice.error : "");
		const check = courses.createCourseSession(courseId, "check", "sk_b");
		assert.ok(check.ok, !check.ok ? check.error : "");
		assert.doesNotMatch(check.value.prompt, /another course/);
		const section = courses.courseForTurn(check.value.id)!.section;
		assert.match(section, /SHORT CHECK — the learner has not learned this skill/);
		assert.doesNotMatch(section, /from another course/);
		courseStore.updateCourse(courseId, { skillFocus: { sk_b: { state: "skip", updatedAt: T1 } } as never });
		const skipped = courses.createCourseSession(courseId, "check", "sk_b");
		assert.ok(!skipped.ok && skipped.status === 409, "the skip guard stays");
	});
});

// ─── 10: a depth for an assessment that lacks the skill ──────────────────────

describe("a depth for an assessment that lacks the skill adds it to the scope (fix 10)", () => {
	beforeEach(reset);

	it("partially mapped: the skill joins the listed ones, the session uses the override; Undo takes both off", () => {
		const courseId = activeClass({ assessments: [item("as_q", { date: inDays(3), skillIds: ["sk_a"] })] });
		const out = classDepth.setSkillDepths(courseId, { sk_b: "recognize" }, { assessmentId: "as_q" });
		assert.ok(out.ok);
		assert.deepEqual(out.value.change.addedToScope, ["sk_b"]);
		assert.equal(out.value.change.scopeWasUnmapped, undefined);
		assert.deepEqual(stored(courseId, "as_q").skillIds, ["sk_a", "sk_b"]);
		const course = courseStore.getCourse(courseId)!;
		assert.equal(courses.sessionDepthsOf(course, ["sk_b"], courses.sessionTargetOf(course, ["sk_b"], Date.now())).get("sk_b")!.depth, "recognize", "the session reads it now");
		assert.ok(classDepth.revertDepthChange(courseId, out.value.change).ok);
		assert.deepEqual(stored(courseId, "as_q").skillIds, ["sk_a"]);
		assert.deepEqual(stored(courseId, "as_q").skillDepths, {});
		// a skill it already covers adds nothing
		const covered = classDepth.setSkillDepths(courseId, { sk_a: "recall" }, { assessmentId: "as_q" });
		assert.ok(covered.ok);
		assert.equal(covered.value.change.addedToScope, undefined);
	});

	it("unmapped: the skill becomes its scope, said so; once the learner removed it from the scope Undo is refused", () => {
		const courseId = activeClass({ assessments: [item("as_u", { date: inDays(3) })] });
		const out = classDepth.setSkillDepths(courseId, { sk_a: "derive" }, { assessmentId: "as_u" });
		assert.ok(out.ok);
		assert.deepEqual([out.value.change.addedToScope, out.value.change.scopeWasUnmapped], [["sk_a"], true]);
		assert.deepEqual(stored(courseId, "as_u").skillIds, ["sk_a"]);
		const entries = A.readAssessmentEntries(courseStore.getCourse(courseId)!.assessments);
		courseStore.updateCourse(courseId, { assessments: A.upsertEntry(entries, { ...stored(courseId, "as_u"), skillIds: [], updatedAt: T2 }) as never });
		assert.equal(classDepth.depthChangeStatus(courseStore.getCourse(courseId)!, out.value.change), "changed");
	});
});

// ─── 11: format guidance ─────────────────────────────────────────────────────

describe("practice format guidance from all three shares (fix 11)", () => {
	it("100% other, 50/50, mostly MC, and an unknown mix", () => {
		const other = formatGuidance({ open: 0, mc: 0, other: 1, otherKinds: "labeling a diagram" });
		assert.match(other, /^Pose items in the exam's own format \(labeling a diagram\)/);
		assert.doesNotMatch(other, /open-response/);
		const otherUnknown = formatGuidance({ open: 0, mc: 0, other: 1 });
		assert.match(otherUnknown, /read the exam in the class's files to see what they are/);
		const half = formatGuidance({ open: 0.5, mc: 0.5 });
		assert.match(half, /about half open-response problems[^.]* and half multiple-choice items/);
		assert.doesNotMatch(half, /mainly/);
		assert.match(formatGuidance(undefined), /^Pose mainly open-response problems/, "unknown: the open-response default");
		const block = conditionsBlock("practice", cond("exams", T1, { format: { open: 0, mc: 0, other: 1, otherKinds: "labeling a diagram" } })).join("\n");
		assert.match(block, /about 100% other formats \(labeling a diagram\)/);
		assert.doesNotMatch(block, /Pose mainly open-response/);
		assert.deepEqual(DD.sanitizeFormatMix({ open: 0.5, mc: 0, other: 0.5, otherKinds: " fill in a table " }), { open: 0.5, mc: 0, other: 0.5, otherKinds: "fill in a table" });
	});
});

// ─── 12: the pace deadline ───────────────────────────────────────────────────

describe("the pace deadline is the session's own target (fix 12)", () => {
	beforeEach(reset);

	it("two disjoint exams: each skill's lesson reads its own; an undated target sets none", () => {
		const courseId = activeClass({
			assessments: [item("as_tomorrow", { title: "Quiz on B", date: inDays(1), skillIds: ["sk_b"] }), item("as_final", { kind: "exam", title: "Final", date: inDays(30), skillIds: ["sk_a"] })],
		});
		const learnA = courses.createCourseSession(courseId, "learn", "sk_a");
		assert.ok(learnA.ok);
		assert.match(courses.courseForTurn(learnA.value.id)!.exam!, /^Final \(exam\), .*(29|30|31) days left$/, "never tomorrow's unrelated quiz");
		const practiceB = courses.createCourseSession(courseId, "practice", "sk_b");
		assert.ok(practiceB.ok);
		assert.match(courses.courseForTurn(practiceB.value.id)!.exam!, /^Quiz on B \(quiz\), .*(today|tomorrow|2 days left)$/);
		// an undated target: its depth and conditions apply, and no deadline
		const undated = activeClass({ assessments: [item("as_tba", { kind: "exam", title: "Final (TBA)", skillIds: ["sk_a"] }), item("as_other", { title: "Quiz on B", date: inDays(1), skillIds: ["sk_b"] })] });
		const lesson = courses.createCourseSession(undated, "learn", "sk_a");
		assert.ok(lesson.ok);
		assert.equal(courses.courseForTurn(lesson.value.id)!.exam, undefined);
		// the learner's time zone decides "today"
		const course = courseStore.getCourse(courseId)!;
		assert.equal(courses.sessionExamLine(course, ["sk_a"], courses.sessionTargetOf(course, ["sk_a"], Date.now()), Date.now(), "Pacific/Kiritimati")?.startsWith("Final (exam)"), true);
	});
});

// ─── 14: the conditions form ─────────────────────────────────────────────────

describe("the conditions form sends only what changed (fix 14)", () => {
	it("a duration-only edit with every field present touches nothing else; show-work keeps three states; formulas one per line", () => {
		const held: ExamConditions = { aids: ["calculator"], givenFormulas: ["P(A,B) = P(A)P(B|A)", "E[X]"], minutes: 90, showWork: false, format: { open: 1, mc: 0 }, source: "exams", updatedAt: T1 };
		const form = condFormOf(held);
		assert.equal(form.showWork, "no", "working not required is its own state");
		assert.equal(form.givenFormulas, "P(A,B) = P(A)P(B|A)\nE[X]");
		assert.deepEqual(condBodyOf({ ...form, minutes: "60" }, form), { minutes: 60 });
		assert.deepEqual(condBodyOf({ ...form, givenFormulas: `${form.givenFormulas}\nVar(X, Y)` }, form), { givenFormulas: ["P(A,B) = P(A)P(B|A)", "E[X]", "Var(X, Y)"] }, "a comma never splits a formula");
		assert.deepEqual(condBodyOf({ ...form, showWork: "" }, form), { showWork: null });
		assert.deepEqual(condBodyOf({ ...form, showWork: "yes" }, form), { showWork: true });
		assert.deepEqual(condFormOf({ ...held, showWork: undefined }).showWork, "");
	});
});
