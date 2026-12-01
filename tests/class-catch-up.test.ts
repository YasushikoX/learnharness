/**
 * Class redesign phase 1, existing classes (2026-11-30, src/server/class-catch-up.ts): data written by build 6
 * (v0.7.0-fork.6) loads cleanly, and after the startup catch-up every class is on the new structure without being
 * opened: a pending draft is active, "Read exams" ran once per class that has readable files (one class at a time,
 * nearest assessment first), sessions read estimated depths until it lands, legacy evidence keeps its depths, old Feedback
 * cards keep their Undo, and nothing the learner set changed. A class whose files live on another device is skipped.
 * Deterministic: no network; the planner is a scripted model; LH_DATA_DIR isolates.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-class-catch-up-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { PATHS, LEDGER_FILES } = await import("../config.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { skillStore } = await import("../src/store/skills.ts");
const { materialStore } = await import("../src/store/materials.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { subscribe } = await import("../src/core/events.ts");
const N = await import("../src/core/class-notes.ts");
const courses = await import("../src/server/courses.ts");
const { heldFeedbackOf } = await import("../src/server/class-notes.ts");
const { catchUpClasses, catchUpOrder } = await import("../src/server/class-catch-up.ts");
const changesRoute = await import("../app/api/chats/[id]/class-changes/route.ts");
const courseRoute = await import("../app/api/courses/[id]/route.ts");
import type { Assessment } from "../src/core/assessments.ts";
import type { CourseRecord, SkillLine } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

// ─── build 6's data, as it wrote it ─────────────────────────────────────────

const OLD = "2026-11-20T09:00:00.000Z";
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const line = (id: string, name: string): SkillLine => ({ id, name, statement: `Do ${name}`, requires: [], restsOn: [], createdAt: "2026-11-01T00:00:00Z" });

/** A course file exactly as build 6 left it on disk (no skillDepths, no conditions, no weightsKey). */
function writeBuild6Course(record: Record<string, unknown>): void {
	fs.mkdirSync(PATHS.courses, { recursive: true });
	fs.writeFileSync(path.join(PATHS.courses, `${record.id as string}.json`), JSON.stringify({ createdAt: OLD, updatedAt: OLD, version: 1, ...record }, null, "\t"));
}

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
let ts = 1_700_000_000_000;
const call = (id: string, name: string, args: Record<string, unknown>): LhMessage =>
	({ id: `a_${id}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], api: "faux", provider: "faux", model: "faux", stopReason: "toolUse", usage, timestamp: ts++ }) as unknown as LhMessage;
const res = (id: string, name: string, details: unknown): LhMessage =>
	({ id: `r_${id}`, role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: "ok" }], details, isError: false, timestamp: ts++ }) as unknown as LhMessage;

/** A WP11 Feedback marker with the saved-note change build 6 put on it (input-events.ts feedbackMarkerFor of build 6). */
function wp11Marker(id: string, courseId: string, note: Record<string, unknown>): LhMessage {
	return {
		id, role: "custom", customType: N.TEACHING_FEEDBACK_MARKER, content: `Feedback: ${note.text as string}`, display: true, timestamp: ts++,
		details: {
			text: note.text, scope: "class", courseId, requestId: `req_${id}`,
			change: { kind: "teaching-note", courseId, action: "added", before: null, after: note, id: note.id, stamp: note.updatedAt },
		},
	} as unknown as LhMessage;
}

const note = (id: string, text: string, chatId: string) => ({ id, text, source: "session", chatId, createdAt: OLD, updatedAt: OLD });

const LA = "course_b6_linalg";
const OC = "course_b6_organic";
const HI = "course_b6_history";

interface Fixture {
	learnChat: string;
	placementChat: string;
	learnerSet: Partial<CourseRecord>;
}

function build6(): Fixture {
	skillStore.appendSkillLines([line("sk_vec", "Vectors"), line("sk_mat", "Matrices"), line("sk_rev", "Revolutions")]);
	// sessions first: the notes and Feedback refer to them
	const learn = chatStore.createChat("Learn Vectors", undefined, { courseId: LA, mode: "learn", skillIds: ["sk_vec"] });
	const placement = chatStore.createChat("Placement", undefined, { courseId: LA, mode: "placement", skillIds: ["sk_vec", "sk_mat"] });
	const n1 = note("tn_b6_saved", "Use geometric pictures", learn.id);
	const n2 = note("tn_b6_held", "Fewer hints", learn.id);
	const learnerSet = {
		teachingNotes: [n1, n2],
		material: "reasoning",
		skillFocus: { sk_mat: { state: "focus", updatedAt: OLD } },
		pace: "thorough",
		skillWeights: { sk_vec: { w: 2, by: "model", reason: "Exam 2024 task 2" }, sk_mat: { w: 3, by: "learner" } },
	} as unknown as Partial<CourseRecord>;
	// 1. an active class with build 6's weighing (no weightsKey) and an assessment without depths or conditions
	writeBuild6Course({
		id: LA, title: "Linear Algebra", status: "active", skills: ["sk_vec", "sk_mat"],
		...learnerSet,
		weightsSummary: "Used Exam 2024.", weightsAt: OLD, pastExams: 1,
		assessments: [{ id: "as_la_final", kind: "final", title: "Final", date: inDays(20), topics: "Everything", skillIds: ["sk_vec", "sk_mat"], source: "manual", updatedAt: OLD }],
	});
	// 2. a class still holding a pending draft, its exam nearer
	writeBuild6Course({
		id: OC, title: "Organic Chemistry", status: "draft", skills: [],
		draft: { createdAt: OLD, summary: "Two skills", skills: [
			{ key: "s1", name: "Nucleophiles", statement: "Spot a nucleophile", requires: [], restsOn: [] },
			{ key: "s2", name: "SN2", statement: "Predict an SN2 product", requires: ["s1"], restsOn: [] },
		] },
		assessments: [{ id: "as_oc_mid", kind: "midterm", title: "Midterm", date: inDays(5), topics: "Mechanisms", skillIds: [], source: "manual", updatedAt: OLD }],
	});
	// 3. a class synced from another device: its files' originals live there
	writeBuild6Course({ id: HI, title: "History", status: "active", skills: ["sk_rev"] });
	for (const id of [LA, OC, HI]) {
		const file = materialStore.add(id, { name: "Exam 2024.md", ext: ".md", kind: "text", bytes: new TextEncoder().encode("Prove the lemma. Show all work.") });
		materialStore.update(id, file.id, { status: "ready", profile: "Past exam", error: undefined });
		if (id === HI) fs.rmSync(materialStore.filePath(id, file), { force: true });
	}
	// old Learn finish (no depth stamp) and an old placement probe
	chatStore.saveMessages(learn.id, [
		call("fl1", "finish_lesson", { summary: "Vectors done" }),
		res("fl1", "finish_lesson", { grades: [{ skill: "sk_vec", grade: "good" }] }),
		wp11Marker("fb_saved", LA, n1),
	]);
	chatStore.saveMessages(placement.id, [
		call("pr1", "probe", { skill: "sk_mat", question: "Which is a matrix?", options: ["a", "b"] }),
		res("pr1", "probe", { correct: true, confidence: 90, placementGrade: { grade: "easy" } }),
	]);
	// a Feedback held over a question (chat settings), as build 6 held it
	chatStore.saveSettings(learn.id, { ...(chatStore.getChat(learn.id)!.settings ?? {}), heldFeedback: [wp11Marker("fb_held", LA, n2)] } as never);
	return { learnChat: learn.id, placementChat: placement.id, learnerSet };
}

// ─── the scripted planner ───────────────────────────────────────────────────

const conditions = { source: "exams", format: { open: 0.75, mc: 0.25 }, reason: "Exam 2024 is mostly worked problems", aids: ["formula sheet"], showWork: true, minutes: 90 } as const;
const depth = { depth: "derive", source: "exams", reason: "Exam 2024 task 1 asks for a proof" } as const;

/** The course being read (one at a time, so there is exactly one). */
const weighingNow = () => courseStore.listCourses().filter((c) => courses.courseWeighing(c.id));

function plannerAnswer(course: CourseRecord) {
	return {
		summary: "Used Exam 2024.",
		weights: course.skills.map((skill) => ({ skill, weight: 2, reason: "Exam 2024 task 1", depth })),
		conditions: { ...conditions, aids: [...conditions.aids] },
		assessments: ((course.assessments ?? []) as Assessment[]).map((a) => ({ id: a.id, conditions: { ...conditions, aids: [...conditions.aids] }, skillDepths: [] })),
		pastExams: 1,
	};
}

function configurePlanner(gate: { wait: Promise<void> } | null, seen: string[]) {
	writeSettings({ agent: { models: { coursePlanner: { model: { provider: "openai", id: "fixture" } } } } });
	courses.setWeighEngineForTests(() => {
		const faux = createFauxCore({});
		faux.setResponses([async () => {
			const now = weighingNow();
			assert.equal(now.length, 1, "one class at a time");
			seen.push(now[0]!.id);
			if (gate) await gate.wait;
			return fauxAssistantMessage([fauxToolCall("submit_weights", plannerAnswer(courseStore.getCourse(now[0]!.id)!) as unknown as ToolCall["arguments"], { id: `w_${seen.length}` })], { stopReason: "toolUse" });
		}]);
		return { model: faux.getModel(), streamFn: faux.streamSimple };
	});
}

function reset(): void {
	courses.setWeighEngineForTests(null);
	writeSettings({});
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	fs.rmSync(PATHS.materials, { recursive: true, force: true });
	fs.rmSync(LEDGER_FILES.skills, { force: true });
	courses.clearCourseEvidenceCache();
}

const get = (id: string) => courseStore.getCourse(id)!;
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 500 && !check(); i++) await delay(5);
	assert.ok(check(), what);
}

describe("existing classes are brought onto the new structure at startup", () => {
	beforeEach(reset);

	it("a build-6 data set: drafts activate, Read exams runs once per readable class, one at a time; nothing the learner set changes", async (t) => {
		const fx = build6();
		// it loads: every class reads, the old evidence keeps its depths (finish = derive, probe = recognize)
		const before = courses.courseView(LA, { readOnly: true })!;
		const shown = Object.fromEntries(before.skills.map((s) => [s.id, s.depthShown]));
		assert.deepEqual(shown, { sk_vec: "derive", sk_mat: "recognize" });
		assert.equal(courses.listCourseSummaries().length, 3);
		assert.deepEqual(catchUpOrder(courseStore.listCourses()).map((c) => c.id), [OC, LA, HI], "nearest assessment first, an undated class last");

		let release!: () => void;
		const gate = { wait: new Promise<void>((r) => (release = r)) };
		const seen: string[] = [];
		configurePlanner(gate, seen);
		let events = 0;
		const unsubscribe = subscribe((e) => {
			if (e.type === "courses-changed") events++;
		});
		const run = catchUpClasses({ startDelayMs: 0 });
		// never leave a run waiting on the gate (a later test would join it)
		t.after(() => release());

		// the first class is being read, the next waits its turn
		await until(() => seen.length === 1, "the first read started");
		assert.equal(seen[0], OC);
		const oc = get(OC);
		assert.equal(oc.status, "active", "the pending draft activated without the class being opened");
		assert.equal(oc.draft, undefined);
		assert.equal(oc.skills.length, 2);
		assert.equal(courses.courseWeighing(LA), false, "one class at a time");
		assert.ok(events > 0, "the run's start was announced");
		const view = await (await courseRoute.GET(new Request("http://x"), params({ id: OC }))).json() as { weighing: boolean };
		assert.equal(view.weighing, true, "the class page shows Reading the exams…");
		// until it lands, sessions read estimated depths
		for (const id of [OC, LA]) {
			const c = get(id);
			for (const d of courses.sessionDepthsOf(c, c.skills, undefined).values()) assert.equal(d.source, "estimated", id);
		}
		release();
		const report = await run;
		unsubscribe();

		assert.deepEqual(seen, [OC, LA], "the synced class without its files is skipped");
		assert.deepEqual(report.weighed, [OC, LA]);
		assert.deepEqual(report.activated, [OC]);
		for (const id of [OC, LA]) {
			const c = get(id);
			assert.equal(c.weightsError, undefined, id);
			assert.equal(c.weightsKey, courses.weighKeyOf(id), `${id}: the current key`);
			for (const skill of c.skills) assert.equal(c.skillDepths?.[skill]?.source, "exams", `${id} ${skill}`);
			assert.equal(c.examConditions?.source, "exams");
			assert.deepEqual(c.examConditions?.format, { open: 0.75, mc: 0.25 });
			assert.equal((c.assessments as Assessment[])[0]!.conditions?.source, "exams", `${id}: the assessment's conditions`);
			for (const d of courses.sessionDepthsOf(c, c.skills, undefined).values()) assert.equal(d.source, "exams");
		}
		const hi = get(HI);
		assert.equal(hi.weightsKey, undefined);
		assert.equal(hi.weightsError, undefined, "skipped, without an error");
		assert.equal(hi.skillDepths, undefined);

		// nothing the learner set changed
		const la = get(LA);
		assert.deepEqual(la.teachingNotes, fx.learnerSet.teachingNotes);
		assert.equal(la.material, fx.learnerSet.material);
		assert.deepEqual(la.skillFocus, fx.learnerSet.skillFocus);
		assert.equal(la.pace, fx.learnerSet.pace);
		assert.deepEqual(la.skillWeights?.sk_mat, { w: 3, by: "learner" }, "the learner's weight stands");
		const final = (la.assessments as Assessment[])[0]!;
		assert.deepEqual([final.title, final.date, final.skillIds], ["Final", inDays(20), ["sk_vec", "sk_mat"]]);
		// legacy evidence still maps the same
		const after = courses.courseView(LA, { readOnly: true })!;
		assert.deepEqual(Object.fromEntries(after.skills.map((s) => [s.id, s.depthShown])), { sk_vec: "derive", sk_mat: "recognize" });
		// old Feedback cards (saved and held) still offer Undo
		const statuses = await (await changesRoute.GET(new Request("http://x"), params({ id: fx.learnChat }))).json() as Record<string, string>;
		assert.equal(statuses.fb_saved, "applied");
		assert.equal(statuses.fb_held, "applied");
		assert.equal(heldFeedbackOf(chatStore.getChat(fx.learnChat)).length, 1);

		// idempotent: a second start reads nothing again
		const again = await catchUpClasses({ startDelayMs: 0 });
		assert.deepEqual(again, { activated: [], weighed: [], linked: [] });
		assert.equal(seen.length, 2);
	});

	it("waits for the first sync round; a class the sync brought already read starts nothing", async () => {
		build6();
		const seen: string[] = [];
		configurePlanner(null, seen);
		let synced = false;
		const report = await catchUpClasses({
			startDelayMs: 0,
			afterSync: async () => {
				await delay(5);
				// the other device already read Linear Algebra: its result arrives with the pull
				assert.equal(seen.length, 0, "nothing starts before the pull settles");
				courseStore.updateCourse(LA, { weightsKey: courses.weighKeyOf(LA)!, weightsAt: new Date().toISOString() });
				synced = true;
			},
		});
		assert.ok(synced);
		assert.deepEqual(report.weighed, [OC]);
		assert.deepEqual(seen, [OC]);
	});

	it("a run the app was closed in is read again next start; a failed one is not retried on every start", async () => {
		build6();
		// closed mid-run: nothing was stamped
		const seen: string[] = [];
		writeSettings({ agent: { models: { coursePlanner: { model: { provider: "openai", id: "fixture" } } } } });
		courses.setWeighEngineForTests(() => {
			seen.push("call");
			throw new Error("Provider unavailable");
		});
		const first = await catchUpClasses({ startDelayMs: 0 });
		assert.deepEqual(first.weighed, [OC, LA]);
		assert.equal(get(LA).weightsError, "Provider unavailable");
		assert.equal(get(LA).weightsKey, courses.weighKeyOf(LA), "the failed attempt is remembered for this key");
		const second = await catchUpClasses({ startDelayMs: 0 });
		assert.deepEqual(second.weighed, [], "the same error is not retried on the next start");
		assert.equal(seen.length, 2);
		// a key that changed (an interrupted run never stamped one) is read again
		courseStore.updateCourse(LA, { weightsKey: undefined, weightsError: undefined });
		const third = await catchUpClasses({ startDelayMs: 0 });
		assert.deepEqual(third.weighed, [LA]);
	});

	it("with no planner model set, drafts still activate and nothing is read", async () => {
		build6();
		const report = await catchUpClasses({ startDelayMs: 0 });
		assert.deepEqual(report, { activated: [OC], weighed: [], linked: [] });
		assert.equal(get(OC).status, "active");
		assert.equal(get(LA).weightsError, undefined);
	});
});
