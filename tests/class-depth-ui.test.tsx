/**
 * Class redesign phase 1, stream S5 (2026-11-30): the learner's own depth and exam conditions. The pure edit rules
 * (core/depth-edit.ts), the PUT route and its Undo, the assessment form's conditions, Short question's `skill_depth_set`
 * and `assessment_conditions_set` with their cards and Undo, and the depth pill / menu on the class page. Deterministic:
 * no real model.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-s5-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const D = await import("../src/core/depth-edit.ts");
// the one reader and writer (S1): S5 edits through them
const DD = await import("../src/core/depth-data.ts");
const { resolveDepth } = await import("../src/core/depth.ts");
const { sanitizeAssessment } = await import("../src/core/assessments.ts");
const { mergeSkillLines } = await import("../src/core/skills.ts");
const { skillStore } = await import("../src/store/skills.ts");
const { courseStore } = await import("../src/store/courses.ts");
const { chatStore } = await import("../src/store/chats.ts");
const courses = await import("../src/server/courses.ts");
const assessments = await import("../src/server/assessments.ts");
const changes = await import("../src/server/class-changes.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createAskAgent, ASK_TOOL_NAMES } = await import("../src/agent/ask-agent.ts");
const { classFactsTools, CLASS_CHANGE_TOOLS } = await import("../src/agent/tools/class-facts.ts");
const { partShows } = await import("../components/transcript-rows.ts");
const { classChangeLines } = await import("../components/class-change-card.tsx");
const { DepthEditor, DepthPill, DepthUndoNote, SkillDepthContext, shownAtText } = await import("../components/skill-depth.tsx");
const { UpcomingList, bodyOf, condBodyOf, condFormOf } = await import("../components/upcoming-list.tsx");
const route = await import("../app/api/courses/[id]/skill-depths/route.ts");
const assessmentRoute = await import("../app/api/courses/[id]/assessments/[assessmentId]/route.ts");
const undoRoute = await import("../app/api/chats/[id]/class-changes/[toolCallId]/route.ts");
const changesRoute = await import("../app/api/chats/[id]/class-changes/route.ts");

import type { PiEngine } from "../src/agent/models.ts";
import type { ExamConditions, SkillDepths } from "../src/core/depth.ts";

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

// ─── fixtures ────────────────────────────────────────────────────────────────

const T0 = "2026-11-30T10:00:00.000Z";
const NOW = Date.parse("2026-12-01T09:00:00Z");

function reset() {
	for (const c of courseStore.listCourses()) courseStore.deleteCourse(c.id);
	for (const c of chatStore.listChats()) chatStore.deleteChat(c.id);
	courses.clearCourseEvidenceCache();
}

/** An approved class: Bones, Joints (requires Bones), Muscles. */
function approvedCourse() {
	const course = courseStore.createCourse("Anatomy");
	courseStore.updateCourse(course.id, {
		status: "draft",
		draft: {
			createdAt: "t",
			summary: "s",
			skills: [
				{ key: "s1", name: "Bones", statement: "Name the bones of the arm", requires: [], restsOn: [] },
				{ key: "s2", name: "Joints", statement: "Name the joints between them", requires: ["s1"], restsOn: [] },
				{ key: "s3", name: "Muscles", statement: "Name the arm's muscles", requires: [], restsOn: [] },
			],
		},
	});
	assert.ok(courses.approveCourse(course.id).ok);
	const byName = Object.fromEntries(mergeSkillLines(skillStore.readSkillLines()).map((s) => [s.name, s.id]));
	return { courseId: course.id, a: byName.Bones!, b: byName.Joints!, c: byName.Muscles! };
}

function quiz(courseId: string) {
	const out = assessments.createAssessment(courseId, { kind: "quiz", title: "Quiz 3", date: "2026-12-04", topics: "bones" });
	assert.ok(out.ok);
	return out.value.after!;
}

