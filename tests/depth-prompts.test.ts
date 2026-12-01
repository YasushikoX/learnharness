/**
 * Class redesign phase 1, stream S3 (core/depth-prompts.ts, core/course-session.ts): the course section tells a session
 * each skill's required depth, the exam's conditions and question format, and where the class's files teach the skill.
 * Pure: no store, no model.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { coursePromptSection, type SessionSkill } from "../src/core/course-session.ts";
import {
	LESSON_DEPTH_RULES,
	PRACTICE_DEPTH_RULES,
	conditionsBlock,
	conditionsText,
	depthTag,
	formatMixText,
	skillSourcesOf,
	sourcesText,
} from "../src/core/depth-prompts.ts";
import { DEPTHS, type Depth, type ExamConditions, type ResolvedDepth } from "../src/core/depth.ts";
import { difficultySection } from "../src/core/difficulty.ts";
import { LESSON_CHECK_TOOLS } from "../src/core/depth-prompts.ts";
import { levelField } from "../src/core/question-quality.ts";
import { explainScopeProblem } from "../src/agent/tools.ts";
import fs from "node:fs";

describe("the base prompts and tools defer to REQUIRED DEPTH (CR1 review, finding 6)", () => {
	const read = (p: string) => fs.readFileSync(new URL(`../src/agent/prompts/${p}`, import.meta.url), "utf8");
	it("short sessions: imperative tasks at apply/derive; recognize contrasts neighbours, open response when the exam is", () => {
		const text = read("practice/30-short-sessions.md");
		assert.match(text, /At apply and derive depth that is an imperative task/);
		assert.match(text, /A recognize item is the exception: telling a concept, case or method from its neighbour IS the task/);
		assert.match(text, /open response \("Which … applies here, and why\?"\) when the exam is mostly open response/);
	});
	it("question principles: the first question is at apply unless a REQUIRED DEPTH says otherwise", () => {
		assert.match(read("teacher/30-question-principles.md"), /at apply, not recall, unless the course section names a REQUIRED DEPTH/);
	});
	it("the explain tool's final problem takes the skill at the REQUIRED DEPTH when one is named", () => {
		const src = fs.readFileSync(new URL("../src/agent/tools.ts", import.meta.url), "utf8");
		assert.match(src, /one unaided problem taking the whole skill \(when the course section names a REQUIRED DEPTH, asking at that depth\)/);
		assert.match(src, /A final problem is the exception: it takes the whole skill \(when the course section names a REQUIRED DEPTH, asking at that depth\)/);
	});
});

const sk = (id: string, extra: Partial<SessionSkill> = {}): SessionSkill => ({
	id,
	name: id.toUpperCase(),
	statement: `Do ${id}`,
	understanding: 0,
	learned: false,
	known: false,
	needsReview: false,
	...extra,
});
const at = (depth: Depth, source: ResolvedDepth["source"] = "exams", reason?: string): ResolvedDepth => ({ depth, source, from: "class", ...(reason ? { reason } : {}) });
const COND: ExamConditions = {
	aids: ["formula sheet", "calculator"],
	givenFormulas: ["Taylor series of e^x"],
	minutes: 90,
	showWork: true,
	format: { open: 0.9, mc: 0.1 },
	source: "exams",
	updatedAt: "2026-11-30T00:00:00.000Z",
};
const SOURCES = { cite: "Lecture 3 slides p. 4-7", lectures: [{ title: "Lecture 3: Limits", materials: [{ id: "mat_1", name: "L3.pdf" }] }] };

describe("a lesson's section by depth", () => {
	it("each depth renders its own rule, and only its own", () => {
		for (const d of DEPTHS) {
			const text = coursePromptSection("learn", "Calc", [sk("sk_a", { depth: at(d) })]);
			assert.ok(text.includes(LESSON_DEPTH_RULES[d]), d);
			for (const other of DEPTHS.filter((o) => o !== d)) assert.ok(!text.includes(LESSON_DEPTH_RULES[other]), `${d} without ${other}`);
			assert.match(text, /REQUIRED DEPTH \(recognize < recall < apply < derive\)/);
			assert.match(text, /fresh case at the skill's REQUIRED DEPTH/, "the final problem asks at the depth");
			assert.doesNotMatch(text, /takes the whole skill as its statement says/);
		}
	});

	it("the depth rules say what the spec asks", () => {
		assert.match(LESSON_DEPTH_RULES.derive, /full method/);
		assert.match(LESSON_DEPTH_RULES.apply, /cue[\s\S]*ONE worked example from the class's own material[\s\S]*learner solves one[\s\S]*prerequisites only as far as this problem needs/);
		assert.match(LESSON_DEPTH_RULES.recall, /memory hook[\s\S]*retrieval checks[\s\S]*does not require a derivation/);
		assert.match(LESSON_DEPTH_RULES.recognize, /tell it apart from its neighbours[\s\S]*at least one check[\s\S]*more when they wobble/);
	});

	it("every tool call a depth rule names is one the lesson's tools accept (CR1 review, finding 1)", () => {
		const levels = new Set((levelField as { anyOf: Array<{ const: string }> }).anyOf.map((l) => l.const));
		const named = (rule: string) => ({
			explainTypes: [...rule.matchAll(/`explain` with type "(\w+)"/g)].map((m) => m[1]!),
			levels: [...rule.matchAll(/at level "(\w+)"/g)].map((m) => m[1]!),
			tools: [...rule.matchAll(/`(\w+)`/g)].map((m) => m[1]!),
		});
		for (const d of DEPTHS) {
			const { explainTypes, levels: lv, tools } = named(LESSON_DEPTH_RULES[d]);
			// a lesson with checks ("all") and one with no learned prerequisite (no openers): what these rules run into
			for (const type of explainTypes) assert.equal(explainScopeProblem("all", type, undefined, []), null, `${d}: explain type ${type}`);
			for (const l of lv) assert.ok(levels.has(l), `${d}: level ${l}`);
			for (const t of tools) assert.ok(["quiz", "explain"].includes(t), `${d}: names ${t}`);
			// a multiple-choice lesson ("finalOnly"): `explain` takes no checks there, so a rule that checks also names `quiz`
			if (explainTypes.some((t) => explainScopeProblem("finalOnly", t, undefined, []) !== null)) assert.ok(tools.includes("quiz"), `${d}: offers quiz`);
		}
		assert.doesNotMatch(LESSON_CHECK_TOOLS, /type \\?"recall"/);
		assert.match(LESSON_DEPTH_RULES.recall, /Never type "recall" for them/);
	});

	it("no absolute bans that under-teach: what the exam does not require comes in when estimated or struggling (finding 6)", () => {
		for (const rule of [...Object.values(LESSON_DEPTH_RULES), ...Object.values(PRACTICE_DEPTH_RULES)]) {
			assert.doesNotMatch(rule, /Never ask them to compute|is not asked|No derivations|suits this|then one check/, rule.slice(0, 40));
		}
		for (const d of ["recognize", "recall", "apply"] as const) {
			assert.match(LESSON_DEPTH_RULES[d], /The exam does not require[\s\S]*when the depth is estimated or the learner struggles/, d);
			assert.match(PRACTICE_DEPTH_RULES[d], /The exam does not require[\s\S]*when the depth is estimated or the learner struggles/, d);
		}
		assert.match(PRACTICE_DEPTH_RULES.recognize, /in the exam's format mix/);
	});

	it("an estimated depth, or a struggle, leans deeper (owner rule)", () => {
		const est = coursePromptSection("learn", "Calc", [sk("sk_a", { depth: { depth: "apply", source: "estimated", from: "default" } })]);
		assert.match(est, /Apply \(estimated\)/);
		assert.match(est, /This depth is an estimate\. When a depth is estimated, or the learner struggles, lean deeper/);
		const exams = coursePromptSection("learn", "Calc", [sk("sk_a", { depth: at("recall", "exams", "Exam 2024 task 3 asks to state it") })]);
		assert.match(exams, /Recall \(from the class's exams: Exam 2024 task 3 asks to state it\)/);
		assert.doesNotMatch(exams, /This depth is an estimate/);
		assert.match(exams, /the learner struggles, lean deeper/);
		assert.match(exams, /Precedence: the class's teaching notes win/);
	});

	it("the target's conditions and format mix are listed", () => {
		const text = coursePromptSection("learn", "Calc", [sk("sk_a", { depth: at("apply") })], false, [], [], undefined, { conditions: COND, target: "Midterm 2" });
		assert.match(text, /EXAM CONDITIONS for "Midterm 2" \(from the class's exams\): aids allowed: formula sheet, calculator · printed on the exam: Taylor series of e\^x · 90 minutes · full marks need the working shown\./);
		assert.match(text, /A formula printed on the exam is never a recall item/);
		assert.match(text, /QUESTION FORMAT: "Midterm 2" is about 90% open response, 10% multiple choice \(from the class's exams\)/);
	});

	it("source pointers are listed with the rule to read them first, once per skill", () => {
		const text = coursePromptSection("learn", "Calc", [sk("sk_a", { depth: at("apply"), sources: SOURCES })]);
		assert.match(text, /SOURCES for SK_A: the skill map cites "Lecture 3 slides p\. 4-7" · lecture "Lecture 3: Limits" \(files: mat_1 "L3\.pdf"\)\./);
		assert.match(text, /When you have `material_read` \/ `material_search`: before your FIRST explanation or problem on a skill, read its pages: `material_read`[\s\S]*`lecture_note_search`[\s\S]*once per skill in this session/, "guarded like the none-variant (finding 9)");
		assert.match(text, /notation and the kind of task come from the class's files, not from memory/);
	});

	it("no depth, no conditions, no sources: still a sensible section (the old final problem, the default format, search the files)", () => {
		const text = coursePromptSection("learn", "Calc", [sk("sk_a")]);
		assert.match(text, /^<course>\n[\s\S]*\n<\/course>$/);
		assert.match(text, /takes the whole skill as its statement says/);
		assert.doesNotMatch(text, /REQUIRED DEPTH|EXAM CONDITIONS|undefined|NaN/);
		assert.match(text, /QUESTION FORMAT: the class's exams are about 85% open response, 15% multiple choice \(no exam format known yet: the default\)/);
		assert.match(text, /SOURCES: no pages are linked to this session's skills yet\. When you have `material_search`, search/);
		assert.doesNotMatch(text, /\n\n\n/, "no double blank lines");
	});

	it("an empty lesson (no skill) renders nothing extra", () => {
		const text = coursePromptSection("learn", "Calc", []);
		assert.doesNotMatch(text, /QUESTION FORMAT|SOURCES/);
	});
});

describe("practice, review and check by depth and format", () => {
	it("lists each skill's depth, only the rules for the depths used, and asks for the problem's depth", () => {
		const text = coursePromptSection("practice", "Calc", [sk("sk_a", { depth: at("recall", "learner", "only the definition") }), sk("sk_b", { depth: at("derive") })]);
		assert.match(text, /- \[sk_a\] SK_A: Recall \(the learner set it: only the definition\)/);
		assert.match(text, /- \[sk_b\] SK_B: Derive \(from the class's exams\)/);
		assert.ok(text.includes(PRACTICE_DEPTH_RULES.recall) && text.includes(PRACTICE_DEPTH_RULES.derive));
		assert.ok(!text.includes(PRACTICE_DEPTH_RULES.apply) && !text.includes(PRACTICE_DEPTH_RULES.recognize));
		assert.match(text, /on EVERY `problem` call the depth it asks each tagged skill at: one skill, `depth`[\s\S]*several skills, `depths` with each skill's id/);
		assert.match(text, /lean deeper: pose at the deeper of two plausible depths/);
	});

	it("the format follows the conditions: mostly open response when the exam is; mostly MC only when the exam is", () => {
		const open = coursePromptSection("review", "Calc", [sk("sk_a")], false, [], [], undefined, { conditions: COND });
		assert.match(open, /QUESTION FORMAT: ask like the class's exams do\. Its exams are about 90% open response, 10% multiple choice/);
		assert.match(open, /about 90% open-response problems written out the way the exam writes them, about 10% multiple-choice items/);
		const mc = coursePromptSection("practice", "Calc", [sk("sk_a")], false, [], [], undefined, { conditions: { ...COND, format: { open: 0.2, mc: 0.8 } } });
		assert.match(mc, /about 80% multiple-choice items built the way the exam's are[\s\S]*about 20% open-response problems/);
		const none = coursePromptSection("check", "Calc", [sk("sk_a")]);
		assert.match(none, /about 85% open response, 15% multiple choice \(no exam format known yet: the default\)/);
		assert.match(none, /Pose mainly open-response problems/);
	});

	it("sources: every skill gets a line once any has a pointer", () => {
		const text = coursePromptSection("practice", "Calc", [sk("sk_a"), sk("sk_b", { sources: { cite: "Notes ch. 2" } })]);
		assert.match(text, /SOURCES: where the class's files teach each skill\.\n- \[sk_a\] SK_A: no pages linked yet: search the class's files for it \(`material_search`\)\n- \[sk_b\] SK_B: the skill map cites "Notes ch\. 2"/);
	});

	it("the tagging law, missed block and vocabulary still render around it", () => {
		const text = coursePromptSection("practice", "Calc", [sk("sk_a", { depth: at("apply") })], false, [{ statement: "Old", skillNames: ["SK_A"], how: "gave up", date: "2026-11-01" }], [], "VOCAB");
		assert.match(text, /`skills` field MUST name them[\s\S]*REQUIRED DEPTH[\s\S]*MISSED EARLIER[\s\S]*VOCAB/);
	});

	it("placement and Ask get none of it", () => {
		for (const mode of ["placement", "ask"] as const) {
			const text = coursePromptSection(mode, "Calc", [sk("sk_a", { depth: at("apply"), sources: SOURCES })], false, [], [], undefined, { conditions: COND });
			assert.doesNotMatch(text, /REQUIRED DEPTH|QUESTION FORMAT|SOURCES|EXAM CONDITIONS/, mode);
		}
	});
});

describe("the pieces", () => {
	it("depthTag names the source", () => {
		assert.equal(depthTag({ depth: "apply", source: "estimated", from: "default" }), "Apply (estimated)");
		assert.equal(depthTag({ depth: "derive", source: "learner", from: "assessment", reason: "we must  derive it" }), "Derive (the learner set it: we must derive it)");
	});

	it("conditions are read defensively (a raw record from another build never crashes or prints junk)", () => {
		const junk = { aids: "calculator", givenFormulas: [3, " ", "E = mc^2"], minutes: "90", showWork: "yes", format: { open: "x", mc: NaN }, source: "exams", updatedAt: "t" } as unknown as ExamConditions;
		assert.equal(conditionsText(junk), "printed on the exam: E = mc^2");
		const lines = conditionsBlock("practice", junk).join("\n");
		assert.match(lines, /no exam format known yet: the default/);
		assert.doesNotMatch(lines, /NaN|undefined|\[object/);
		assert.equal(formatMixText({ open: 0, mc: 0 }), "about 85% open response, 15% multiple choice");
		assert.equal(formatMixText({ open: 0.5, mc: 0.25, other: 0.25 }), "about 50% open response, 25% multiple choice, 25% other formats");
		assert.equal(conditionsText({ source: "learner", updatedAt: "t", showWork: false }), "the answer alone is marked");
	});

	it("format shares are normalized, never clamped one by one (finding 10)", () => {
		assert.equal(formatMixText({ open: 80, mc: 20 }), "about 80% open response, 20% multiple choice");
		assert.equal(formatMixText({ open: 0.7, mc: 0.7 }), "about 50% open response, 50% multiple choice");
		const lines = conditionsBlock("practice", { ...COND, format: { open: 20, mc: 80 } }).join("\n");
		assert.match(lines, /about 20% open response, 80% multiple choice/);
		assert.match(lines, /about 80% multiple-choice items/);
	});

	it("sourcesText with nothing says to search", () => {
		assert.match(sourcesText(undefined), /no pages linked yet/);
		assert.equal(sourcesText({ lectures: [{ title: "Week 2", materials: [] }] }), 'lecture "Week 2" (no files linked)');
	});

	it("skillSourcesOf reads the skill map's cites and the lectures a skill is placed in, with their files", () => {
		const course = {
			skillCites: { sk_a: "Lecture 3 slides p. 4-7", sk_x: "  " },
			lectures: [
				{ id: "lc_1", n: 3, title: "Limits", topics: "", materialIds: ["mat_1", "mat_gone"], skillIds: ["sk_a", "sk_b"], source: "manual", updatedAt: "2026-11-01T00:00:00.000Z" },
				{ id: "lc_2", title: "Week 5 review", topics: "", materialIds: [], skillIds: ["sk_b"], source: "manual", updatedAt: "2026-11-01T00:00:00.000Z" },
			],
		};
		const files = [{ id: "mat_1", name: "L3.pdf", addedAt: "2026-11-01T00:00:00.000Z" }];
		const map = skillSourcesOf(course, files, ["sk_a", "sk_b", "sk_c", "sk_x"]);
		assert.deepEqual(map.get("sk_a"), { cite: "Lecture 3 slides p. 4-7", lectures: [{ title: "3: Limits", materials: [{ id: "mat_1", name: "L3.pdf" }] }] });
		assert.deepEqual(map.get("sk_b")?.lectures?.map((l) => l.title), ["3: Limits", "Week 5 review"]);
		assert.equal(map.has("sk_c"), false, "nothing linked: left out");
		assert.equal(map.has("sk_x"), false, "a blank cite is no cite");
	});

	it("the exam difficulty points at the conditions, not only at past exams in the sources", () => {
		const exam = difficultySection("exam");
		assert.match(exam, /exam conditions and question format the course section names/);
		assert.doesNotMatch(exam, /when the sources hold any/);
	});
});
