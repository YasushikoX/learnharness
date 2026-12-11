/**
 * Lectures first (2026-12-11): the class page's lecture timeline, Heaviest gaps, Continue block and the shared weight chip
 * (components/lecture-timeline.tsx, components/weight-chip.tsx), against the screenshot kit's fixture (a class with seven
 * lectures, weights and a midterm; scripts/ui-shots/lectures-first-fixture.mjs). Pure helpers by value, the components by
 * their server render. Deterministic: no server, no model.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { LecturesProgressView, StudyFocusView } from "../src/core/lecture-progress.ts";

const T = await import("../components/lecture-timeline.tsx");
const { WeightChip, tierText } = await import("../components/weight-chip.tsx");
const { lecturesFirstView } = await import("../scripts/ui-shots/lectures-first-fixture.mjs");
const { WEIGHT_TIER_LABELS, weightTier } = await import("../src/core/lecture-progress.ts");

const DAY = Date.parse("2026-12-11T00:00:00Z");
const skillIds = ["sk_atp", "sk_redox", "sk_glycolysis", "sk_citric", "sk_gradient", "sk_ferment", "sk_light", "sk_calvin"];
/** The slice of the course view the fixture patches. */
const baseView = () => ({
	skills: skillIds.map((id) => ({ id, name: `Name of ${id}`, weight: 1 })),
	sessions: ["s_a", "s_b", "s_c", "s_d", "s_e", "s_f"].map((id, i) => ({ id, title: `Session ${id}`, mode: "learn", updatedAt: new Date(DAY - (i + 1) * 3_600_000).toISOString() })),
	standing: { position: { lectureId: "lc_ui_4" } },
	plan: { skillsLeft: 5, reviewDue: 0, reviewBatch: 0, lessons: [] },
	known: [],
	course: { id: "c1" },
});
const patched = (variant: "exam" | "lectures" | "unweighed") => lecturesFirstView(baseView(), variant, DAY) as { lecturesProgress: LecturesProgressView; studyFocus: StudyFocusView; sessions: Array<{ id: string; lectureId?: string }> };
const noActions = { busy: false, topic: () => {}, studyLecture: () => {}, practiceLecture: () => {} };
const none = new Set<string>();