function scripted(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}
const oneCall = (tool: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
	scripted([fauxAssistantMessage([fauxToolCall(tool, args, { id })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Done.")])]);

function askChat(courseId: string) {
	const out = courses.createCourseSession(courseId, "ask");
	assert.ok(out.ok);
	const chatId = out.value.id;
	chatStore.saveSettings(chatId, { ...(chatStore.getChat(chatId)!.settings ?? {}), model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	return chatId;
}

async function runTurn(chatId: string, text: string, engine: PiEngine) {
	const req = new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId, input: { type: "text", text } }) });
	const ack = await handleChatRequest(req, (opts) => createAskAgent({ classFacts: classFactsTools(changes.classFactsPort(chatId)!) }, { ...opts, engine }));
	assert.equal(ack.status, 200);
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
}

const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
const put = (courseId: string, body: unknown) => route.PUT(new Request("http://test/x", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), params({ id: courseId }));
const getCourse = (id: string) => courseStore.getCourse(id)!;
const toolResult = (chatId: string, id: string) =>
	(chatStore.getChat(chatId)!.messages as unknown as Array<{ role: string; toolCallId?: string; isError?: boolean; details?: unknown; content?: Array<{ text?: string }> }>).find((m) => m.role === "toolResult" && m.toolCallId === id)!;
const undo = (chatId: string, key: string) => undoRoute.POST(new Request("http://x"), params({ id: chatId, toolCallId: key }));
const statuses = async (chatId: string) => (await (await changesRoute.GET(new Request("http://x"), params({ id: chatId }))).json()) as Record<string, string>;

// ─── the pure rules ──────────────────────────────────────────────────────────

describe("depth edits: the pure rules", () => {
	it("reads stored depths defensively: bad entries dropped, the reason cut", () => {
		const got = DD.sanitizeSkillDepths({
			a: { depth: "derive", source: "exams", reason: "  Exam 2024 task 3 asks to derive it  ", updatedAt: T0 },
			b: { depth: "deep", source: "exams", updatedAt: T0 },
			c: { depth: "recall", source: "robot", updatedAt: T0 },
			d: { depth: "recall", source: "learner", updatedAt: "yesterday" },
			e: "junk",
			"": { depth: "apply", source: "learner", updatedAt: T0 },
		});
		assert.deepEqual(got, { a: { depth: "derive", source: "exams", reason: "Exam 2024 task 3 asks to derive it", updatedAt: T0 } });
		assert.deepEqual(DD.sanitizeSkillDepths(null), {});
		assert.deepEqual(DD.sanitizeSkillDepths([1, 2]), {});
	});

	it("a learner edit writes source learner with a fresh stamp (the job's result kept under it); null takes only a learner entry off; other entries stay", () => {
		const held: SkillDepths = { a: { depth: "recall", source: "exams", updatedAt: T0 }, b: { depth: "apply", source: "estimated", updatedAt: T0 } };
		const next = DD.editSkillDepths(held, { a: "derive", b: null, c: "recognize" }, "2026-12-01T00:00:00.000Z", "the prof said so");
		assert.deepEqual(next, {
			a: { depth: "derive", source: "learner", reason: "the prof said so", updatedAt: "2026-12-01T00:00:00.000Z", exams: { depth: "recall", source: "exams", updatedAt: T0 } },
			b: { depth: "apply", source: "estimated", updatedAt: T0 },
			c: { depth: "recognize", source: "learner", reason: "the prof said so", updatedAt: "2026-12-01T00:00:00.000Z" },
		});
	});

	it("format mixes: shares or percentages, normalised; anything that does not add up is refused", () => {
		assert.deepEqual(D.parseFormatMix({ open: 0.85, mc: 0.15 }), { open: 0.85, mc: 0.15 });
		assert.deepEqual(D.parseFormatMix({ open: 70, mc: 30 }), { open: 0.7, mc: 0.3 });
		assert.deepEqual(D.parseFormatMix({ open: 0.6, mc: 0.3, other: 0.1 }), { open: 0.6, mc: 0.3, other: 0.1 });
		assert.equal(D.parseFormatMix({ open: 0.5, mc: 0.1 }), null, "adds up to 0.6");
		assert.equal(D.parseFormatMix({ open: -1, mc: 2 }), null);
		assert.equal(D.parseFormatMix({ open: "a", mc: 1 }), null);
		assert.equal(D.parseFormatMix("x"), null);
	});

	it("conditions: a checked edit, a fresh learner value, a cleared field, nothing left = undefined", () => {
		const parsed = D.parseConditionsEdit({ aids: ["formula sheet", " calculator ", "formula sheet"], minutes: 90.4, showWork: true, format: { open: 0.9, mc: 0.1 } });
		assert.ok(parsed.ok);
		assert.deepEqual(parsed.edit, { aids: ["formula sheet", "calculator"], minutes: 90, showWork: true, format: { open: 0.9, mc: 0.1 } });
		const made = D.applyConditionsEdit(undefined, parsed.edit, T0)!;
		assert.equal(made.source, "learner");
		assert.equal(D.conditionsSummary(made), "Open response · formula sheet · calculator · 90 min · show work");
		const trimmed = D.applyConditionsEdit(made, { aids: null, minutes: null, showWork: null }, T0)!;
		assert.deepEqual([trimmed.aids, trimmed.minutes, trimmed.showWork, trimmed.format?.open], [undefined, undefined, undefined, 0.9], "the other fields stay");
		assert.equal(D.applyConditionsEdit(trimmed, { format: null }, T0), undefined, "nothing left to hold");
		for (const bad of [{ minutes: 0 }, { minutes: 9000 }, { minutes: "90" }, { showWork: "yes" }, { aids: "sheet" }, { format: { open: 0.2, mc: 0.2 } }]) assert.equal(D.parseConditionsEdit(bad).ok, false, JSON.stringify(bad));
		assert.equal(D.hasConditionsEdit({ reason: "just words" }), false, "a reason alone is not an edit");
	});

	it("the words: the pill, the summary (est. when guessed), the format label", () => {
		assert.equal(D.depthPillText({ depth: "apply", source: "estimated" }), "Apply · est.");
		assert.equal(D.depthPillText({ depth: "recall", source: "exams" }), "Recall");
		assert.equal(D.depthPillText({ depth: "derive", source: "learner" }), "Derive");
		const c: ExamConditions = { aids: ["formula sheet"], minutes: 90, format: { open: 0.95, mc: 0.05 }, source: "estimated", updatedAt: T0 };
		assert.equal(D.conditionsSummary(c), "Open response · formula sheet · 90 min");
		assert.equal(D.conditionsRowText(c), "Open response · formula sheet · 90 min · est.");
		assert.equal(D.conditionsRowText({ ...c, source: "exams" }), "Open response · formula sheet · 90 min");
		assert.equal(D.conditionsSummary(undefined), "");
		assert.equal(D.formatLabel({ open: 0.7, mc: 0.3 }), "Mostly open response");
		assert.equal(D.formatLabel({ open: 0.5, mc: 0.5 }), "Mixed formats");
		assert.equal(D.formatShares({ open: 0.85, mc: 0.15 }), "85% open response, 15% multiple choice");
		assert.equal(D.depthSourceLine({ depth: "apply", source: "estimated", from: "default" }), "Estimated: no exam evidence yet");
		assert.equal(D.depthSourceLine({ depth: "derive", source: "exams", from: "class", reason: "Exam 2024 task 3" }), "From the exams: Exam 2024 task 3");
		assert.equal(D.depthSourceLine({ depth: "recall", source: "learner", from: "assessment" }), "Set by you (for this assessment)");
	});

	it("effective conditions: the assessment's own, else the class-wide, else none", () => {
		const wide: ExamConditions = { minutes: 60, source: "exams", updatedAt: T0 };
		const own: ExamConditions = { minutes: 30, source: "learner", updatedAt: T0 };
		assert.equal(D.effectiveConditions({ examConditions: wide }, { conditions: own }).from, "assessment");
		assert.equal(D.effectiveConditions({ examConditions: wide }, {}).from, "class");
		assert.equal(D.effectiveConditions({}, {}).from, "none");
	});

	it("an assessment keeps its depths and conditions through the sanitizer (older entries unchanged)", () => {
		const base = { id: "as_1", kind: "quiz", title: "Quiz", topics: "", skillIds: [], source: "manual", updatedAt: T0 };
		assert.deepEqual(sanitizeAssessment(base), { ...base });
		const full = sanitizeAssessment({ ...base, skillDepths: { a: { depth: "recall", source: "learner", updatedAt: T0 }, bad: { depth: "x" } }, conditions: { minutes: 30, source: "learner", updatedAt: T0 } })!;
		assert.deepEqual(Object.keys(full.skillDepths!), ["a"]);
		assert.equal(full.conditions!.minutes, 30);
		assert.equal(sanitizeAssessment({ ...base, conditions: { minutes: 30 } })!.conditions, undefined, "conditions without a source and stamp are dropped");
	});
});

// ─── the PUT route ───────────────────────────────────────────────────────────

describe("PUT /api/courses/[id]/skill-depths", () => {
	beforeEach(reset);

	it("sets the learner's depth for a skill; Undo (restore) puts back what was there; a later change refuses it (409)", async () => {
		const { courseId, a, c } = approvedCourse();
		courseStore.updateCourse(courseId, { skillDepths: { [a]: { depth: "recall", source: "exams", reason: "Exam 2024 asks to state it", updatedAt: T0 } } });
		const res = await put(courseId, { edits: { [a]: "derive", [c]: "recognize" }, reason: "the prof said" });
		assert.equal(res.status, 200);
		const { change, changeId } = (await res.json()) as { change: { before: Record<string, unknown>; after: Record<string, { depth: string; source: string }> }; changeId: string };
		assert.match(changeId, /^dc_/);
		const held = getCourse(courseId).skillDepths!;
		assert.deepEqual([held[a]!.depth, held[a]!.source, held[c]!.depth, held[c]!.source], ["derive", "learner", "recognize", "learner"]);
		assert.equal(change.before[c], null);
		assert.equal((change.before[a] as { source: string }).source, "exams");
		// Undo, by the id the server stored the change under (CR1 review fix 6): never a before-state from the client
		assert.equal((await put(courseId, { restore: change })).status, 400, "a change object is not accepted");
		const back = await put(courseId, { restore: changeId });
		assert.equal(back.status, 200);
		const now = getCourse(courseId).skillDepths!;
		assert.deepEqual(now[a], { depth: "recall", source: "exams", reason: "Exam 2024 asks to state it", updatedAt: T0 });
		assert.equal(now[c], undefined);
		// the change is used up: a second Undo finds nothing; an Undo after another edit is refused
		assert.equal((await put(courseId, { restore: changeId })).status, 404);
		const second = (await (await put(courseId, { edits: { [a]: "apply" } })).json()) as { changeId: string };
		await put(courseId, { edits: { [a]: "derive" } });
		assert.equal((await put(courseId, { restore: second.changeId })).status, 409, "the class holds something else now");
		assert.equal(getCourse(courseId).skillDepths![a]!.depth, "derive");
	});

	it("null takes the entry off, and the map is dropped when it is empty", async () => {
		const { courseId, a } = approvedCourse();
		await put(courseId, { edits: { [a]: "apply" } });
		assert.equal(getCourse(courseId).skillDepths![a]!.depth, "apply");
		assert.equal((await put(courseId, { edits: { [a]: null } })).status, 200);
		assert.equal(getCourse(courseId).skillDepths, undefined);
	});

	it("an assessment's own override: stored on that assessment, Undo restores it, the class depth is untouched", async () => {
		const { courseId, a } = approvedCourse();
		const q = quiz(courseId);
		await put(courseId, { edits: { [a]: "derive" } });
		const res = await put(courseId, { edits: { [a]: "recognize" }, assessmentId: q.id });
		assert.equal(res.status, 200);
		const { changeId } = (await res.json()) as { changeId: string };
		const stored = assessments.upcomingView(getCourse(courseId), NOW).items.find((i) => i.id === q.id)!;
		assert.deepEqual([stored.skillDepths![a]!.depth, stored.skillDepths![a]!.source], ["recognize", "learner"]);
		assert.equal(getCourse(courseId).skillDepths![a]!.depth, "derive");
		assert.equal((await put(courseId, { restore: changeId })).status, 200);
		const after = assessments.upcomingView(getCourse(courseId), NOW).items.find((i) => i.id === q.id)!;
		assert.deepEqual(after.skillDepths, {}, "an explicit clear (it outlives an older build's copy in a sync)");
		assert.equal(getCourse(courseId).skillDepths![a]!.depth, "derive");
		assert.equal((await put(courseId, { edits: { [a]: "recall" }, assessmentId: "as_nope" })).status, 404);
	});

	it("refuses a bad depth, an unknown skill, an empty edit and a bad body", async () => {
		const { courseId, a } = approvedCourse();
		assert.equal((await put(courseId, { edits: { [a]: "expert" } })).status, 400);
		assert.equal((await put(courseId, { edits: { sk_nope: "apply" } })).status, 400);
		assert.equal((await put(courseId, { edits: {} })).status, 400);
		assert.equal((await put(courseId, { edits: [a] })).status, 400);
		assert.equal((await put(courseId, { edits: { [a]: "apply" }, assessmentId: 4 })).status, 400);
		assert.equal((await put(courseId, { restore: "x" })).status, 404, "an unknown change id");
		assert.equal((await put(courseId, { restore: { before: { [a]: null }, after: { [a]: null } } })).status, 400, "a client-made change is refused");
		assert.equal((await put("course_nope", { edits: { [a]: "apply" } })).status, 404, "an unknown class");
		assert.equal(getCourse(courseId).skillDepths, undefined);
	});
});

// ─── conditions on an assessment ─────────────────────────────────────────────

describe("assessment conditions through the page's own edit", () => {
	beforeEach(reset);

	it("PATCH with conditions stores them as the learner's, merges field by field, and a title-only edit leaves them", async () => {
		const { courseId } = approvedCourse();
		const q = quiz(courseId);
		const patch = (body: unknown) => assessmentRoute.PATCH(new Request("http://x", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), params({ id: courseId, assessmentId: q.id }));
		const res = await patch({ conditions: { aids: ["formula sheet"], minutes: 90, format: { open: 0.8, mc: 0.2 } } });
		assert.equal(res.status, 200);
		let held = assessments.upcomingView(getCourse(courseId), NOW).items.find((i) => i.id === q.id)!;
		assert.deepEqual([held.conditions!.source, held.conditions!.aids, held.conditions!.minutes], ["learner", ["formula sheet"], 90]);
		await patch({ title: "Quiz 3 (moved)" });
		held = assessments.upcomingView(getCourse(courseId), NOW).items.find((i) => i.id === q.id)!;
		assert.equal(held.conditions!.minutes, 90, "a title edit never touches the conditions");
		await patch({ conditions: { minutes: null, showWork: true } });
		held = assessments.upcomingView(getCourse(courseId), NOW).items.find((i) => i.id === q.id)!;
		assert.deepEqual([held.conditions!.minutes, held.conditions!.showWork, held.conditions!.aids, held.conditions!.format!.open], [undefined, true, ["formula sheet"], 0.8]);
		assert.equal((await patch({ conditions: { minutes: "long" } })).status, 400);
		await patch({ conditions: null });
		assert.equal(assessments.upcomingView(getCourse(courseId), NOW).items.find((i) => i.id === q.id)!.conditions, undefined);
	});

	it("the form sends conditions only once one was touched; \"keep\" leaves a stored estimate's mix alone", () => {
		const est: ExamConditions = { aids: ["calculator"], minutes: 45, format: { open: 0.7, mc: 0.3 }, source: "estimated", updatedAt: T0 };
		const form = condFormOf(est);
		assert.deepEqual([form.format, form.aids, form.minutes, form.showWork], ["keep", "calculator", "45", ""]);
		assert.equal(form.keepText, "70% open");
		const base = { kind: "quiz" as const, title: "Quiz", date: "", topics: "", skillIds: [], allSkills: false };
		assert.equal("conditions" in bodyOf({ ...base, cond: form, condBase: form, condTouched: false }), false);
		assert.deepEqual(bodyOf({ ...base, cond: { ...form, minutes: "60" }, condBase: form, condTouched: true }).conditions, { minutes: 60 }, "only the field changed (CR1 review fix 14)");
		assert.equal("format" in condBodyOf({ ...form, minutes: "60" }), false, "keep: the format is not sent");
		const sent = (f: typeof form) => condBodyOf(f) as { format?: unknown };
		assert.deepEqual(sent({ ...form, format: "mc" }).format, { open: 0, mc: 1 });
		assert.equal(sent({ ...form, format: "" }).format, null, "Not set clears it");
		assert.equal("conditions" in bodyOf({ ...base, allSkills: true }), false, "a caller without the form fields still works");
	});

	it("an assessment row shows the conditions summary (est. when guessed) and its form has the fields", () => {
		const { courseId } = approvedCourse();
		const q = quiz(courseId);
		const item = { ...q, conditions: { aids: ["formula sheet"], minutes: 90, format: { open: 0.95, mc: 0.05 }, source: "exams", updatedAt: T0 } } as typeof q;
		const html = renderToStaticMarkup(<UpcomingList courseId="course_1" upcoming={{ items: [item], finding: false }} skills={[]} canFind onChanged={() => {}} now={NOW} />);
		assert.match(html, new RegExp(`data-testid="upcoming-conditions-${q.id}"[^>]*>Open response · formula sheet · 90 min<`));
		const guessed = renderToStaticMarkup(<UpcomingList courseId="course_1" upcoming={{ items: [{ ...item, conditions: { ...item.conditions!, source: "estimated" } }], finding: false }} skills={[]} canFind onChanged={() => {}} now={NOW} />);
		assert.match(guessed, /Open response · formula sheet · 90 min · est\./);
		const plain = renderToStaticMarkup(<UpcomingList courseId="course_1" upcoming={{ items: [q], finding: false }} skills={[]} canFind onChanged={() => {}} now={NOW} />);
		assert.doesNotMatch(plain, /upcoming-conditions-/, "nothing for an assessment with no conditions");
	});
});

// ─── Short question ──────────────────────────────────────────────────────────

describe("Short question: skill_depth_set and assessment_conditions_set", () => {
	beforeEach(reset);

	it("offers both tools (depth only with a skill map); both are Ask tools with change cards", () => {
		const { courseId } = approvedCourse();
		const tools = classFactsTools(changes.classFactsPort(askChat(courseId))!);
		for (const n of ["skill_depth_set", "assessment_conditions_set"]) {
			assert.ok(n in tools, n);
			assert.ok((ASK_TOOL_NAMES as readonly string[]).includes(n), n);
			assert.ok(CLASS_CHANGE_TOOLS.includes(n), n);
			assert.equal(partShows({ type: `tool-${n}`, state: "output-available" } as never), true, `${n} draws a card`);
		}
		const early = classFactsTools(changes.classFactsPort(askChat(courseStore.createCourse("No map").id))!);
		assert.ok(!("skill_depth_set" in early));
		assert.ok("assessment_conditions_set" in early, "conditions need no skill map");
		assert.match(fs.readFileSync("src/agent/prompts/ask/42-class-page.md", "utf8"), /`skill_depth_set`[\s\S]*`assessment_conditions_set`/);
	});

	it("skill_depth_set: several skills at once, the learner's entry; a card with Undo; a later edit blocks Undo; default takes it off", async () => {
		const { courseId, a, b } = approvedCourse();
		courseStore.updateCourse(courseId, { skillDepths: { [b]: { depth: "recall", source: "exams", updatedAt: T0 } } });
		const chatId = askChat(courseId);
		await runTurn(chatId, "We have to derive Bones and Joints.", oneCall("skill_depth_set", { skillIds: [a, b], depth: "derive", reason: "we must derive it" }, "d1"));
		const held = getCourse(courseId).skillDepths!;
		assert.deepEqual([held[a]!.depth, held[a]!.source, held[a]!.reason, held[b]!.depth, held[b]!.source], ["derive", "learner", "we must derive it", "derive", "learner"]);
		const result = toolResult(chatId, "d1");
		assert.match(result.content!.map((c) => c.text).join(""), /Set the depth: Bones derive, Joints derive/);
		const change = (result.details as { change: Parameters<typeof classChangeLines>[0] }).change;
		const card = classChangeLines(change);
		assert.deepEqual([card.eyebrow, card.title], ["Depth", "Bones, Joints"]);
		assert.deepEqual(card.lines, ["Bones: Derive", "Joints: Derive (was Recall)"]);
		assert.equal((await statuses(chatId)).d1, "applied");
		assert.equal((await undo(chatId, "d1")).status, 200);
		assert.deepEqual(getCourse(courseId).skillDepths, { [b]: { depth: "recall", source: "exams", updatedAt: T0 } }, "Undo puts the exams' entry back");
		assert.equal((await statuses(chatId)).d1, "changed");
		// a later edit on the page blocks an older card's Undo
		await runTurn(chatId, "Just recognise Bones.", oneCall("skill_depth_set", { skillIds: [a], depth: "recognize" }, "d2"));
		await put(courseId, { edits: { [a]: "apply" } });
		assert.equal((await undo(chatId, "d2")).status, 409);
		assert.equal(getCourse(courseId).skillDepths![a]!.depth, "apply");
		// default
		await runTurn(chatId, "Forget what I said about Bones.", oneCall("skill_depth_set", { skillIds: [a], depth: "default" }, "d3"));
		assert.equal(getCourse(courseId).skillDepths![a], undefined);
		assert.equal(classChangeLines((toolResult(chatId, "d3").details as { change: Parameters<typeof classChangeLines>[0] }).change).lines[0], "Bones: Back to the exams (was Apply)");
	});

	it("skill_depth_set for one assessment: stored on it only; refuses an unknown skill, assessment or depth", async () => {
		const { courseId, a } = approvedCourse();
		const q = quiz(courseId);
		const chatId = askChat(courseId);
		await runTurn(chatId, "For the quiz I only need to recognize Bones.", oneCall("skill_depth_set", { skillIds: [a], depth: "recognize", assessmentId: q.id }, "q1"));
		assert.equal(getCourse(courseId).skillDepths, undefined);
		const stored = assessments.upcomingView(getCourse(courseId), NOW).items.find((i) => i.id === q.id)!;
		assert.equal(stored.skillDepths![a]!.depth, "recognize");
		// CR1 review fix 10: the quiz's scope was not mapped: the skill is put on it in the same change, and the card says so
		assert.deepEqual(stored.skillIds, [a]);
		const change = (toolResult(chatId, "q1").details as { change: Parameters<typeof classChangeLines>[0] }).change;
		assert.deepEqual([classChangeLines(change).eyebrow], ["Depth · Quiz 3"]);
		assert.deepEqual(classChangeLines(change).lines, ["Bones: Recognize", "Added to Quiz 3's skills: Bones (it listed none before)"]);
		assert.match(toolResult(chatId, "q1").content!.map((c) => c.text).join(""), /Added Bones to Quiz 3's skills/);
		assert.equal((await undo(chatId, "q1")).status, 200);
		const undone = assessments.upcomingView(getCourse(courseId), NOW).items.find((i) => i.id === q.id)!;
		assert.deepEqual([undone.skillDepths, undone.skillIds], [{}, []], "Undo takes the depth and the scope addition off");
		await runTurn(chatId, "x", oneCall("skill_depth_set", { skillIds: ["sk_nope"], depth: "apply" }, "bad1"));
		assert.equal(toolResult(chatId, "bad1").isError, true);
		await runTurn(chatId, "x", oneCall("skill_depth_set", { skillIds: [a], depth: "apply", assessmentId: "as_nope" }, "bad2"));
		assert.equal(toolResult(chatId, "bad2").isError, true);
		assert.equal(getCourse(courseId).skillDepths, undefined, "a refused call changes nothing");
	});

	it("assessment_conditions_set: an assessment's, and the class-wide default; only the fields said; Undo; cleared fields", async () => {
		const { courseId } = approvedCourse();
		const q = quiz(courseId);
		const chatId = askChat(courseId);
		await runTurn(chatId, "The quiz is 30 minutes, open response, with a formula sheet.", oneCall("assessment_conditions_set", { assessmentId: q.id, minutes: 30, aids: ["formula sheet"], format: { open: 0.9, mc: 0.1 }, reason: "from the prof" }, "c1"));
		const held = () => assessments.upcomingView(getCourse(courseId), NOW).items.find((i) => i.id === q.id)!.conditions;
		assert.deepEqual([held()!.source, held()!.minutes, held()!.aids, held()!.format, held()!.reason], ["learner", 30, ["formula sheet"], { open: 0.9, mc: 0.1 }, "from the prof"]);
		const card = classChangeLines((toolResult(chatId, "c1").details as { change: Parameters<typeof classChangeLines>[0] }).change);
		assert.deepEqual([card.eyebrow, card.title], ["How it is sat · Quiz 3", "Open response · formula sheet · 30 min"]);
		assert.deepEqual(card.lines, ["90% open response, 10% multiple choice", "Allowed: formula sheet", "30 minutes"]);
		// only the field said: the rest stay
		await runTurn(chatId, "Make it 45 minutes.", oneCall("assessment_conditions_set", { assessmentId: q.id, minutes: 45 }, "c2"));
		assert.deepEqual([held()!.minutes, held()!.aids], [45, ["formula sheet"]]);
		assert.equal((await statuses(chatId)).c1, "changed", "the first card no longer holds");
		assert.equal((await undo(chatId, "c2")).status, 200);
		assert.equal(held()!.minutes, 30);
		// clear a field, then everything
		await runTurn(chatId, "No formula sheet after all.", oneCall("assessment_conditions_set", { assessmentId: q.id, clear: ["aids"] }, "c3"));
		assert.equal(held()!.aids, undefined);
		await runTurn(chatId, "Forget all of it.", oneCall("assessment_conditions_set", { assessmentId: q.id, clearAll: true }, "c4"));
		assert.equal(held(), undefined);
		assert.equal((await undo(chatId, "c4")).status, 200);
		assert.equal(held()!.minutes, 30);
		// the class-wide default
		await runTurn(chatId, "Every exam here is two hours.", oneCall("assessment_conditions_set", { minutes: 120, showWork: true }, "w1"));
		assert.deepEqual([getCourse(courseId).examConditions!.minutes, getCourse(courseId).examConditions!.showWork, getCourse(courseId).examConditions!.source], [120, true, "learner"]);
		assert.equal(classChangeLines((toolResult(chatId, "w1").details as { change: Parameters<typeof classChangeLines>[0] }).change).eyebrow, "How exams are sat");
		await put(courseId, { edits: {} }); // unrelated write: still applied
		assert.equal((await statuses(chatId)).w1, "applied");
		assert.equal((await undo(chatId, "w1")).status, 200);
		assert.equal(getCourse(courseId).examConditions, undefined);
		// refusals
		await runTurn(chatId, "x", oneCall("assessment_conditions_set", { assessmentId: q.id }, "e1"));
		assert.equal(toolResult(chatId, "e1").isError, true, "nothing said");
		await runTurn(chatId, "x", oneCall("assessment_conditions_set", { assessmentId: "as_nope", minutes: 5 }, "e2"));
		assert.equal(toolResult(chatId, "e2").isError, true);
		await runTurn(chatId, "x", oneCall("assessment_conditions_set", { assessmentId: q.id, format: { open: 0.2, mc: 0.2 } }, "e3"));
		assert.equal(toolResult(chatId, "e3").isError, true, "a format that does not add up");
		assert.equal(held()!.minutes, 30, "refused calls changed nothing");
	});

	it("assessments_list tells the agent how each is sat", async () => {
		const { courseId } = approvedCourse();
		const q = quiz(courseId);
		const chatId = askChat(courseId);
		await runTurn(chatId, "set", oneCall("assessment_conditions_set", { assessmentId: q.id, minutes: 30, aids: ["calculator"] }, "s1"));
		const tools = classFactsTools(changes.classFactsPort(chatId)!);
		const out = await tools.assessments_list!.execute("l1", {} as never, undefined as never);
		assert.match((out.content[0] as { text: string }).text, /sat: calculator · 30 min/);
	});
});

// ─── the class page ──────────────────────────────────────────────────────────

describe("the class page: depth pill and menu", () => {
	const withApi = (node: React.ReactNode) => <SkillDepthContext.Provider value={{ set: () => {} }}>{node}</SkillDepthContext.Provider>;
	/** The row as the server sends it: `depth` is S1's class-level resolveDepth (server/courses.ts courseView). */
	const row = (course: { skillDepths?: SkillDepths; material?: "reasoning" | "memorization" | "mixed" } = {}, extra: { depthShown?: "recall" | "apply" } = {}) => ({ id: "sk_a", name: "Chain rule", depth: resolveDepth(course, "sk_a"), ...extra });
	const skill = row();

	it("the pill reads Apply · est. with no evidence (Recall for a memorization class), the plain depth once set", () => {
		assert.match(renderToStaticMarkup(withApi(<DepthPill skill={skill} />)), /data-testid="depth-pill-sk_a" data-source="estimated"[^>]*>Apply · est\.</);
		assert.match(renderToStaticMarkup(withApi(<DepthPill skill={row({ material: "memorization" })} />)), />Recall · est\.</);
		const exams: SkillDepths = { sk_a: { depth: "derive", source: "exams", reason: "Exam 2024 task 3 asks to derive it", updatedAt: T0 } };
		const html = renderToStaticMarkup(withApi(<DepthPill skill={row({ skillDepths: exams })} />));
		assert.match(html, /data-source="exams"[^>]*>Derive</);
		assert.match(html, /title="From the exams: Exam 2024 task 3 asks to derive it"/);
		const mine: SkillDepths = { sk_a: { depth: "recognize", source: "learner", updatedAt: T0 } };
		assert.match(renderToStaticMarkup(withApi(<DepthPill skill={row({ skillDepths: mine })} />)), /data-source="learner"[^>]*>Recognize</);
	});

	it("nothing renders outside a class page (no context), or for a row without the server's depth (an older server)", () => {
		assert.equal(renderToStaticMarkup(<DepthPill skill={skill} />), "");
		assert.equal(renderToStaticMarkup(<DepthEditor skill={skill} />), "");
		assert.equal(renderToStaticMarkup(withApi(<DepthPill skill={{ id: "sk_a" }} />)), "");
		assert.equal(renderToStaticMarkup(withApi(<DepthEditor skill={{ id: "sk_a", name: "Chain rule" }} />)), "");
	});

	it("the menu: the four depths, 'Let the exams decide' only for the learner's own; \"shown at\" only when the field is there", () => {
		const est = renderToStaticMarkup(withApi(<DepthEditor skill={skill} />));
		assert.match(est, /data-testid="depth-menu-sk_a"/);
		for (const label of ["Recognize", "Recall", "Apply", "Derive"]) assert.match(est, new RegExp(`<option value="[a-z]+">${label}</option>`));
		assert.match(est, /<option value="auto" selected="">Apply · est\.<\/option>/);
		assert.doesNotMatch(est, /Let the exams decide/);
		assert.doesNotMatch(est, /shown at/, "an older server: nothing");
		assert.match(est, /Estimated: no exam evidence yet/);
		const mine: SkillDepths = { sk_a: { depth: "derive", source: "learner", updatedAt: T0 } };
		const own = renderToStaticMarkup(withApi(<DepthEditor skill={row({ skillDepths: mine }, { depthShown: "recall" })} />));
		assert.match(own, /<option value="auto">Let the exams decide<\/option>/);
		assert.match(own, /<option value="derive" selected="">Derive<\/option>/);
		assert.match(own, /data-testid="depth-shown-sk_a"[^>]*>shown at recall</);
		assert.match(own, /Set by you/);
		assert.equal(shownAtText({}), null);
		assert.equal(shownAtText({ depthShown: "apply" }), "shown at apply");
	});

	it("the page wires the pill into every row, the menu into the detail, and the Undo note after a change", () => {
		const page = fs.readFileSync("components/course-page.tsx", "utf8");
		assert.match(page, /<DepthPill skill=\{skill\} \/>/);
		assert.match(page, /\{skill\.focus !== "skip" && <DepthPill skill=\{skill\} \/>\}/, "a skipped row has no pill: its name keeps the room");
		assert.match(page, /<DepthEditor skill=\{skill\} \/>[\s\S]*<WeightEditor skill=\{skill\} \/>/);
		assert.match(page, /<SkillDepthContext\.Provider value=\{depthApi\}>/);
		const note = renderToStaticMarkup(<DepthUndoNote label="Chain rule is now needed at Derive." onUndo={() => {}} onDismiss={() => {}} />);
		assert.match(note, /role="status"[\s\S]*Chain rule is now needed at Derive\.[\s\S]*data-testid="depth-undo"[^>]*>Undo</);
		const hook = fs.readFileSync("components/skill-depth.tsx", "utf8");
		assert.match(hook, /method: "PUT"/);
		assert.match(hook, /\/skill-depths/);
	});
});
