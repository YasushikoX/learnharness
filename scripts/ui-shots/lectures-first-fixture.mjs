/**
 * Lectures first (2026-12-11): fixture data for the class page's lecture timeline.
 *
 * The SHOTS (lectures-first.mjs) show the server's real output on the seeded class; the two record changes below make
 * its other states for one visit (the kit's withCourse rewrites the class file and puts it back):
 *   lecturesOrderCourse   every dated test 30+ days out → lecture order.
 *   unweighedCourse       no exam weights (Read exams has not run): no tiers, one quiet hint.
 *
 * `lecturesFirstView(view, variant, today)` is a hand-made course view the component tests render (tests/
 * lecture-timeline.test.tsx): seven lectures, weights, a midterm (exam / lectures / unweighed). Pure; no I/O.
 */

const DAY_MS_RECORD = 86_400_000;
const later = (date, days) => (date ? new Date(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) + days * DAY_MS_RECORD).toISOString().slice(0, 10) : date);

/** The class record with every dated test (its assessments and the old exam date) 30+ days later: past EXAM_MODE_DAYS,
 *  so the class follows the lectures. */
export function lecturesOrderCourse(record) {
	return {
		...record,
		...(record.examDate ? { examDate: later(record.examDate, 30) } : {}),
		assessments: (record.assessments ?? []).map((a) => (a.date ? { ...a, date: later(a.date, 30) } : a)),
	};
}

/** The class record as before Read exams: no weights at all. */
export function unweighedCourse(record) {
	// weightsKey stays: Read exams counts as current, so opening the page starts no model call
	const { skillWeights: _w, weightsAt: _at, weightsSummary: _summary, ...rest } = record;
	return rest;
}

/** The class record with Lecture 2 (Glycolysis) complete. The seed has Glycolysis learned and shown at Apply; it reads
 *  shaky only because its memory fades before Quiz 3 and the exams want Derive. Here the class has no dated test (so
 *  nothing fades before one) and the learner set its depth to Apply (a learner's own choice wins), so the real server
 *  reads its one topic as got: the completed lecture (Study disabled with the reason, Practice available). */
export function completedLectureCourse(record) {
	const at = record.updatedAt ?? new Date().toISOString();
	const { examDate: _examDate, ...rest } = record;
	return {
		...rest,
		skillDepths: { ...(record.skillDepths ?? {}), sk_glycolysis: { depth: "apply", source: "learner", reason: "Apply is what I need", updatedAt: at } },
		assessments: (record.assessments ?? []).map(({ date: _date, ...a }) => a),
	};
}

const DAY_MS = 86_400_000;
const WEIGHTS = { sk_atp: 2, sk_redox: 2, sk_glycolysis: 3, sk_citric: 2, sk_gradient: 3, sk_ferment: 1, sk_light: 3, sk_calvin: 1 };
const TIERS = { 3: "heavy", 2: "medium", 1: "light", 0: "not_examined" };

/** Where the learner stands on each topic of the biology fixture, and the depth the class needs / the learner showed. */
const TOPICS = {
	sk_atp: { status: "got", needed: "recall", shown: "recall" },
	sk_redox: { status: "got", needed: "apply", shown: "apply" },
	sk_glycolysis: { status: "shaky", needed: "derive", shown: "apply" },
	sk_ferment: { status: "got", needed: "recall", shown: "apply" },
	sk_citric: { status: "shaky", needed: "apply", shown: "recall" },
	sk_gradient: { status: "shaky", needed: "derive", shown: "apply" },
	sk_light: { status: "not_yet", needed: "recognize", locked: true },
	sk_calvin: { status: "not_yet", needed: "apply", locked: true },
};

/** The seven lectures in timeline order (the fixture's own six, and a seventh nothing is placed in yet). */
const LECTURES = [
	{ n: 1, title: "ATP and energy coupling", offset: -21, skills: ["sk_atp", "sk_redox"] },
	{ n: 2, title: "Glycolysis", offset: -14, skills: ["sk_glycolysis"] },
	{ n: 3, title: "Fermentation and the citric acid cycle", offset: -7, skills: ["sk_ferment", "sk_citric"] },
	{ n: 4, title: "The proton gradient", offset: -1, skills: ["sk_gradient"] },
	{ n: 5, title: "Light reactions", offset: 6, skills: ["sk_light"] },
	{ n: 6, title: "The Calvin cycle", offset: 13, skills: ["sk_calvin"] },
	{ n: 7, title: "Photorespiration and C4 plants", offset: 20, skills: [] },
];