describe("lecture timeline helpers", () => {
	it("labels the counts and the breakdown", () => {
		assert.equal(T.countsLabel({ got: 3, shaky: 1, notYet: 1, total: 5 }), "3/5 got · 1 shaky");
		assert.equal(T.countsLabel({ got: 0, shaky: 0, notYet: 2, total: 2 }), "0/2 got", "untouched topics read differently from shaky ones");
		assert.equal(T.countsLabel({ got: 0, shaky: 0, notYet: 0, total: 0 }), "No topics yet");
		assert.equal(T.countsBreakdown({ got: 3, shaky: 1, notYet: 1, total: 5 }), "3 got · 1 shaky · 1 not yet");
		assert.equal(T.countsBreakdown({ got: 2, shaky: 0, notYet: 0, total: 2 }), "2 got");
	});

	it("names a lecture once, whether or not the stored title repeats the label", () => {
		assert.equal(T.lectureName({ label: "Lecture 5", title: "Diagonalization" }), "Lecture 5: Diagonalization");
		assert.equal(T.lectureName({ label: "Lecture 5", title: "Lecture 5: Diagonalization" }), "Lecture 5: Diagonalization");
		assert.equal(T.lectureName({ label: "Wed 4 Nov", title: "Lecture 5: Diagonalization" }), "Lecture 5: Diagonalization");
		assert.equal(T.lectureName({ label: "L5", title: "" }), "L5");
	});

	it("words the depth a topic needs and has shown", () => {
		assert.equal(T.depthLine({ depthNeeded: "derive", depthShown: "apply" }), "needs Derive · shown Apply");
		assert.equal(T.depthLine({ depthNeeded: "recall" }), "needs Recall");
		assert.equal(T.depthLine({}), null);
	});

	it("builds the session request for a lecture start (contract fields lectureId and lectureWalk)", () => {
		assert.deepEqual(T.lectureSessionBody("learn", { lectureId: "lc_5", lectureWalk: true }), { mode: "learn", lectureId: "lc_5", lectureWalk: true });
		assert.deepEqual(T.lectureSessionBody("learn", { skillId: "sk_a", lectureId: "lc_5" }, "thorough"), { mode: "learn", skillId: "sk_a", lectureId: "lc_5", pace: "thorough" });
		assert.deepEqual(T.lectureSessionBody("practice", { lectureId: "lc_5", skillIds: ["sk_a", "sk_b"] }), { mode: "practice", skillIds: ["sk_a", "sk_b"], lectureId: "lc_5" });
		// nothing extra is sent for a plain start
		assert.deepEqual(T.lectureSessionBody("learn", { skillId: "sk_a" }), { mode: "learn", skillId: "sk_a" });
		assert.deepEqual(T.lectureSessionBody("practice", { skillIds: [] }), { mode: "practice" });
	});

	it("the mode line and the Continue words follow the study focus", () => {
		const exam = patched("exam").studyFocus;
		assert.equal(T.modeLine(exam), "Midterm in 9 days: heaviest gaps first");
		assert.equal(T.modeLine({ mode: "exam", assessmentTitle: "Quiz 3", daysLeft: 1, weighed: true }), "Quiz 3 tomorrow: heaviest gaps first");
		assert.equal(T.modeLine({ mode: "exam", assessmentTitle: "Quiz 3", daysLeft: 0, weighed: true }), "Quiz 3 today: heaviest gaps first");
		const lectures = patched("lectures");
		assert.equal(T.modeLine(lectures.studyFocus), "Following the lectures");
		assert.deepEqual(T.continueTitle(exam, patched("exam").lecturesProgress.lectures), { text: "Relearn Name of sk_glycolysis", tier: "heavy" });
		assert.deepEqual(T.continueTitle(lectures.studyFocus, lectures.lecturesProgress.lectures), { text: "Study Lecture 2: Glycolysis" });
		assert.equal(T.continueTitle({ ...lectures.studyFocus, continue: null }, []), null);
	});

	it("opens the lecture the class is at, else the one Continue names, else the first unfinished", () => {
		const { lecturesProgress, studyFocus } = patched("lectures");
		assert.equal(T.defaultOpenLecture(lecturesProgress, studyFocus), "lc_ui_4");
		const noPosition: LecturesProgressView = { ...lecturesProgress, lectures: lecturesProgress.lectures.map((l) => ({ ...l, classAt: false })) };
		assert.equal(T.defaultOpenLecture(noPosition, studyFocus), "lc_ui_2");
		assert.equal(T.defaultOpenLecture(noPosition, undefined), "lc_ui_2");
		assert.equal(T.defaultOpenLecture({ lectures: [], other: { topics: [], sessions: [] } }, undefined), undefined);
	});

	it("walk and practice buttons: disabled with a reason when they cannot work, skipped topics left out", () => {
		const lectures = patched("lectures").lecturesProgress.lectures;
		const [l1, l2, l3, l5] = [lectures[0]!, lectures[1]!, lectures[2]!, lectures[4]!];
		// every topic got: no walk, a plain sentence why
		assert.deepEqual(T.walkState(l1), { enabled: false, reason: "Everything in Lecture 1 is done: practice or review it instead." });
		assert.equal(T.walkState(l2).enabled, true);
		// a skipped topic is not a gap of the walk
		assert.equal(T.walkState(l2, new Set(["sk_glycolysis"])).enabled, false);
		// practice: learned (got or shaky) topics only
		assert.deepEqual(T.practiceState(l3), { enabled: true, skillIds: ["sk_ferment", "sk_citric"] });
		assert.deepEqual(T.practiceState(l5), { enabled: false, skillIds: [], reason: "Learn something in this lecture first." });
		// a lecture with no placed topics cannot be walked
		const l7 = patched("lectures").lecturesProgress.lectures[6]!;
		assert.equal(T.walkState(l7).enabled, false);
		assert.match(T.walkState(l7).reason ?? "", /No topics/);
	});

	it("finds the walk to resume: the newest unfinished one on the lecture", () => {
		const l3 = patched("lectures").lecturesProgress.lectures[2]!;
		assert.equal(T.resumableWalk(l3.sessions)?.id, "s_a");
		assert.equal(T.resumableWalk([{ ...l3.sessions![0]!, finished: true }]), undefined);
		assert.equal(T.resumableWalk([]), undefined);
	});

	it("the timeline's collapsed rows start two lectures before the current one and keep opened ones", () => {
		const lectures = Array.from({ length: 20 }, (_, i) => ({ lectureId: `l${i + 1}` }) as LecturesProgressView["lectures"][number]);
		const rows = T.timelineRows(lectures, "l10", new Set(["l1"]));
		assert.equal(rows.items.length, 20);
		assert.deepEqual(rows.preview.map((l) => l.lectureId), ["l1", "l8", "l9", "l10", "l11", "l12", "l13", "l14", "l15"]);
		// a short list shows whole
		const few = T.timelineRows(lectures.slice(0, 7), "l3", new Set());
		assert.equal(few.preview.length, 7);
	});

	it("the Recent strip is the last three sessions", () => {
		assert.deepEqual(T.recentStrip(baseView().sessions as never).map((s) => s.id), ["s_a", "s_b", "s_c"]);
	});
});

