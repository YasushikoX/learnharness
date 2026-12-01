/**
 * Class redesign phase 1, stream S3: a class session's per-turn course section (server/courses.ts courseForTurn) lists
 * where the class's files teach each skill (the skill map's cite, the lecture it is placed in and its files) and the
 * class's exam conditions. Deterministic: LH_DATA_DIR isolates; no model.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-depth-prompts-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { courseStore } = await import("../src/store/courses.ts");
const { materialStore } = await import("../src/store/materials.ts");
const courses = await import("../src/server/courses.ts");

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

describe("courseForTurn: sources and conditions", () => {
	it("a lesson's section names the cited pages, the lecture's files and the class's conditions", () => {
		const course = courseStore.createCourse("Calc");
		courseStore.updateCourse(course.id, {
			status: "draft",
			draft: {
				createdAt: "t",
				summary: "s",
				skills: [
					{ key: "s1", name: "Limits", statement: "Compute a limit", requires: [], restsOn: [] },
					{ key: "s2", name: "Derivative", statement: "Differentiate", requires: [], restsOn: [] },
				],
			},
		});
		const approved = courses.approveCourse(course.id);
		assert.ok(approved.ok);
		const [a, b] = approved.value.skills as [string, string];
		const file = materialStore.add(course.id, { kind: "text", name: "Lecture notes 3.md", ext: ".md", bytes: new TextEncoder().encode("# Limits\n") });
		courseStore.updateCourse(course.id, {
			skillCites: { [a]: "Lecture 3 slides p. 4-7" },
			lectures: [{ id: "lc_1", n: 3, title: "Limits", topics: "", materialIds: [file.id], skillIds: [a], source: "manual", updatedAt: "2026-11-01T00:00:00.000Z" }],
			examConditions: { aids: ["formula sheet"], minutes: 90, format: { open: 0.9, mc: 0.1 }, source: "exams", updatedAt: "2026-11-30T00:00:00.000Z" },
		});
		const started = courses.createCourseSession(course.id, "learn", a);
		assert.ok(started.ok, started.ok ? "" : started.error);
		const section = courses.courseForTurn(started.value.id)!.section;
		assert.match(section, new RegExp(`SOURCES for Limits: the skill map cites "Lecture 3 slides p\\. 4-7" · lecture "3: Limits" \\(files: ${file.id} "Lecture notes 3\\.md"\\)\\.`));
		assert.match(section, /EXAM CONDITIONS for the class's exams \(from the class's exams\): aids allowed: formula sheet · 90 minutes\./);
		assert.match(section, /QUESTION FORMAT: the class's exams are about 90% open response, 10% multiple choice/);
		assert.match(section, /When you have `material_read` \/ `material_search`: before your FIRST explanation or problem on a skill, read its pages/);

		// a skill with nothing linked: the rule to search the files
		const other = courses.createCourseSession(course.id, "learn", b);
		assert.ok(other.ok);
		assert.match(courses.courseForTurn(other.value.id)!.section, /SOURCES: no pages are linked to this session's skills yet/);
	});

	it("practice on an unlearned skill lists its sources, its depth and the target assessment's conditions (not the class's)", () => {
		const course = courseStore.createCourse("Stats");
		courseStore.updateCourse(course.id, {
			status: "draft",
			draft: { createdAt: "t", summary: "s", skills: [{ key: "s1", name: "Variance", statement: "Compute a variance", requires: [], restsOn: [] }] },
		});
		const approved = courses.approveCourse(course.id);
		assert.ok(approved.ok);
		const [a] = approved.value.skills as [string];
		const file = materialStore.add(course.id, { kind: "text", name: "Lecture 2.md", ext: ".md", bytes: new TextEncoder().encode("# Variance\n") });
		const soon = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
		const at = "2026-11-30T00:00:00.000Z";
		courseStore.updateCourse(course.id, {
			skillCites: { [a]: "Lecture 2 p. 3" },
			lectures: [{ id: "lc_2", n: 2, title: "Spread", topics: "", materialIds: [file.id], skillIds: [a], source: "manual", updatedAt: at }],
			skillDepths: { [a]: { depth: "apply", source: "exams", updatedAt: at } },
			examConditions: { aids: ["calculator"], format: { open: 0.9, mc: 0.1 }, source: "exams", updatedAt: at },
			assessments: [{
				id: "as_mid", kind: "midterm", title: "Midterm 2", date: soon, topics: "", skillIds: [a], source: "manual", updatedAt: at,
				skillDepths: { [a]: { depth: "recall", source: "learner", reason: "only the definition", updatedAt: at } },
				conditions: { aids: ["formula sheet"], minutes: 45, format: { open: 0.2, mc: 0.8 }, source: "exams", updatedAt: at },
			}],
		});
		// stream S1 removed the 409 for practice on a skill not learned yet
		const started = courses.createCourseSession(course.id, "practice", a);
		assert.ok(started.ok, started.ok ? "" : started.error);
		const section = courses.courseForTurn(started.value.id)!.section;
		assert.match(section, new RegExp(`- \\[${a}\\] Variance: the skill map cites "Lecture 2 p\\. 3" · lecture "2: Spread" \\(files: ${file.id} "Lecture 2\\.md"\\)`));
		assert.match(section, new RegExp(`- \\[${a}\\] Variance: Recall \\(the learner set it: only the definition\\)`));
		assert.match(section, /on EVERY `problem` call the depth it asks each tagged skill at/);
		assert.match(section, /EXAM CONDITIONS for "Midterm 2" \(from the class's exams\): aids allowed: formula sheet · 45 minutes\./);
		assert.match(section, /"Midterm 2" is about 20% open response, 80% multiple choice/);
		assert.doesNotMatch(section, /calculator/);
	});
});
