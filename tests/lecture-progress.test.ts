/**
 * Lectures first (owner, 2026-12-11; core/lecture-progress.ts): the topic status rule, the lecture timeline (topics in
 * lecture order, sessions filed under their lecture), what to study next (lecture order, or the test's heaviest gaps
 * first within EXAM_MODE_DAYS of it), the practice order's weight bias, and Next up's steering. Pure; no model.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	EXAM_MODE_DAYS,
	examModeOf,
	lectureLabel,
	lectureOfSession,
	lecturePracticeTopics,
	lectureProgress,
	studyFocus,
	topicStatus,
	walkTopics,
	weightedPracticeOrder,
	type LectureProgressInput,
	type TopicInput,
} from "../src/core/lecture-progress.ts";
import { orderNextUp } from "../src/core/exam-plan.ts";
import type { LectureView } from "../src/core/lectures.ts";
import type { Assessment } from "../src/core/assessments.ts";

const lec = (o: Partial<LectureView> & { id: string }): LectureView => ({ title: o.id, topics: "", materialIds: [], skillIds: [], source: "manual", updatedAt: "2026-11-01T00:00:00.000Z", ...o });

/** A seeded random (mulberry32): the same order every run. */
function seeded(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("topicStatus", () => {
	const learned = { learned: true, needsReview: false };
	it("got: learned, at the needed depth, nothing doubtful; unknown need = learned is enough", () => {
		assert.equal(topicStatus({ ...learned, depthShown: "apply" }, "apply"), "got");
		assert.equal(topicStatus({ ...learned, depthShown: "derive" }, "apply"), "got", "deeper than needed is got");
		assert.equal(topicStatus(learned), "got", "no depth needed: learned is enough");
	});
	it("shaky: learned but below the depth, due, fading, said unsure / don't get, or an open miss", () => {
		assert.equal(topicStatus({ ...learned, depthShown: "recall" }, "apply"), "shaky");
		assert.equal(topicStatus(learned, "apply"), "shaky", "no depth shown yet, a depth needed");
		assert.equal(topicStatus({ ...learned, needsReview: true }), "shaky");
		assert.equal(topicStatus({ ...learned, fading: true }), "shaky");
		assert.equal(topicStatus({ ...learned, selfReport: "dont_know" }), "shaky");
		assert.equal(topicStatus({ ...learned, selfReport: "shaky" }), "shaky");
		assert.equal(topicStatus({ ...learned, selfReport: "know" }), "got");
		assert.equal(topicStatus({ ...learned, openMiss: true }), "shaky");
	});
	it("not yet: never learned; shown once without a learned state is shaky", () => {
		assert.equal(topicStatus({ learned: false, needsReview: false }), "not_yet");
		assert.equal(topicStatus({ learned: false, needsReview: false, selfReport: "dont_know" }), "not_yet");
		assert.equal(topicStatus({ learned: false, needsReview: false, depthShown: "recognize" }, "apply"), "shaky");
	});
});

const topic = (id: string, o: Partial<TopicInput> = {}): TopicInput => ({ id, name: id.toUpperCase(), learned: false, needsReview: false, ...o });

function course7(): LectureProgressInput {
	return {
		lectures: [
			lec({ id: "l1", n: 1, title: "Lecture 1: Vectors", date: "2026-11-02", skillIds: ["a", "b"], materialIds: ["m1"] }),
			lec({ id: "l2", n: 2, title: "Matrices", date: "2026-11-09", skillIds: ["c", "d"] }),
			lec({ id: "l3", n: 3, title: "Eigenvalues", date: "2026-11-16", skillIds: ["e", "c"] }),
			lec({ id: "l4", title: "Guest lecture", date: "2026-11-20", topics: "  applications  " }),
		],
		position: { lectureId: "l2", how: "dated" },
		topics: [
			topic("a", { learned: true, weight: 1 }),
			topic("b", { learned: true, needsReview: true, weight: 3 }),
			topic("c", { weight: 2 }),
			topic("d", { weight: 0 }),
			topic("e", { weight: 3, skipped: true }),
			topic("x", { weight: 3 }),
		],
		classHasWeights: true,
		sessions: [
			{ id: "s1", title: "Learn: A", mode: "learn", updatedAt: "2026-11-03T10:00:00.000Z", finished: true, skillIds: ["a"] },
			{ id: "s2", title: "Lecture 2: Matrices", mode: "learn", updatedAt: "2026-11-10T10:00:00.000Z", lectureId: "l2", lectureWalk: true, skillIds: ["c", "d"] },
			{ id: "s3", title: "Practice: C", mode: "practice", updatedAt: "2026-11-11T10:00:00.000Z", skillIds: ["c"] },
			{ id: "s4", title: "Placement", mode: "placement", updatedAt: "2026-11-01T10:00:00.000Z", skillIds: ["a", "b", "c"] },
			{ id: "s5", title: "Gone lecture", mode: "practice", updatedAt: "2026-11-12T10:00:00.000Z", lectureId: "l_gone", skillIds: ["x"] },
			{ id: "s6", title: "Learn: C again", mode: "learn", updatedAt: "2026-11-13T10:00:00.000Z", lectureId: "l3", skillIds: ["c"] },
		],
	};
}

describe("lectureProgress", () => {
	it("lectures in timeline order, topics in lecture order, class position, counts and the heaviest tier", () => {
		const p = lectureProgress(course7());
		assert.deepEqual(p.lectures.map((l) => [l.lectureId, l.label, l.classAt, l.classCovered]), [
			["l1", "Lecture 1", false, true],
			["l2", "Lecture 2", true, true],
			["l3", "Lecture 3", false, false],
			["l4", "2026-11-20", false, false],
		]);
		const [l1, l2, l3, l4] = p.lectures as [typeof p.lectures[0], typeof p.lectures[0], typeof p.lectures[0], typeof p.lectures[0]];
		assert.deepEqual(l1.topics.map((t) => [t.skillId, t.status, t.tier]), [["a", "got", "light"], ["b", "shaky", "heavy"]]);
		assert.deepEqual(l1.counts, { got: 1, shaky: 1, notYet: 0, total: 2 });
		assert.equal(l1.tier, "heavy", "the heaviest topic's tier");
		assert.deepEqual(l2.topics.map((t) => [t.skillId, t.tier]), [["c", "medium"], ["d", "not_examined"]]);
		assert.equal(l2.tier, "medium");
		// a skipped topic is listed, marked, and left out of the counts and the tier
		assert.deepEqual(l3.topics.map((t) => [t.skillId, t.skipped ?? false]), [["e", true], ["c", false]], "lecture order, not the class's");
		assert.deepEqual(l3.counts, { got: 0, shaky: 0, notYet: 1, total: 1 });
		assert.equal(l3.tier, "medium", "the skipped heavy topic does not count");
		assert.deepEqual([l4.topics, l4.tier, l4.topicsText], [[], "unweighed", "applications"]);
		assert.deepEqual(p.other.topics.map((t) => t.skillId), ["x"], "x is in no lecture");
	});

	it("files sessions under their lecture, else their first skill's earliest lecture, else Other; newest first", () => {
		const p = lectureProgress(course7());
		const filed = Object.fromEntries(p.lectures.map((l) => [l.lectureId, l.sessions!.map((s) => s.id)]));
		assert.deepEqual(filed, { l1: ["s1"], l2: ["s3", "s2"], l3: ["s6"], l4: [] });
		assert.deepEqual(p.other.sessions!.map((s) => s.id), ["s5", "s4"], "a gone lecture's session (skill x is in no lecture) and the placement test");
		const walk = p.lectures[1]!.sessions!.find((s) => s.id === "s2")!;
		assert.deepEqual([walk.walk, walk.skillIds], [true, ["c", "d"]]);
		// c is taught in l2 and l3: the earliest wins
		assert.equal(lectureOfSession({ mode: "practice", skillIds: ["c"] }, new Set(["l2", "l3"]), new Map([["c", ["l2", "l3"]]])), "l2");
		assert.equal(lectureOfSession({ mode: "ask", lectureId: undefined, skillIds: [] }, new Set(), new Map()), undefined);
	});

	it("an unweighed class: no tier on anything", () => {
		const input = course7();
		const p = lectureProgress({ ...input, classHasWeights: false, topics: input.topics.map(({ weight: _w, ...t }) => t) });
		assert.ok(p.lectures.every((l) => l.tier === "unweighed" && l.topics.every((t) => t.tier === "unweighed")));
	});

	it("labels: the title's own word, else Lecture n, else the date, else the title; walk and practice picks", () => {
		assert.equal(lectureLabel({ n: 4, title: "Forelesning 4: Egenverdier" }), "Forelesning 4");
		assert.equal(lectureLabel({ n: 5, title: "Diagonalization" }), "Lecture 5");
		assert.equal(lectureLabel({ title: "Guest", date: "2026-11-20" }), "2026-11-20");
		assert.equal(lectureLabel({ title: "Guest" }), "Guest");
		const p = lectureProgress(course7());
		assert.deepEqual(walkTopics(p.lectures[0]!), ["b"], "got topics are left out of a walk");
		assert.deepEqual(walkTopics(p.lectures[2]!), ["c"], "skipped topics too");
		assert.deepEqual(lecturePracticeTopics(p.lectures[0]!), ["a", "b"]);
		assert.deepEqual(lecturePracticeTopics(p.lectures[1]!), [], "nothing learned in lecture 2");
	});
});

describe("studyFocus", () => {
	const skills = [
		{ id: "a", learned: true, requires: [] },
		{ id: "b", learned: true, requires: [] },
		{ id: "c", learned: false, requires: ["a"] },
		{ id: "d", learned: false, requires: ["c"] },
		{ id: "e", learned: false, requires: [] },
		{ id: "x", learned: false, requires: [] },
	];
	const base = () => ({ progress: lectureProgress(course7()), classHasWeights: true, skills, startable: new Set(["c", "e", "x"]) });
	const mid = (o: { skillIds?: string[]; allSkills?: boolean } = {}): Pick<Assessment, "id" | "title" | "skillIds" | "allSkills"> & { date: string } => ({
		id: "as_mid",
		title: "Midterm",
		date: "2026-12-20",
		skillIds: o.skillIds ?? [],
		...(o.allSkills ? { allSkills: true as const } : {}),
	});

	it("lectures mode: Continue walks the first lecture with a topic not got; Heaviest gaps weight first, shaky before not yet", () => {
		const f = studyFocus(base());
		assert.equal(f.mode, "lectures");
		assert.deepEqual(f.continue, { kind: "lecture", lectureId: "l1", label: "Lecture 1", skillId: "b", action: "study", text: "Study Lecture 1: Vectors" });
		// b (3, shaky) and x (3, not yet, unplaced) tie on weight: shaky first; c (2); d is weight 0, e skipped: out
		assert.deepEqual(f.heaviestGaps.map((g) => [g.skillId, g.tier, g.status, g.lectureLabel ?? null, g.onNextTest]), [
			["b", "heavy", "shaky", "Lecture 1", false],
			["x", "heavy", "not_yet", null, false],
			["c", "medium", "not_yet", "Lecture 2", false],
		]);
		assert.equal(f.weighed, true);
	});

	it("exam mode at 14 days, not at 15; the test's gaps first and Continue on its top gap", () => {
		const at14 = studyFocus({ ...base(), next: mid({ skillIds: ["c", "x"] }), daysLeft: EXAM_MODE_DAYS });
		assert.deepEqual([at14.mode, at14.assessmentId, at14.assessmentTitle, at14.daysLeft], ["exam", "as_mid", "Midterm", 14]);
		assert.deepEqual(at14.heaviestGaps.map((g) => [g.skillId, g.onNextTest]), [["x", true], ["c", true], ["b", false]]);
		assert.deepEqual(at14.continue, { kind: "skill", skillId: "x", name: "X", action: "learn", tier: "heavy", text: "Learn X" });
		const at15 = studyFocus({ ...base(), next: mid({ skillIds: ["c", "x"] }), daysLeft: 15 });
		assert.equal(at15.mode, "lectures");
		assert.equal(at15.assessmentId, undefined);
		assert.equal(at15.unmappedTest, undefined);
	});

	it("exam mode starts a locked gap through its first startable prerequisite, with that skill's lecture", () => {
		const f = studyFocus({ ...base(), next: mid({ skillIds: ["d"] }), daysLeft: 3, startable: new Set(["c"]) });
		assert.equal(f.mode, "exam");
		assert.deepEqual(f.heaviestGaps.map((g) => g.skillId), ["b", "x", "c"], "d is weight 0: not examined, not a gap");
		// nothing on the test is an examined gap: Continue falls back to the lectures
		assert.deepEqual(f.continue, { kind: "lecture", lectureId: "l1", label: "Lecture 1", skillId: "b", action: "study", text: "Study Lecture 1: Vectors" });
		const g = studyFocus({ ...base(), next: mid({ allSkills: true }), daysLeft: 3, startable: new Set(["c"]) });
		assert.deepEqual(g.continue, { kind: "skill", skillId: "b", name: "B", lectureId: "l1", action: "practice", tier: "heavy", text: "Practice B" }, "a shaky top gap is itself (practice it)");
		const input = course7();
		input.topics = input.topics.map((t) => (t.id === "b" ? { ...t, needsReview: false } : t.id === "x" ? { ...t, weight: 1 } : t));
		const locked = studyFocus({ ...base(), progress: lectureProgress(input), next: mid({ skillIds: ["c", "x"] }), daysLeft: 3, skills: skills.map((s) => (s.id === "a" ? { ...s, learned: false } : s)), startable: new Set(["a", "e", "x"]) });
		assert.deepEqual(locked.continue, { kind: "skill", skillId: "a", name: "A", lectureId: "l1", action: "practice", tier: "light", text: "Practice A" }, "c (heaviest on the test) is locked behind a (a's own row says shaky here: practise it)");
	});

	it("an unmapped test near: stays in lectures mode and says why", () => {
		const f = studyFocus({ ...base(), next: mid(), daysLeft: 9 });
		assert.equal(f.mode, "lectures");
		assert.deepEqual(f.unmappedTest, { assessmentId: "as_mid", title: "Midterm", daysLeft: 9 });
		assert.deepEqual(examModeOf(mid(), 9), { unmapped: true });
		assert.equal(examModeOf(mid({ skillIds: ["c"] }), -1), null, "a past test");
	});

	it("an unweighed class: weighed false, every not-got topic is a gap (default weight), no tier labels", () => {
		const input = course7();
		const p = lectureProgress({ ...input, classHasWeights: false, topics: input.topics.map(({ weight: _w, ...t }) => t) });
		const f = studyFocus({ ...base(), progress: p, classHasWeights: false });
		assert.equal(f.weighed, false);
		assert.deepEqual(f.heaviestGaps.map((g) => [g.skillId, g.tier]), [["b", "unweighed"], ["c", "unweighed"], ["d", "unweighed"], ["x", "unweighed"]]);
	});

	it("nothing left: Continue is null", () => {
		const input = course7();
		input.topics = input.topics.map((t) => ({ ...t, learned: true, needsReview: false }));
		assert.equal(studyFocus({ ...base(), progress: lectureProgress(input) }).continue, null);
	});
});

describe("weightedPracticeOrder", () => {
	const tiers: Record<string, "heavy" | "medium" | "light"> = { h1: "heavy", h2: "heavy", h3: "heavy", m1: "medium", m2: "medium", l1: "light", l2: "light" };
	const tierOf = (id: string) => tiers[id] ?? "light";

	it("every skill once; heavy first and most often early; deterministic with a seed", () => {
		const ids = Object.keys(tiers);
		const a = weightedPracticeOrder(ids, tierOf, () => "got", seeded(7));
		const b = weightedPracticeOrder(ids, tierOf, () => "got", seeded(7));
		assert.deepEqual(a, b, "the same seed, the same order");
		assert.deepEqual([...a].sort(), [...ids].sort(), "nothing dropped, nothing doubled");
		assert.equal(tierOf(a[0]!), "heavy", "a heavy skill leads");
		const firstHalf = a.slice(0, 4).map(tierOf);
		assert.ok(firstHalf.filter((t) => t === "heavy").length >= 2, `heavy skills dominate the front: ${firstHalf}`);
		assert.notEqual(tierOf(a[1]!), "heavy", "but it interleaves");
		assert.equal(tierOf(a.at(-1)!), "light");
	});

	it("shaky leads its tier; one tier (or an unweighed class) is a plain shuffle with shaky first", () => {
		const order = weightedPracticeOrder(["h1", "h2", "h3"], tierOf, (id) => (id === "h3" ? "shaky" : "got"), seeded(1));
		assert.equal(order[0], "h3");
		const plain = weightedPracticeOrder(["p", "q", "r"], () => "unweighed", (id) => (id === "r" ? "shaky" : "got"), seeded(3));
		assert.equal(plain[0], "r");
		assert.equal(plain.length, 3);
	});
});

describe("orderNextUp steering", () => {
	const p = new Map<string, 0 | 1 | 2 | 3>([["a", 1], ["b", 3], ["c", 1], ["d", 2], ["z", 0]]);
	const ids = ["a", "b", "c", "d", "z"];
	const rank = new Map([["c", 0], ["a", 0], ["d", 1], ["b", 2]]);

	it("lectures mode: lecture order, priority breaks ties within a lecture; not examined kept apart", () => {
		const out = orderNextUp(ids, p, { steer: { mode: "lectures", lectureRank: rank } });
		assert.deepEqual(out, { nextUp: ["a", "c", "d", "b"], notExamined: ["z"] });
		const heavier = orderNextUp(ids, new Map([...p, ["c", 2]]), { steer: { mode: "lectures", lectureRank: rank } });
		assert.deepEqual(heavier.nextUp.slice(0, 2), ["c", "a"], "the heavier of one lecture's topics first");
	});

	it("exam mode: the test's gaps heaviest first, then the rest in lecture order; the test's skill is never 'not examined'", () => {
		const out = orderNextUp(ids, p, { focus: new Set(["z"]), steer: { mode: "exam", lectureRank: rank, scope: new Set(["b", "z"]), gapWeight: new Map([["b", 3], ["z", 0]]) } });
		assert.deepEqual(out, { nextUp: ["b", "z", "a", "c", "d"], notExamined: [] });
	});

	it("no steer: exactly the old order", () => {
		assert.deepEqual(orderNextUp(["a", "b", "c", "d"], p).nextUp, ["b", "d", "a", "c"]);
	});
});