const iso = (day) => new Date(day).toISOString().slice(0, 10);

function topicRow(view, skillId, weighed) {
	const t = TOPICS[skillId];
	const name = view.skills.find((s) => s.id === skillId)?.name ?? skillId;
	const weight = WEIGHTS[skillId];
	return {
		skillId, name, status: t.status,
		...(weighed ? { weight } : {}),
		tier: weighed ? TIERS[weight] : "unweighed",
		depthNeeded: t.needed,
		...(t.shown ? { depthShown: t.shown } : {}),
		...(t.locked ? { locked: true } : {}),
	};
}

const counts = (topics) => ({
	got: topics.filter((t) => t.status === "got").length,
	shaky: topics.filter((t) => t.status === "shaky").length,
	notYet: topics.filter((t) => t.status === "not_yet").length,
	total: topics.length,
});

const RANK = { heavy: 4, medium: 3, light: 2, not_examined: 1, unweighed: 0 };
const tierOf = (topics) => topics.reduce((best, t) => (RANK[t.tier] > RANK[best] ? t.tier : best), "unweighed");

/**
 * The patched course view.
 * @param {any} view the real view the server answered
 * @param {"exam" | "lectures" | "unweighed"} variant
 * @param {number} today the screenshot day (ms)
 */
export function lecturesFirstView(view, variant, today) {
	const weighed = variant !== "unweighed";
	const examDays = variant === "exam" ? 9 : 30;
	const midterm = { id: "as_ui_midterm", kind: "exam", title: "Midterm", date: iso(today + examDays * DAY_MS), topics: "Glycolysis, the citric acid cycle, the proton gradient and light reactions", skillIds: ["sk_glycolysis", "sk_citric", "sk_gradient", "sk_light"] };
	const scope = new Set(midterm.skillIds);
	const positionId = view.standing?.position?.lectureId ?? "lc_ui_4";
	const positionN = Number(positionId.split("_").at(-1));
	const sessionIds = view.sessions.map((s) => s.id);

	// Sessions filed under lectures: a finished topic lesson (L1), a walk of L3 still in progress, a practice on L4, a
	// topic lesson on L2; the rest are filed by their skill (or under "Other sessions").
	const filed = [
		{ id: sessionIds[0], title: "Lecture 3: Fermentation and the citric acid cycle", mode: "learn", lectureId: "lc_ui_3", lectureWalk: true, finished: false, skillIds: ["sk_ferment", "sk_citric"] },
		{ id: sessionIds[1], title: "Practice: proton gradients", mode: "practice", lectureId: "lc_ui_4", skillIds: ["sk_gradient"] },
		{ id: sessionIds[2], title: "Glycolysis", mode: "learn", lectureId: "lc_ui_2", finished: true, skillIds: ["sk_glycolysis"] },
		{ id: sessionIds[3], title: "ATP and energy coupling", mode: "learn", lectureId: "lc_ui_1", finished: true, skillIds: ["sk_atp"] },
		{ id: sessionIds[4], title: "Electron carriers and redox", mode: "learn", lectureId: "lc_ui_1", finished: true, skillIds: ["sk_redox"] },
	].filter((s) => s.id);
	const patchedSessions = view.sessions.map((s) => {
		const f = filed.find((x) => x.id === s.id);
		return f ? { ...s, title: f.title, mode: f.mode, ...(f.finished !== undefined ? { finished: f.finished } : {}), lectureId: f.lectureId, ...(f.lectureWalk ? { lectureWalk: true } : {}), skillIds: f.skillIds } : s;
	});
	const refOf = (s) => ({ id: s.id, title: s.title, mode: s.mode, updatedAt: s.updatedAt, ...(s.finished !== undefined ? { finished: s.finished } : {}), ...(s.lectureWalk ? { walk: true } : {}), skillIds: s.skillIds ?? [] });
	const unfiled = patchedSessions.filter((s) => !s.lectureId && s.mode !== "ask");

	const lectures = LECTURES.map((l) => {
		const topics = l.skills.map((id) => topicRow(view, id, weighed));
		return {
			lectureId: `lc_ui_${l.n}`, label: `Lecture ${l.n}`, title: l.title, n: l.n, date: iso(today + l.offset * DAY_MS),
			classAt: l.n === positionN, classCovered: l.n <= positionN,
			topics, counts: counts(topics), tier: tierOf(topics),
			sessions: patchedSessions.filter((s) => s.lectureId === `lc_ui_${l.n}`).map(refOf),
			...(topics.length === 0 ? { topicsText: "Photosystems, photorespiration and C4 carbon fixation" } : {}),
			materialIds: [],
		};
	});

	// the Heaviest gaps: examined topics not got; exam mode puts the test's scope first, then own weight, shaky before not yet
	const gaps = Object.keys(TOPICS)
		.filter((id) => weighed && TOPICS[id].status !== "got" && WEIGHTS[id] > 0)
		.map((id) => {
			const lecture = LECTURES.find((l) => l.skills.includes(id));
			return { id, weight: WEIGHTS[id], lecture, scoped: scope.has(id), shaky: TOPICS[id].status === "shaky" };
		})
		.sort((a, b) => (variant === "exam" ? Number(b.scoped) - Number(a.scoped) : 0) || b.weight - a.weight || Number(b.shaky) - Number(a.shaky) || a.lecture.n - b.lecture.n)
		.slice(0, 5)
		.map((g) => ({
			skillId: g.id, name: view.skills.find((s) => s.id === g.id)?.name ?? g.id, status: TOPICS[g.id].status, weight: g.weight, tier: TIERS[g.weight],
			lectureId: `lc_ui_${g.lecture.n}`, lectureLabel: `Lecture ${g.lecture.n}`, onNextTest: scope.has(g.id),
		}));

	const firstOpen = lectures.find((l) => l.counts.got < l.counts.total);
	// Continue as the server words it (core/lecture-progress.ts studyFocus): a shaky topic short of its depth is relearned;
	// a lecture with no walk in progress is studied
	const top = gaps[0];
	const topAction = top && TOPICS[top.skillId].status === "shaky" ? (TOPICS[top.skillId].shown === TOPICS[top.skillId].needed ? "practice" : "relearn") : "learn";
	const verb = { learn: "Learn", relearn: "Relearn", practice: "Practice" };
	const openWalk = firstOpen?.sessions.find((x) => x.walk && !x.finished);
	const studyFocus = {
		mode: variant === "exam" ? "exam" : "lectures",
		...(variant === "exam" ? { assessmentId: midterm.id, assessmentTitle: midterm.title, daysLeft: examDays } : {}),
		continue: variant === "exam" && top
			? { kind: "skill", skillId: top.skillId, name: top.name, lectureId: top.lectureId, action: topAction, tier: top.tier, text: `${verb[topAction]} ${top.name}` }
			: firstOpen
				? { kind: "lecture", lectureId: firstOpen.lectureId, label: firstOpen.label, skillId: firstOpen.topics.find((t) => t.status !== "got")?.skillId, action: openWalk ? "resume" : "study", ...(openWalk ? { chatId: openWalk.id } : {}), text: `${openWalk ? "Resume" : "Study"} ${firstOpen.label}: ${firstOpen.title}` }
				: null,
		heaviestGaps: gaps,
		weighed,
	};

	return {
		...view,
		sessions: patchedSessions,
		lecturesProgress: { lectures, other: { topics: [], sessions: unfiled.map(refOf) } },
		studyFocus,
		plan: { ...view.plan, examDate: midterm.date, next: midterm, daysLeft: examDays },
		// no weights yet: the class record and every skill read as unweighed (a weight of 1, set by nobody)
		...(weighed
			? {}
			: {
					course: { ...view.course, weightsAt: undefined, skillWeights: undefined },
					skills: view.skills.map((s) => ({ ...s, weight: 1, weightBy: undefined })),
				}),
	};
}

export const VARIANTS = ["exam", "lectures", "unweighed"];