describe("the fixture follows the contract", () => {
	it("exam mode: heaviest gaps first for the test's scope; lectures mode: by weight then lecture order", () => {
		const exam = patched("exam").studyFocus;
		assert.equal(exam.mode, "exam");
		assert.equal(exam.daysLeft, 9);
		assert.deepEqual(exam.heaviestGaps.map((g) => g.skillId), ["sk_glycolysis", "sk_gradient", "sk_light", "sk_citric", "sk_calvin"]);
		assert.ok(exam.heaviestGaps.length <= 5);
		assert.deepEqual(exam.heaviestGaps.map((g) => g.onNextTest), [true, true, true, true, false]);
		const lectures = patched("lectures").studyFocus;
		assert.equal(lectures.mode, "lectures");
		assert.equal(lectures.continue?.kind, "lecture");
	});

	it("a class with no weights has no tiers and no gaps", () => {
		const { lecturesProgress, studyFocus } = patched("unweighed");
		assert.equal(studyFocus.weighed, false);
		assert.deepEqual(studyFocus.heaviestGaps, []);
		for (const l of lecturesProgress.lectures) {
			assert.equal(l.tier, "unweighed");
			for (const t of l.topics) assert.equal(t.tier, "unweighed");
		}
	});

	it("files sessions under their lecture and keeps the rest as other sessions", () => {
		const { lecturesProgress, sessions } = patched("lectures");
		const walk = lecturesProgress.lectures[2]!.sessions![0]!;
		assert.equal(walk.walk, true);
		assert.equal(walk.finished, false);
		assert.deepEqual(lecturesProgress.other.sessions!.map((s) => s.id), ["s_f"]);
		assert.equal(sessions.find((s) => s.id === "s_a")?.lectureId, "lc_ui_3");
	});
});

describe("the weight chip", () => {
	it("says the words, once, and nothing without weights", () => {
		assert.equal(tierText("heavy"), WEIGHT_TIER_LABELS.heavy);
		assert.equal(tierText("unweighed"), "");
		assert.equal(tierText(undefined), "");
		assert.match(renderToStaticMarkup(<WeightChip tier="heavy" />), />Heavy on exam</);
		assert.match(renderToStaticMarkup(<WeightChip tier="medium" />), />Medium</);
		assert.match(renderToStaticMarkup(<WeightChip tier="light" />), />Light</);
		assert.equal(renderToStaticMarkup(<WeightChip tier="unweighed" />), "");
		assert.equal(renderToStaticMarkup(<WeightChip tier={undefined} />), "");
	});

	it("heavy is the accent, medium neutral, light muted", () => {
		assert.match(renderToStaticMarkup(<WeightChip tier="heavy" />), /--lh-accent/);
		assert.match(renderToStaticMarkup(<WeightChip tier="medium" />), /text-foreground/);
		assert.match(renderToStaticMarkup(<WeightChip tier="light" />), /text-muted-foreground/);
	});

	it("a weight reads as its tier (an unknown weight in a weighed class is light)", () => {
		assert.equal(weightTier(3, true), "heavy");
		assert.equal(weightTier(undefined, true), "light");
		assert.equal(weightTier(undefined, false), "unweighed");
	});
});

