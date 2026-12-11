import { ids } from "./scenario.mjs";
import { lecturesFirstView } from "./lectures-first-fixture.mjs";

/**
 * Lectures first (2026-12-11): the class page's centre as the lecture timeline. Until the server's builders land (stream S1)
 * the lectures-first fields come from a request route: the real course view, patched by lectures-first-fixture.mjs (seven
 * lectures, weights, a midterm in 9 days → exam mode; the same class 30 days out → lecture order; and one without weights).
 * Shots are numbered 90… so they sort after the main screens; the timeline's own states are element shots.
 * LH_UI_SHOTS_LEC_ONLY=1 runs only these, for working on the kit.
 */
export async function captureLecturesFirst(kit) {
	const { page, theme, desktop, narrow, testId, visit, visible, click, scroll, capture, route, settle } = kit;
	const course = `/course/${ids.biology}`;
	const api = `/api/courses/${ids.biology}`;
	const today = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
	const at = url => url.pathname === api;
	const open = async variant => {
		const remove = route.patch("GET", at, view => lecturesFirstView(view, variant, today));
		await visit(course, testId("course-overview"));
		// The first frame is server-rendered from the real view; the page refetches (and gets the patched one) on a
		// courses-changed event. A same-value PATCH of the class language emits it without changing anything.
		await page.evaluate(async id => {
			await fetch(`/api/courses/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ language: "en" }) });
		}, ids.biology);
		await visible(testId("study-focus"));
		await settle();
		return remove;
	};
	const toTop = () => page.evaluate(() => document.querySelector('[data-testid="class-page"] > .overflow-y-auto')?.scrollTo(0, 0));
	const toggle = async lectureId => {
		await scroll(testId(`lecture-toggle-${lectureId}`), "center");
		await click(testId(`lecture-toggle-${lectureId}`));
		await visible(testId(`lecture-body-${lectureId}`));
	};

	// ── exam mode: a midterm in 9 days → heaviest gaps first ─────────────────────────────────────────────────
	let remove = await open("exam");
	await toTop();
	await capture(90, "class-lectures-exam", "Lectures first, exam mode: 'Midterm in 9 days: heaviest gaps first', the one Continue action naming the heaviest gap, Heaviest gaps with tier chips.");
	await scroll(testId("heaviest-gaps"), "start");
	await capture(91, "class-heaviest-gaps", "Heaviest gaps (exam mode): topic, tier chip, lecture and the test it is on, status mark, Learn / Practice per row.", testId("heaviest-gaps"));
	await scroll(testId("course-lectures"), "start");
	await capture(92, "class-lecture-timeline", "The Lectures timeline: label, date, got/total topics, tier and the class-position dot per lecture; the class's current lecture open to its topics (status, tier, depth needed vs shown, Learn / Practice) and its sessions.", testId("course-lectures"));
	// a lecture whose every topic is got: Study this lecture is disabled, the reason is visible text
	await toggle("lc_ui_1");
	await capture(93, "class-lecture-all-got", "Lecture 1 opened: every topic got, so Study this lecture is disabled with the reason on the line below; Practice this lecture works.", testId("lecture-lc_ui_1"));
	// a walk in progress: Resume
	await toggle("lc_ui_3");
	await capture(94, "class-lecture-walk", "Lecture 3 opened: its whole-lecture walk is in progress (Resume the walk), one topic got, one shaky.", testId("lecture-lc_ui_3"));
	await scroll(testId("course-sessions"), "center");
	await capture(95, "class-recent-strip", "The compact Recent strip under the timeline: the last three sessions, a walk in progress marked.", testId("course-sessions"));
	remove();

	// ── lecture order: the same class, the midterm 30 days out ──────────────────────────────────────────────
	remove = await open("lectures");
	await toTop();
	await capture(96, "class-lectures-order", "Lectures first, lecture order (midterm 30 days out): 'Following the lectures' and Continue the earliest lecture with a topic not got.");
	remove();

	// ── a class nobody has weighed ─────────────────────────────────────────────────────────────────────────
	remove = await open("unweighed");
	await toTop();
	await visible(testId("heaviest-gaps-unweighed"));
	await capture(97, "class-lectures-unweighed", "A class with no exam weights yet: no tier chips anywhere, Heaviest gaps says 'Exam weights appear after Read exams' with the Read exams action.");
	remove();

	// ── 1024 ───────────────────────────────────────────────────────────────────────────────────────────────
	if (theme === "dark") {
		await page.setViewport(narrow);
		remove = await open("exam");
		await toTop();
		await capture(98, "class-lectures-exam-1024", "Lectures first, exam mode at 1024 × 768.");
		await scroll(testId("course-lectures"), "start");
		await capture(99, "class-lecture-timeline-1024", "The Lectures timeline at 1024 × 768, the current lecture open.");
		remove();
		await page.setViewport(desktop);
		await settle();
	}
}
