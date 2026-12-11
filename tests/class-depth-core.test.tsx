/**
 * Class redesign phase 1, stream S1 (core + server): the depth overlay and exam conditions read, bounded and synced
 * (core/depth-data.ts, core/sync-merge.ts), evidence that carries its depth and `depthShown` (core/mastery.ts), what a
 * session is stamped with and the course view shows (server/courses.ts), "scope not mapped", the practice unlock, the
 * skill map that activates on its own with unresolved terms, and the vocabulary a lesson is told (scoped to its skill).
 * Deterministic: no network, no real model; LH_DATA_DIR isolates.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-class-depth-"));
process.env.LH_DATA_DIR = TMP_DATA;

const D = await import("../src/core/depth-data.ts");
const { resolveDepth } = await import("../src/core/depth.ts");
const mastery = await import("../src/core/mastery.ts");
const A = await import("../src/core/assessments.ts");
const { mergeFile } = await import("../src/core/sync-merge.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { skillStore } = await import("../src/store/skills.ts");
const courses = await import("../src/server/courses.ts");
const cov = await import("../src/server/course-coverage.ts");
const { LEDGER_FILES } = await import("../config.ts");
import type { ChatCourseLink, CourseRecord, SkillLine } from "../src/core/contracts.ts";
import type { CoverageGlossary } from "../src/core/coverage-items.ts";
import type { SkillDepth, ExamConditions } from "../src/core/depth.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { glossaryOf, term } from "./coverage-fixtures.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

const T1 = "2026-11-30T10:00:00.000Z";
const T2 = "2026-11-30T11:00:00.000Z";
const T3 = "2026-11-30T12:00:00.000Z";
const sd = (depth: SkillDepth["depth"], source: SkillDepth["source"], updatedAt = T1, reason?: string): SkillDepth => ({ depth, source, updatedAt, ...(reason ? { reason } : {}) });
const cond = (source: ExamConditions["source"], updatedAt: string, extra: Partial<ExamConditions> = {}): ExamConditions => ({ ...extra, source, updatedAt });

// ─── the data ────────────────────────────────────────────────────────────────

describe("the depth overlay read and written (core/depth-data.ts)", () => {
	it("a stored map is read defensively: malformed entries dropped, reasons cut, bounded with learner entries kept first", () => {
		const read = D.sanitizeSkillDepths({
			sk_a: sd("apply", "exams", T1, "x".repeat(500)),
			sk_b: { depth: "deeply", source: "exams", updatedAt: T1 },
			sk_c: { depth: "recall", source: "teacher", updatedAt: T1 },
			sk_d: { depth: "recall", source: "learner", updatedAt: "yesterday" },
			"": sd("apply", "exams"),
			sk_e: null,
		});
		assert.deepEqual(Object.keys(read), ["sk_a"]);
		assert.equal(read.sk_a!.reason!.length, D.DEPTH_REASON_MAX);
		assert.deepEqual(D.sanitizeSkillDepths("junk"), {});
		const many: Record<string, SkillDepth> = {};
		for (let i = 0; i < D.SKILL_DEPTHS_MAX + 5; i++) many[`sk_${i}`] = sd("apply", "exams", `2026-11-${String(10 + (i % 15)).padStart(2, "0")}T00:00:00.000Z`);
		many.sk_old_learner = sd("derive", "learner", "2020-01-01T00:00:00.000Z");
		const bounded = D.sanitizeSkillDepths(many);
		assert.equal(Object.keys(bounded).length, D.SKILL_DEPTHS_MAX);
		assert.ok(bounded.sk_old_learner, "a learner entry is never the one dropped");
	});

	it("conditions: shares normalized to sum 1, minutes bounded, lists cleaned; no source or stamp is unreadable", () => {
		const c = D.sanitizeExamConditions({ aids: ["formula sheet", " formula  sheet ", "", 5, "calculator"], givenFormulas: [], minutes: 90.4, showWork: true, format: { open: 3, mc: 1, other: -2 }, source: "exams", updatedAt: T1 });
		assert.deepEqual(c, { aids: ["formula sheet", "calculator"], minutes: 90, showWork: true, format: { open: 0.75, mc: 0.25 }, source: "exams", updatedAt: T1 });
		assert.equal(D.sanitizeExamConditions({ minutes: 60, source: "teacher", updatedAt: T1 }), null);
		assert.equal(D.sanitizeExamConditions({ minutes: 60, source: "exams" }), null);
		assert.equal(D.sanitizeExamConditions({ minutes: 1e9, source: "learner", updatedAt: T1 })!.minutes, D.MINUTES_MAX);
		assert.equal(D.sanitizeExamConditions({ format: { open: 0, mc: 0 }, source: "learner", updatedAt: T1 })!.format, undefined, "a mix with no share is no mix");
	});

	it("a job never overwrites a learner entry; the learner's edit and its removal", () => {
		const held = { sk_a: sd("derive", "learner"), sk_b: sd("recall", "estimated") };
		const job = D.withJobDepths(held, { sk_a: { depth: "recognize" }, sk_b: { depth: "apply", reason: "Exam 2024 task 3" }, sk_c: { depth: "recall" } }, "exams", T2);
		assert.deepEqual(job.sk_a, { ...held.sk_a, exams: sd("recognize", "exams", T2) }, "the learner's derive stands; the exams' result is kept under it (CR1 review fix 8)");
		assert.deepEqual(job.sk_b, sd("apply", "exams", T2, "Exam 2024 task 3"));
		assert.equal(job.sk_c!.source, "exams");
		const edited = D.editSkillDepths(job, { sk_b: "recognize", sk_a: null, sk_c: null }, T3, "only for the quiz");
		assert.deepEqual(edited.sk_b, { ...sd("recognize", "learner", T3, "only for the quiz"), exams: sd("apply", "exams", T2, "Exam 2024 task 3") });
		assert.deepEqual(edited.sk_a, sd("recognize", "exams", T2), "taken off: back to the exams' kept result, no new run");
		assert.deepEqual(edited.sk_c, job.sk_c, "null on a job's entry: nothing of the learner's to take off");
		const back = D.editSkillDepths(edited, { sk_b: null }, T3);
		assert.deepEqual(back.sk_b, sd("apply", "exams", T2, "Exam 2024 task 3"));
		const bare = D.editSkillDepths({ sk_x: sd("derive", "learner") }, { sk_x: null }, T3);
		assert.equal(bare.sk_x, undefined, "no kept result: back to the class or the default");
		assert.deepEqual(D.withJobConditions(cond("learner", T1, { minutes: 45 }), { minutes: 90 }, "exams", T2), cond("learner", T1, { minutes: 45 }));
		assert.deepEqual(D.withJobConditions(cond("estimated", T1), { minutes: 90 }, "exams", T2), cond("exams", T2, { minutes: 90 }));
	});

	it("resolve order: the assessment override, then the class, then the default (memorization: recall; otherwise apply)", () => {
		const course = { skillDepths: { sk_a: sd("derive", "learner") }, material: "reasoning" as const };
		// depth ruling (lectures first, 2026-12-11): an exams/estimated override never lowers the class depth (over-teach);
		// the learner's own override on the test wins even when shallower
		assert.equal(resolveDepth(course, "sk_a", { skillDepths: { sk_a: sd("recall", "exams") } }).from, "class");
		assert.equal(resolveDepth(course, "sk_a", { skillDepths: { sk_a: sd("recall", "learner") } }).from, "assessment");
		assert.equal(resolveDepth({ material: "reasoning" as const }, "sk_b", { skillDepths: { sk_b: sd("derive", "exams") } }).from, "assessment");
		assert.deepEqual(resolveDepth(course, "sk_a"), { depth: "derive", source: "learner", from: "class" });
		assert.deepEqual(resolveDepth(course, "sk_b"), { depth: "apply", source: "estimated", from: "default" });
		assert.equal(resolveDepth({ material: "memorization" }, "sk_b").depth, "recall");
	});

	it("an assessment keeps its depth overrides and conditions through the reader, malformed ones dropped", () => {
		const a = A.sanitizeAssessment({ id: "as_q", kind: "quiz", title: "Quiz 3", topics: "", skillIds: ["sk_a"], source: "manual", updatedAt: T1, skillDepths: { sk_a: sd("recall", "learner"), sk_b: { depth: "x" } }, conditions: cond("exams", T1, { minutes: 20 }) })!;
		assert.deepEqual(a.skillDepths, { sk_a: sd("recall", "learner") });
		assert.deepEqual(a.conditions, cond("exams", T1, { minutes: 20 }));
		const plain = A.sanitizeAssessment({ id: "as_p", kind: "quiz", title: "P", topics: "", skillIds: [], source: "manual", updatedAt: T1, skillDepths: "junk", conditions: { minutes: 3 } })!;
		assert.equal("skillDepths" in plain || "conditions" in plain, false);
	});
});

// ─── sync ────────────────────────────────────────────────────────────────────

describe("sync of the depth overlay (core/sync-merge.ts)", () => {
	const j = (v: unknown) => JSON.stringify(v, null, "\t");
	const base = { id: "course_1", title: "Calc", createdAt: T1, updatedAt: T1, status: "active", skills: ["sk_a", "sk_b", "sk_c"], version: 1 };
	const merge = (b: object | null, l: object, r: object) => JSON.parse(mergeFile({ path: "courses/course_1.json", base: b ? j(b) : null, local: j(l), remote: j(r), prefer: "local" }).content!) as CourseRecord;

	it("per skill id, three-way: each device's own change is kept; a removal on one side holds", () => {
		const b = { ...base, skillDepths: { sk_a: sd("apply", "exams"), sk_b: sd("apply", "exams"), sk_c: sd("recall", "exams") } };
		const l = { ...b, updatedAt: T2, skillDepths: { ...b.skillDepths, sk_a: sd("derive", "learner", T2) } };
		const r = { ...b, updatedAt: T3, skillDepths: { sk_a: b.skillDepths.sk_a, sk_b: sd("recall", "exams", T3) } };
		const out = merge(b, l, r);
		assert.deepEqual(out.skillDepths, { sk_a: sd("derive", "learner", T2), sk_b: sd("recall", "exams", T3) }, "sk_c removed on the remote stays removed");
	});

	it("both devices changed one skill: the learner's entry beats a job's, even an older one; two jobs: the later", () => {
		const b = { ...base, skillDepths: { sk_a: sd("apply", "estimated") } };
		const learner = { ...b, updatedAt: T2, skillDepths: { sk_a: sd("recall", "learner", T2) } };
		const job = { ...b, updatedAt: T3, skillDepths: { sk_a: sd("derive", "exams", T3) } };
		assert.deepEqual(merge(b, learner, job).skillDepths, { sk_a: sd("recall", "learner", T2) });
		assert.deepEqual(merge(b, job, learner).skillDepths, { sk_a: sd("recall", "learner", T2) });
		const job2 = { ...b, updatedAt: T2, skillDepths: { sk_a: sd("recognize", "exams", T2) } };
		assert.deepEqual(merge(b, job2, job).skillDepths, { sk_a: sd("derive", "exams", T3) });
		// a change beats a removal made on the other device
		const removed = { ...b, updatedAt: T3, skillDepths: {} };
		assert.deepEqual(merge(b, learner, removed).skillDepths, { sk_a: sd("recall", "learner", T2) });
		// no base: what only one side has is kept
		assert.deepEqual(merge(null, { ...base, skillDepths: { sk_a: sd("apply", "exams") } }, { ...base, skillDepths: { sk_b: sd("recall", "learner") } }).skillDepths, { sk_a: sd("apply", "exams"), sk_b: sd("recall", "learner") });
	});

	it("the class-wide conditions are one value: the changed side's; both changed: the learner's", () => {
		const b = { ...base, examConditions: cond("estimated", T1, { minutes: 60 }) };
		const job = { ...b, updatedAt: T3, examConditions: cond("exams", T3, { minutes: 90, format: { open: 1, mc: 0 } }) };
		assert.deepEqual(merge(b, b, job).examConditions, job.examConditions);
		const learner = { ...b, updatedAt: T2, examConditions: cond("learner", T2, { minutes: 120, aids: ["formula sheet"] }) };
		assert.deepEqual(merge(b, job, learner).examConditions, learner.examConditions);
	});

	it("inside one assessment both devices hold, the learner's depth and the job's conditions both survive", () => {
		const item = { id: "as_q", kind: "quiz", title: "Quiz 3", topics: "", skillIds: ["sk_a"], source: "manual", updatedAt: T1 };
		const b = { ...base, assessments: [item] };
		const l = { ...b, updatedAt: T3, assessments: [{ ...item, updatedAt: T3, skillDepths: { sk_a: sd("recognize", "learner", T3) } }] };
		const r = { ...b, updatedAt: T2, assessments: [{ ...item, updatedAt: T2, conditions: cond("exams", T2, { minutes: 20 }) }] };
		const out = merge(b, l, r).assessments as unknown as Array<Record<string, unknown>>;
		assert.deepEqual(out[0]!.skillDepths, { sk_a: sd("recognize", "learner", T3) });
		assert.deepEqual(out[0]!.conditions, cond("exams", T2, { minutes: 20 }));
	});
});

// ─── evidence ────────────────────────────────────────────────────────────────

const STAMPS = { api: "faux", provider: "test", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
let t = 1_000;
const call = (id: string, name: string, args: Record<string, unknown>): LhMessage =>
	({ id: `m${t}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], ...STAMPS, stopReason: "toolUse", timestamp: t++ }) as unknown as LhMessage;
const res = (toolCallId: string, toolName: string, details?: unknown): LhMessage =>
	({ id: `m${t}`, role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "ok" }], details, isError: false, timestamp: t++ }) as unknown as LhMessage;
let seq = 0;
function solved(skills: string[], outcome = "solved", depth?: string, grade?: string): LhMessage[] {
	const p = `p${++seq}`;
	const c = `c${++seq}`;
	return [
		call(p, "problem", { statement: "S", mode: "recall", modelSolution: "M", skills, ...(depth ? { depth } : {}) }),
		res(p, "problem"),
		call(c, "conclude", { outcome, verdict: "v", rung: null, missClass: null, retest: false }),
		res(c, "conclude", grade ? { grades: skills.map((skill) => ({ skill, grade })) } : undefined),
	];
}
const link = (mode: ChatCourseLink["mode"], skillIds: string[], extra: Partial<ChatCourseLink> = {}): ChatCourseLink => ({ courseId: "course_x", mode, skillIds, ...extra });

describe("evidence carries its depth (core/mastery.ts)", () => {
	it("a lesson's finish takes its frozen depth; an older lesson reads as derive", () => {
		const finish = [call("f1", "finish_lesson", { summary: "s" }), res("f1", "finish_lesson", { grades: [{ skill: "sk_a", grade: "good" }], openers: [{ skill: "sk_p", grade: "good" }] })];
		const events = mastery.skillEventsOf(finish, link("learn", ["sk_a"], { depths: { sk_a: "apply" } }));
		assert.deepEqual(events.map((e) => [e.skillId, e.depth]), [["sk_a", "apply"], ["sk_p", "recall"]], "a recall opener is recall");
		const old = mastery.skillEventsOf(finish, link("learn", ["sk_a"]));
		assert.equal(old[0]!.depth, undefined);
		assert.equal(mastery.eventDepth(old[0]!), "derive");
	});

	it("placement: a multiple-choice probe is recognize, an open recall answer is recall", () => {
		const messages = [
			call("q1", "probe", { skill: "sk_a", question: "Q" }),
			res("q1", "probe", { kind: "quiz", dontKnow: false, answers: [], answeredAt: "t", correct: true, confidence: 90 }),
			call("q2", "recall", { skill: "sk_b", question: "Q" }),
			res("q2", "recall", { kind: "quiz", dontKnow: false, answers: [], answeredAt: "t", placementGrade: { grade: "easy" } }),
		];
		assert.deepEqual(mastery.skillEventsOf(messages, link("placement", ["sk_a", "sk_b"])).map((e) => [e.skillId, e.outcome, e.depth]), [
			["sk_a", "placementKnown", "recognize"],
			["sk_b", "placementKnown", "recall"],
		]);
		assert.equal(mastery.eventDepth({ outcome: "placementKnown" }), "recognize", "an older placement answer");
	});

	it("practice: the problem's own depth, else the session's per skill, else the legacy apply", () => {
		const messages = [...solved(["sk_a"], "solved", "recall"), ...solved(["sk_a", "sk_b"]), ...solved(["sk_a"], "solved", "bogus")];
		const events = mastery.skillEventsOf(messages, link("practice", ["sk_a", "sk_b"], { depths: { sk_a: "derive" } }));
		assert.deepEqual(events.map((e) => [e.skillId, e.depth]), [["sk_a", "recall"], ["sk_a", "derive"], ["sk_b", undefined], ["sk_a", "derive"]]);
		assert.equal(mastery.eventDepth(events[2]!), "apply");
	});

	it("depthShown: the deepest clean unaided depth, never above one event's own; hinted, taught and unsure never count", () => {
		const ev = (outcome: string, depth?: string, grade?: string) => ({ skillId: "sk_a", at: t++, outcome: outcome as never, placement: false, ...(depth ? { depth: depth as never } : {}), ...(grade ? { grade: grade as never } : {}) });
		assert.equal(mastery.depthShown([ev("placementKnown", "recognize")], "sk_a"), "recognize", "an MC answer certifies recognize only");
		assert.equal(mastery.depthShown([ev("placementKnown", "recognize"), ev("solvedWithHints", "derive", "good"), ev("taught", "derive"), ev("placementGood", "recall")], "sk_a"), "recognize");
		assert.equal(mastery.depthShown([ev("solved", "apply"), ev("solved", "recall")], "sk_a"), "apply");
		assert.equal(mastery.depthShown([ev("solved", "derive", "hard")], "sk_a"), undefined, "a hard rating is not clean");
		assert.equal(mastery.depthShown([ev("finished")], "sk_a"), "derive", "an older finished lesson");
		assert.equal(mastery.depthShown([ev("solved", "derive")], "sk_b"), undefined, "per skill");
	});
});

// ─── the server ──────────────────────────────────────────────────────────────

const skillLine = (id: string, name: string, requires: string[] = []): SkillLine => ({ id, name, statement: `Do ${name}`, requires, restsOn: [], createdAt: "2026-11-01T00:00:00Z" });
let glossaries = new Map<string, CoverageGlossary | null>();

function reset(): void {
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	fs.rmSync(LEDGER_FILES.skills, { force: true });
	glossaries = new Map();
	cov.setCoverageGlossarySource((id) => glossaries.get(id) ?? null);
	cov.clearCourseVocabularyCache();
	courses.clearCourseEvidenceCache();
}

/** An active class a → b (b builds on a). */
function activeClass(patch: Partial<CourseRecord> = {}): { courseId: string; a: string; b: string } {
	const c = courses.createCourse("Calc");
	skillStore.appendSkillLines([skillLine("sk_a", "A"), skillLine("sk_b", "B", ["sk_a"])]);
	courseStore.updateCourse(c.id, { status: "active", skills: ["sk_a", "sk_b"], language: "en", ...patch });
	return { courseId: c.id, a: "sk_a", b: "sk_b" };
}

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe("sessions and the class page get the depth (server/courses.ts)", () => {
	beforeEach(reset);
	afterEach(() => cov.setCoverageGlossarySource());

	it("a session is stamped with each skill's depth: the target's override where it covers the skill, else the class's, else the default", () => {
		const quiz = { id: "as_q", kind: "quiz" as const, title: "Quiz 3", date: inDays(5), topics: "", skillIds: ["sk_a"], source: "manual" as const, updatedAt: T1, skillDepths: { sk_a: sd("recognize", "learner"), sk_b: sd("recall", "learner") }, conditions: cond("learner", T1, { minutes: 20, format: { open: 0.2, mc: 0.8 } }) };
		const { courseId, a, b } = activeClass({ skillDepths: { sk_b: sd("derive", "exams") }, assessments: [quiz] });
		const out = courses.createCourseSession(courseId, "practice", undefined, undefined, [a, b]);
		assert.ok(out.ok, !out.ok ? out.error : "");
		const record = chatStore.getChat(out.value.id)!;
		assert.deepEqual(record.course!.depths, { sk_a: "recognize", sk_b: "derive" }, "the quiz does not cover b: its override for b does not apply");
		const marker = record.messages[0] as unknown as { details: { course: { conditions?: ExamConditions } } };
		assert.deepEqual(marker.details.course.conditions, quiz.conditions, "the target's conditions ride the context card");
		// the same pieces the course section builder receives each turn
		const target = courses.sessionTargetOf(courseStore.getCourse(courseId)!, [a, b], Date.now());
		assert.equal(target?.id, "as_q");
		assert.deepEqual(courses.sessionDepthsOf(courseStore.getCourse(courseId)!, [a, b], target).get(a), { depth: "recognize", source: "learner", from: "assessment" });
		assert.ok(courses.courseForTurn(out.value.id)!.section.includes("<course>"));
	});

	it("an unmapped assessment is nobody's target (scope not mapped, never the whole course); class-wide conditions then", () => {
		const unmapped = { id: "as_u", kind: "exam" as const, title: "Midterm", date: inDays(2), topics: "chapter 1", skillIds: [], source: "manual" as const, updatedAt: T1, conditions: cond("learner", T1, { minutes: 90 }) };
		const { courseId, a } = activeClass({ assessments: [unmapped], examConditions: cond("estimated", T1, { showWork: true }), material: "memorization" });
		assert.deepEqual(A.assessmentScope(unmapped), { kind: "unmapped" });
		assert.equal(A.assessmentCovers(unmapped, a), false);
		assert.deepEqual(A.assessmentScope({ skillIds: [], allSkills: true }), { kind: "all" });
		const course = courseStore.getCourse(courseId)!;
		assert.equal(courses.sessionTargetOf(course, [a], Date.now()), undefined);
		assert.deepEqual(courses.sessionConditionsOf(course, undefined), { ...cond("estimated", T1, { showWork: true }), fieldSources: { showWork: "estimated" } });
		const out = courses.createCourseSession(courseId, "learn", a);
		assert.ok(out.ok);
		assert.deepEqual(chatStore.getChat(out.value.id)!.course!.depths, { [a]: "recall" }, "a memorization class defaults to recall");
		// review timing still keeps the skill fresh for it (owner: when unsure, over-teach)
		assert.equal(A.targetDateFor(a, A.courseAssessments(course), Date.now()), unmapped.date);
	});

	it("a locked skill can be practiced (prerequisites are advice, not a lock)", () => {
		const { courseId, b } = activeClass();
		assert.ok(courses.courseView(courseId)!.locked.includes(b));
		const one = courses.createCourseSession(courseId, "practice", b);
		assert.ok(one.ok);
		const chosen = courses.createCourseSession(courseId, "practice", undefined, undefined, [b]);
		assert.ok(chosen.ok, !chosen.ok ? chosen.error : "");
	});

	it("the course view: each skill's class depth for the pill, and the depth its clean answers have shown", () => {
		const { courseId, a, b } = activeClass({ skillDepths: { sk_b: sd("derive", "learner", T1, "we must prove it") } });
		const chat = chatStore.createChat("p", "practice", { courseId, mode: "practice", skillIds: [a], depths: { [a]: "apply" } });
		chatStore.saveMessages(chat.id, [...solved([a], "solved", undefined, "good"), ...solved([a], "solvedWithHints", "derive", "good")]);
		const view = courses.courseView(courseId)!;
		const sa = view.skills.find((s) => s.id === a)!;
		const sb = view.skills.find((s) => s.id === b)!;
		assert.deepEqual(sa.depth, { depth: "apply", source: "estimated", from: "default" });
		assert.equal(sa.depthShown, "apply", "the hinted derive solve does not count");
		assert.deepEqual(sb.depth, { depth: "derive", source: "learner", from: "class", reason: "we must prove it" });
		assert.equal(sb.depthShown, undefined);
	});
});

