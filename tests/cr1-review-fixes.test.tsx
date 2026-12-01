/**
 * Class redesign phase 1, the Gemini review's fix pass (council/reviews/cr1-review-neon.md): evidence takes the depth
 * live when it is made (finding 2), an older build's stripped assessment never wipes its depths or conditions in a sync
 * (3), a failed re-draft never activates the draft it was asked to replace (4), the conclusion card reads the session
 * target's depth (5), and the session target is the learner's day, with an undated mapped assessment as the fallback (8).
 * Deterministic: no network, no real model; LH_DATA_DIR isolates.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cr1-fixes-"));
process.env.LH_DATA_DIR = TMP_DATA;

const mastery = await import("../src/core/mastery.ts");
const A = await import("../src/core/assessments.ts");
const { mergeFile } = await import("../src/core/sync-merge.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { skillStore } = await import("../src/store/skills.ts");
const { materialStore } = await import("../src/store/materials.ts");
const courses = await import("../src/server/courses.ts");
const { noteClientTimeZone } = await import("../src/server/assessments.ts");
const { finishLessonTool } = await import("../src/agent/tools/course.ts");
const { createPracticeGate, problemTool } = await import("../src/agent/tools/practice.ts");
const { LEDGER_FILES } = await import("../config.ts");
import type { CourseRecord, SkillLine } from "../src/core/contracts.ts";
import type { ExamConditions, SkillDepth } from "../src/core/depth.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

const T1 = "2026-11-30T10:00:00.000Z";
const T2 = "2026-11-30T11:00:00.000Z";
const T3 = "2026-11-30T12:00:00.000Z";
const sd = (depth: SkillDepth["depth"], source: SkillDepth["source"], updatedAt = T1): SkillDepth => ({ depth, source, updatedAt });
const cond = (source: ExamConditions["source"], updatedAt: string, extra: Partial<ExamConditions> = {}): ExamConditions => ({ ...extra, source, updatedAt });

const STAMPS = { api: "faux", provider: "test", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
let t = 1_000;
const call = (id: string, name: string, args: Record<string, unknown>): LhMessage =>
	({ id: `m${t}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], ...STAMPS, stopReason: "toolUse", timestamp: t++ }) as unknown as LhMessage;
const res = (toolCallId: string, toolName: string, details?: unknown): LhMessage =>
	({ id: `m${t}`, role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "ok" }], details, isError: false, timestamp: t++ }) as unknown as LhMessage;

const skillLine = (id: string, name: string): SkillLine => ({ id, name, statement: `Do ${name}`, requires: [], restsOn: [], createdAt: "2026-11-01T00:00:00Z" });
function reset(): void {
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	fs.rmSync(LEDGER_FILES.skills, { force: true });
	courses.clearCourseEvidenceCache();
}
function activeClass(patch: Partial<CourseRecord> = {}): string {
	const c = courses.createCourse("Calc");
	skillStore.appendSkillLines([skillLine("sk_a", "A"), skillLine("sk_b", "B")]);
	courseStore.updateCourse(c.id, { status: "active", skills: ["sk_a", "sk_b"], language: "en", ...patch });
	return c.id;
}
const setClassDepth = (courseId: string, depth: SkillDepth["depth"]) => courseStore.updateCourse(courseId, { skillDepths: { sk_a: sd(depth, "learner", new Date().toISOString()) } });
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

// ─── finding 2 ───────────────────────────────────────────────────────────────

describe("evidence takes the depth live when it is made (finding 2)", () => {
	beforeEach(reset);

	it("skillEventsOf prefers the stamp, then the problem's own depth, then the link's, then legacy", () => {
		const link = { courseId: "c", mode: "practice" as const, skillIds: ["sk_a"], depths: { sk_a: "apply" as const } };
		const posed = (details: unknown, args: Record<string, unknown> = {}) => [
			call("p1", "problem", { statement: "S", mode: "recall", modelSolution: "M", skills: ["sk_a"], ...args }),
			res("p1", "problem", details),
			call("c1", "conclude", { outcome: "solved", verdict: "v", rung: null, missClass: null, retest: false }),
			res("c1", "conclude"),
		];
		const depthOf = (m: LhMessage[]) => mastery.skillEventsOf(m, link)[0]!.depth;
		assert.equal(depthOf(posed({ depths: { sk_a: "recognize" } }, { depth: "derive" })), "recognize");
		assert.equal(depthOf(posed(null, { depth: "derive" })), "derive");
		assert.equal(depthOf(posed(null)), "apply");
		assert.equal(depthOf(posed({ depths: { sk_a: "bogus" } })), "apply", "an unreadable stamp is ignored");
		assert.equal(mastery.skillEventsOf(posed(null), { ...link, depths: undefined })[0]!.depth, undefined, "legacy");
	});

	it("LOWERED mid-lesson: the finish is stamped at the new depth and certifies no deeper than it", async () => {
		const courseId = activeClass({ skillDepths: { sk_a: sd("derive", "learner") } });
		const out = courses.createCourseSession(courseId, "learn", "sk_a");
		assert.ok(out.ok);
		const chatId = out.value.id;
		assert.deepEqual(chatStore.getChat(chatId)!.course!.depths, { sk_a: "derive" }, "frozen at birth");
		setClassDepth(courseId, "recognize");
		const turn = courses.courseForTurn(chatId)!;
		assert.deepEqual(turn.depths!(), { sk_a: "recognize" }, "read live");
		const tool = finishLessonTool({ chatId, chatStore, depths: turn.depths });
		const result = await tool.execute("f1", { summary: "Told them apart." });
		assert.deepEqual(result.details, { depths: { sk_a: "recognize" } });
		assert.match((result.content[0] as { text: string }).text, /^Logged: the lesson is finished/);
		const messages = [call("f1", "finish_lesson", { summary: "s" }), res("f1", "finish_lesson", { ...(result.details as object), grades: [{ skill: "sk_a", grade: "good" }] })];
		const events = mastery.skillEventsOf(messages, chatStore.getChat(chatId)!.course!);
		assert.equal(events[0]!.depth, "recognize");
		assert.equal(mastery.depthShown(events, "sk_a"), "recognize", "never derive from a recognize lesson");
	});

	it("RAISED mid-practice: a problem posed without `depth` is stamped at the new depth", async () => {
		const courseId = activeClass({ skillDepths: { sk_a: sd("recall", "learner") } });
		const out = courses.createCourseSession(courseId, "practice", "sk_a");
		assert.ok(out.ok);
		const chatId = out.value.id;
		setClassDepth(courseId, "derive");
		const turn = courses.courseForTurn(chatId)!;
		const gate = createPracticeGate({ chatId, chatStore: { getChat: () => ({ messages: [] }) } });
		const tool = problemTool(gate, undefined, turn.skills, undefined, turn.depths);
		const posed = await tool.execute("p1", { statement: "Prove it.", mode: "recall", modelSolution: "M", skills: ["sk_a"] } as never);
		assert.equal(posed.isError, undefined);
		assert.equal(posed.terminate, true);
		assert.deepEqual(posed.details, { depths: { sk_a: "derive" } });
		// the problem's own depth is stamped as given
		const gate2 = createPracticeGate({ chatId, chatStore: { getChat: () => ({ messages: [] }) } });
		const own = await problemTool(gate2, undefined, turn.skills, undefined, turn.depths).execute("p2", { statement: "S", mode: "recall", modelSolution: "M", skills: ["sk_a"], depth: "recall" } as never);
		assert.deepEqual(own.details, { depths: { sk_a: "recall" } });
		const messages = [
			call("p1", "problem", { statement: "Prove it.", mode: "recall", modelSolution: "M", skills: ["sk_a"] }),
			res("p1", "problem", posed.details),
			call("c1", "conclude", { outcome: "solved", verdict: "v", rung: null, missClass: null, retest: false }),
			res("c1", "conclude", { grades: [{ skill: "sk_a", grade: "good" }] }),
		];
		const events = mastery.skillEventsOf(messages, chatStore.getChat(chatId)!.course!);
		assert.equal(events[0]!.depth, "derive", "not the recall frozen at birth");
		assert.equal(mastery.depthShown(events, "sk_a"), "derive");
	});

	it("a session outside a class stamps nothing (no courseSkills, no depths)", async () => {
		const gate = createPracticeGate({ chatId: "x", chatStore: { getChat: () => ({ messages: [] }) } });
		const posed = await problemTool(gate).execute("p1", { statement: "S", mode: "recall", modelSolution: "M" } as never);
		assert.equal(posed.details, null);
		assert.equal(courses.liveSessionDepths("chat_nope").sk_a, undefined);
	});
});

// ─── finding 3 ───────────────────────────────────────────────────────────────

describe("an older build's stripped assessment never wipes its depths or conditions (finding 3)", () => {
	const j = (v: unknown) => JSON.stringify(v, null, "\t");
	const base = { id: "course_1", title: "Calc", createdAt: T1, updatedAt: T1, status: "active", skills: ["sk_a", "sk_b"], version: 1 };
	const merge = (b: object | null, l: object, r: object) => JSON.parse(mergeFile({ path: "courses/course_1.json", base: b ? j(b) : null, local: j(l), remote: j(r), prefer: "local" }).content!) as CourseRecord;
	const item = { id: "as_q", kind: "quiz", title: "Quiz 3", topics: "", skillIds: ["sk_a"], source: "manual", updatedAt: T1 };
	const full = { ...item, skillDepths: { sk_a: sd("recognize", "learner") }, conditions: cond("exams", T1, { minutes: 20 }) };
	const items = (rec: CourseRecord) => rec.assessments as unknown as Array<Record<string, unknown>>;

	it("a side that lacks the fields (rebuilt from an allowlist) left them unchanged", () => {
		const b = { ...base, assessments: [full] };
		// the older device wrote ANOTHER assessment: its sanitizer rebuilt this one without the phase-1 fields
		const stripped = { ...base, updatedAt: T3, assessments: [{ ...item, updatedAt: T2 }] };
		for (const [l, r] of [[b, stripped], [stripped, b]] as const) {
			const out = items(merge(b, l, r))[0]!;
			assert.deepEqual(out.skillDepths, full.skillDepths);
			assert.deepEqual(out.conditions, full.conditions);
		}
		// no base: the side that has them keeps them
		const noBase = items(merge(null, b, stripped))[0]!;
		assert.deepEqual(noBase.skillDepths, full.skillDepths);
		assert.deepEqual(noBase.conditions, full.conditions);
		// and a newer change on the full side still lands
		const changed = { ...b, updatedAt: T3, assessments: [{ ...full, updatedAt: T3, skillDepths: { sk_a: sd("derive", "learner", T3) } }] };
		assert.deepEqual(items(merge(b, changed, stripped))[0]!.skillDepths, { sk_a: sd("derive", "learner", T3) });
	});

	it("only an explicit clear deletes ({} and null), and the clear stays explicit past the next older copy", () => {
		const b = { ...base, assessments: [full] };
		const cleared = { ...base, updatedAt: T3, assessments: [{ ...item, updatedAt: T3, skillDepths: {}, conditions: null }] };
		const out = items(merge(b, b, cleared))[0]!;
		assert.deepEqual(out.skillDepths, {});
		assert.equal(out.conditions, null);
		// the sanitizer keeps the clear sentinels, and a session reads them as "none of its own"
		const read = A.sanitizeAssessment(out)!;
		assert.deepEqual(read.skillDepths, {});
		assert.equal(read.conditions, null);
		const course = { ...base, skills: ["sk_a"], examConditions: cond("estimated", T1, { minutes: 60 }) } as unknown as CourseRecord;
		assert.deepEqual(courses.sessionConditionsOf(course, read), { ...cond("estimated", T1, { minutes: 60 }), fieldSources: { minutes: "estimated" } });
		// next: an older device (stripped) against the cleared copy as the new base
		const nextBase = { ...base, assessments: [out] };
		const older = { ...base, updatedAt: T3, assessments: [{ ...item, updatedAt: T3 }] };
		const again = items(merge(nextBase, nextBase, older))[0]!;
		assert.deepEqual(again.skillDepths, {});
		assert.equal(again.conditions, null);
	});

	it("a tombstone competes with a depth edit by stamp, like any item edit", () => {
		const b = { ...base, assessments: [full] };
		const edited = { ...b, updatedAt: T2, assessments: [{ ...full, updatedAt: T2, skillDepths: { sk_a: sd("derive", "learner", T2) } }] };
		const deleted = { ...b, updatedAt: T3, assessments: [{ id: "as_q", deleted: true, updatedAt: T3 }] };
		assert.deepEqual(items(merge(b, edited, deleted))[0], { id: "as_q", deleted: true, updatedAt: T3 }, "the later deletion holds");
		const later = { ...b, updatedAt: T3, assessments: [{ ...full, updatedAt: T3, skillDepths: { sk_a: sd("derive", "learner", T3) } }] };
		const earlierDelete = { ...b, updatedAt: T2, assessments: [{ id: "as_q", deleted: true, updatedAt: T2 }] };
		assert.deepEqual(items(merge(b, later, earlierDelete))[0]!.skillDepths, { sk_a: sd("derive", "learner", T3) }, "the later edit holds");
	});
});

describe("an allSkills assessment's overrides apply to every skill it covers", () => {
	beforeEach(reset);
	it("a cumulative final's depth overrides and conditions reach a session", () => {
		const final = { id: "as_f", kind: "exam" as const, title: "Final", date: inDays(10), topics: "", skillIds: [], allSkills: true as const, source: "manual" as const, updatedAt: T1, skillDepths: { sk_b: sd("derive", "learner") }, conditions: cond("learner", T1, { minutes: 180 }) };
		const courseId = activeClass({ assessments: [final] });
		const out = courses.createCourseSession(courseId, "practice", undefined, undefined, ["sk_a", "sk_b"]);
		assert.ok(out.ok);
		assert.deepEqual(chatStore.getChat(out.value.id)!.course!.depths, { sk_a: "apply", sk_b: "derive" });
		assert.match(courses.courseForTurn(out.value.id)!.section, /EXAM CONDITIONS for "Final" \(the learner set it\): 180 minutes/);
	});
});

// ─── finding 4 ───────────────────────────────────────────────────────────────

describe("a failed re-draft never activates the draft it was asked to replace (finding 4)", () => {
	beforeEach(reset);
	it("the old draft stays pending with the error showing, on the run and on the next open", async () => {
		const c = courses.createCourse("Algebra");
		const d1 = { createdAt: "2026-11-29T00:00:00.000Z", summary: "first", skills: [{ key: "s1", name: "Rings", statement: "Work with rings", requires: [], restsOn: [] }] };
		courseStore.updateCourse(c.id, { status: "draft", language: "en", draft: d1 });
		materialStore.add(c.id, { kind: "text", name: "c.md", ext: ".md", bytes: new TextEncoder().encode("# C") });
		materialStore.update(c.id, materialStore.list(c.id)[0]!.id, { status: "ready", profile: "P" });
		const started = courses.startCourseDraft(c.id, "split topic X");
		assert.ok(started.ok);
		for (let i = 0; i < 200 && courses.courseDrafting(c.id); i++) await new Promise((r) => setTimeout(r, 5));
		assert.equal(courses.courseDrafting(c.id), false);
		await new Promise((r) => setTimeout(r, 10));
		const after = courseStore.getCourse(c.id)!;
		assert.equal(after.status, "draft", "not activated");
		assert.equal(after.draft?.createdAt, d1.createdAt, "the old draft is kept");
		assert.match(after.error ?? "", /No model is configured for the class planner/, "the failure shows");
		assert.deepEqual(after.skills, []);
		// the next open does not activate it behind the error either
		const view = courses.courseView(c.id)!;
		assert.equal(view.course.status, "draft");
		assert.ok(view.course.draft);
		assert.ok(view.course.error);
	});
});

// ─── findings 5 and 8 ────────────────────────────────────────────────────────

describe("the session target: the learner's day, the undated fallback, and the conclusion card's depth (findings 5, 8)", () => {
	beforeEach(reset);

	it("courseSessionSkillNames reads the session target's override, as the course section does", () => {
		const quiz = { id: "as_q", kind: "quiz" as const, title: "Quiz", date: inDays(3), topics: "", skillIds: ["sk_a"], source: "manual" as const, updatedAt: T1, skillDepths: { sk_a: sd("recall", "learner") } };
		const courseId = activeClass({ skillDepths: { sk_a: sd("apply", "exams"), sk_b: sd("recall", "exams") }, assessments: [quiz] });
		const out = courses.createCourseSession(courseId, "practice", undefined, undefined, ["sk_a", "sk_b"]);
		assert.ok(out.ok);
		const names = courses.courseSessionSkillNames(out.value.id)!;
		const depths = (n: typeof names) => Object.fromEntries(n.skills.map((s) => [s.id, s.depth]));
		assert.deepEqual(depths(names), { sk_a: "recall", sk_b: "recall" }, "the quiz's recall for a (the class says apply), the class's recall for b");
		// the exam overrides a recall skill up: the card offers Learn again
		courseStore.updateCourse(courseId, { assessments: [{ ...quiz, updatedAt: T2, skillIds: ["sk_b"], skillDepths: { sk_b: sd("derive", "learner") } }] });
		assert.deepEqual(depths(courses.courseSessionSkillNames(out.value.id)!), { sk_a: "apply", sk_b: "derive" });
	});

	it("an undated assessment whose mapped scope covers the session is the fallback target; a dated one wins", () => {
		const tba = { id: "as_tba", kind: "exam" as const, title: "Final (date TBA)", topics: "", skillIds: ["sk_a"], source: "manual" as const, updatedAt: T1, skillDepths: { sk_a: sd("derive", "learner") }, conditions: cond("learner", T1, { minutes: 120 }) };
		const unmapped = { id: "as_u", kind: "quiz" as const, title: "Pop quiz", topics: "", skillIds: [], source: "manual" as const, updatedAt: T1 };
		const courseId = activeClass({ assessments: [unmapped, tba] });
		const course = courseStore.getCourse(courseId)!;
		assert.equal(courses.sessionTargetOf(course, ["sk_a"], Date.now())?.id, "as_tba");
		assert.equal(courses.sessionTargetOf(course, ["sk_b"], Date.now()), undefined, "it does not cover b; the unmapped one is nobody's");
		const out = courses.createCourseSession(courseId, "learn", "sk_a");
		assert.ok(out.ok);
		assert.deepEqual(chatStore.getChat(out.value.id)!.course!.depths, { sk_a: "derive" }, "its overrides apply");
		assert.match(courses.courseForTurn(out.value.id)!.section, /EXAM CONDITIONS for "Final \(date TBA\)" \(the learner set it\): 120 minutes/);
		const dated = { id: "as_d", kind: "quiz" as const, title: "Quiz 1", date: inDays(4), topics: "", skillIds: ["sk_a"], source: "manual" as const, updatedAt: T1 };
		courseStore.updateCourse(courseId, { assessments: [unmapped, tba, dated] });
		assert.equal(courses.sessionTargetOf(courseStore.getCourse(courseId)!, ["sk_a"], Date.now())?.id, "as_d");
	});

	it("exam day is the learner's day: an exam dated today in their zone is still the target, past the server's midnight", () => {
		// 2026-12-04 05:00 UTC is still 2026-12-03 in Los Angeles: an exam on the 3rd is today there, yesterday in UTC
		const now = Date.parse("2026-12-04T05:00:00.000Z");
		const exam = { id: "as_e", kind: "exam" as const, title: "Midterm", date: "2026-12-03", topics: "", skillIds: ["sk_a"], source: "manual" as const, updatedAt: T1 };
		const courseId = activeClass({ assessments: [exam] });
		const course = courseStore.getCourse(courseId)!;
		assert.equal(courses.sessionTargetOf(course, ["sk_a"], now, "America/Los_Angeles")?.id, "as_e");
		assert.equal(courses.sessionTargetOf(course, ["sk_a"], now, "UTC"), undefined);
		// a running session reads the chat's zone (the one its requests carry)
		const out = courses.createCourseSession(courseId, "practice", "sk_a", undefined, undefined, false, "America/Los_Angeles");
		assert.ok(out.ok);
		noteClientTimeZone(out.value.id, "America/Los_Angeles");
		assert.ok(courses.courseForTurn(out.value.id));
	});
});