describe("the timeline components", () => {
	const html = (variant: "exam" | "lectures" | "unweighed", opts: { error?: string } = {}) => {
		const { lecturesProgress, studyFocus } = patched(variant);
		return renderToStaticMarkup(<T.LectureTimeline courseId="c1" view={lecturesProgress} focus={studyFocus} skipped={none} actions={noActions} error={opts.error ?? null} />);
	};

	it("lists the lectures with their counts and tier, the current one open to its topics and sessions", () => {
		const out = html("lectures");
		for (const n of [1, 2, 3, 4, 5, 6, 7]) assert.match(out, new RegExp(`data-testid="lecture-toggle-lc_ui_${n}"`));
		assert.match(out, /data-testid="lecture-counts-lc_ui_1"[^>]*>2\/2 got</);
		assert.match(out, /data-testid="lecture-counts-lc_ui_3"[^>]*>1\/2 got · 1 shaky</);
		assert.match(out, /data-testid="lecture-counts-lc_ui_7"[^>]*>No topics yet</);
		assert.match(out, /data-testid="lecture-tier-lc_ui_2"[^>]*data-tier="heavy"/);
		// the class is at Lecture 4: it is open, the others are not
		assert.match(out, /data-testid="lecture-lc_ui_4" data-open="true"/);
		assert.match(out, /data-testid="lecture-lc_ui_1" data-open="false"/);
		assert.match(out, /data-testid="topic-lc_ui_4-sk_gradient" data-status="shaky"/);
		assert.match(out, /needs Derive · shown Apply/);
		assert.match(out, /data-testid="lecture-learn-sk_gradient"/);
		assert.match(out, /data-testid="lecture-practice-sk_gradient"/);
		assert.match(out, /data-testid="lecture-study-lc_ui_4"/);
		assert.match(out, /data-testid="lecture-practice-all-lc_ui_4"/);
		assert.match(out, /data-testid="lecture-session-s_b"/);
		// aria: the row's button owns the open state
		assert.match(out, /aria-expanded="true"[^>]*aria-controls="lecture-body-lc_ui_4"/);
	});

	it("Other sessions closes the list; the sessions are not repeated under a lecture", () => {
		const out = html("lectures");
		assert.match(out, /data-testid="lecture-other-sessions"/);
		assert.doesNotMatch(out, /data-testid="lecture-other-topics"/);
	});

	it("an unweighed class shows no weight chips at all", () => {
		assert.doesNotMatch(html("unweighed"), /data-tier=/);
	});

	it("shows a failed start where the button was", () => {
		assert.match(html("lectures", { error: "Everything in Lecture 5 is done: practice or review it instead." }), /data-testid="course-lectures-error"[^]*Everything in Lecture 5 is done/);
	});

	it("Heaviest gaps: rows with the tier, the lecture and Learn / Practice; the hint without weights", () => {
		const exam = patched("exam").studyFocus;
		const out = renderToStaticMarkup(<T.HeaviestGaps focus={exam} actions={noActions} skipped={none} />);
		// manager note 2: three rows, the rest behind "Show all" (the timeline stays in the first viewport)
		assert.equal((out.match(/data-testid="gap-sk_/g) ?? []).length, T.GAP_ROWS);
		assert.match(out, /Show all/);
		assert.match(out, /data-testid="gap-tier-sk_glycolysis"[^>]*data-tier="heavy"/);
		assert.match(out, /Lecture 2 · on Midterm/);
		assert.match(out, /data-testid="gap-learn-sk_glycolysis"/);
		assert.match(out, /data-testid="gap-practice-sk_glycolysis"/);
		// out of the test's scope: no "on Midterm" (a fourth row: past the three shown first)
		const all = renderToStaticMarkup(<T.HeaviestGaps focus={{ ...exam, heaviestGaps: exam.heaviestGaps.filter((g) => g.onNextTest === false) }} actions={noActions} skipped={none} />);
		assert.match(all, /data-testid="gap-sk_calvin"[^]*?Lecture 6</);
		assert.doesNotMatch(all, /on Midterm/);
		const unweighed = renderToStaticMarkup(<T.HeaviestGaps focus={patched("unweighed").studyFocus} actions={noActions} skipped={none} weigh={{ canWeigh: true, running: false, error: null, onWeigh: () => {} }} />);
		assert.match(unweighed, /Exam weights appear after Read exams\./);
		assert.match(unweighed, /data-testid="heaviest-gaps-weigh"/);
		assert.doesNotMatch(unweighed, /data-tier=/);
		// a skipped topic is not a gap
		const skipped = renderToStaticMarkup(<T.HeaviestGaps focus={exam} actions={noActions} skipped={new Set(["sk_glycolysis"])} />);
		assert.doesNotMatch(skipped, /data-testid="gap-sk_glycolysis"/);
	});

	it("Continue: the mode line, the one action, and the heavy chip in exam mode", () => {
		const exam = patched("exam");
		const out = renderToStaticMarkup(<T.FocusBlock focus={exam.studyFocus} lectures={exam.lecturesProgress.lectures} busy={false} onContinue={() => {}} />);
		assert.match(out, /Midterm in 9 days: heaviest gaps first/);
		assert.match(out, /Relearn Name of sk_glycolysis/);
		assert.match(out, /data-testid="study-focus-tier"[^>]*data-tier="heavy"/);
		assert.equal((out.match(/data-testid="study-focus-continue"/g) ?? []).length, 1);
		const lectures = patched("lectures");
		const lec = renderToStaticMarkup(<T.FocusBlock focus={lectures.studyFocus} lectures={lectures.lecturesProgress.lectures} busy={false} onContinue={() => {}} />);
		assert.match(lec, /Following the lectures/);
		assert.match(lec, /Study Lecture 2: Glycolysis/);
		assert.doesNotMatch(lec, /data-testid="study-focus-tier"/);
		const done = renderToStaticMarkup(<T.FocusBlock focus={{ ...lectures.studyFocus, continue: null }} lectures={[]} busy={false} onContinue={() => {}} />);
		assert.match(done, /data-testid="study-focus-done"/);
		assert.doesNotMatch(done, /study-focus-continue/);
	});

	it("the Recent strip marks a walk in progress", () => {
		const { sessions } = patched("lectures");
		const out = renderToStaticMarkup(<T.RecentStrip sessions={sessions as never} />);
		assert.match(out, /Whole lecture/);
		assert.match(out, /In progress/);
		assert.equal((out.match(/<li>/g) ?? []).length, 3);
	});
});