// ─── the skill map activates on its own ──────────────────────────────────────

const LEC = { id: "mat_lec", name: "Lecture 3.pdf" };
const GLOSSARY = glossaryOf([{ material: LEC, terms: [term("ring", { page: 2, def: "a set with two operations" }), term("ideal", { page: 5 }), term("field", { page: 9 })] }]);

describe("the skill map activates on its own, with unresolved terms visible", () => {
	beforeEach(reset);
	afterEach(() => cov.setCoverageGlossarySource());

	function pendingDraft(skills: Array<{ key: string; name: string; restsOn?: string[] }>, items = [{ entryId: "t_ring", name: "ring", skills: ["s1"] }]): string {
		const c = courses.createCourse("Algebra");
		glossaries.set(c.id, GLOSSARY);
		courseStore.updateCourse(c.id, {
			status: "draft",
			language: "en",
			draft: {
				createdAt: new Date().toISOString(),
				summary: "s",
				skills: skills.map((s) => ({ key: s.key, name: s.name, statement: `Work with ${s.name}`, requires: [], restsOn: s.restsOn ?? [] })),
				coverage: { items, links: [], dropped: [], incomplete: [], shown: { full: 3, names: 0, omitted: 0 } },
			},
		});
		return c.id;
	}

	it("a class holding a pending draft activates it on its next open; unassigned core terms stay unresolved, not excluded", () => {
		const id = pendingDraft([{ key: "s1", name: "Rings" }, { key: "s2", name: "Fields" }]);
		assert.ok(courses.courseView(id, { readOnly: true })!.course.draft, "a read-only read never activates");
		const view = courses.courseView(id)!;
		assert.equal(view.course.status, "active");
		assert.equal(view.course.draft, undefined);
		assert.equal(view.skills.length, 2);
		const items = view.course.coverage!.items;
		assert.ok(items.every((i) => i.excluded === undefined), "nothing excluded on the learner's behalf");
		assert.deepEqual(view.coverage!.unassigned.map((e) => e.name).sort(), ["field", "ideal"], "shown as unassigned on the class page");
	});

	it("a draft that cannot be approved stays pending for the learner, and is not retried on every read", () => {
		const id = pendingDraft([{ key: "s1", name: "Rings", restsOn: ["n_gone"] }]);
		const errors: unknown[] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => void errors.push(args);
		try {
			assert.ok(courses.courseView(id)!.course.draft, "still waiting");
			assert.ok(courses.courseView(id)!.course.draft);
		} finally {
			console.error = original;
		}
		assert.equal(errors.length, 1, "tried once for this draft");
	});

	it("a lesson is told only its own skill's terms: never another skill's, never an unresolved one", () => {
		const id = pendingDraft([{ key: "s1", name: "Rings" }, { key: "s2", name: "Fields" }], [
			{ entryId: "t_ring", name: "ring", skills: ["s1"] },
			{ entryId: "t_field", name: "field", skills: ["s2"] },
		]);
		const view = courses.courseView(id)!;
		const rings = view.skills.find((s) => s.name === "Rings")!.id;
		const listed = cov.listedVocabularyFor(courseStore.getCourse(id)!, rings);
		assert.deepEqual(listed, ["t_ring"], "ideal (unresolved) and field (Fields') are not owed by a Rings lesson");
		const out = courses.createCourseSession(id, "learn", rings);
		assert.ok(out.ok);
		const section = courses.courseForTurn(out.value.id)!.section;
		assert.match(section, /\[t_ring\] ring/);
		assert.doesNotMatch(section, /t_field|t_ideal/);
	});
});
