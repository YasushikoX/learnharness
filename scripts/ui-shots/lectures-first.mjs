import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ids } from "./scenario.mjs";
import { unweighedCourse } from "./lectures-first-fixture.mjs";

/**
 * Lectures first (2026-12-11): the class page's centre as the lecture timeline, from the REAL server output (the
 * course view's `lecturesProgress` and `studyFocus`, built by core/lecture-progress.ts on the seeded class): its six
 * lectures, its weights, and Quiz 3 "next Friday" (≤ 7 days) → exam mode on what Quiz 3 covers. The other states are the
 * same class record changed for one visit (lectures-first-fixture.mjs, through the kit's withCourse): every dated test
 * 30+ days out → lecture order (fixture.ts writes that record with its own "Read exams" key); no weights → unweighed. A real lecture walk on Lecture 3 is started through the API (the
 * class page's own request) and deleted afterwards, so the timeline files a walk in progress.
 * Shots are numbered 90… so they sort after the main screens; the timeline's own states are element shots.
 * LH_UI_SHOTS_LEC_ONLY=1 runs only these, for working on the kit.
 */
export async function captureLecturesFirst(kit) {
	const { page, origin, profile, theme, desktop, narrow, testId, visit, visible, click, scroll, capture, settle, withCourse } = kit;
	const course = `/course/${ids.biology}`;
	const api = `${origin}/api/courses/${ids.biology}`;
	const open = async () => {
		await visit(course, testId("course-overview"));
		await visible(testId("study-focus"));
		await settle();
	};
	const toTop = () => page.evaluate(() => document.querySelector('[data-testid="class-page"] > .overflow-y-auto')?.scrollTo(0, 0));
	/** Scroll an element to the top of the class page's scroller, clear of the sticky header (an element shot must not
	 *  sit partly under it). */
	const scrollClear = async selector => {
		await visible(selector);
		await page.$eval(selector, element => {
			const scroller = element.closest(".overflow-y-auto");
			if (!scroller) return element.scrollIntoView({ block: "start", behavior: "instant" });
			const top = scroller.getBoundingClientRect().top;
			// the sticky bars pinned at the scroller's top (the class header)
			let cover = 0;
			for (const el of scroller.querySelectorAll("*")) {
				const style = getComputedStyle(el);
				if (style.position !== "sticky" && style.position !== "fixed") continue;
				const box = el.getBoundingClientRect();
				if (box.height > 0 && box.top <= top + 1) cover = Math.max(cover, box.bottom - top);
			}
			scroller.scrollTop += element.getBoundingClientRect().top - top - cover - 12;
		});
	};
	/** Manager note 2 / Astra product: the Lectures timeline is in the first desktop viewport. Throws when the first lecture
	 *  row is below the fold (so the kit fails rather than shoot a page that misses it). */
	const timelineInFirstViewport = async label => {
		const box = await page.evaluate(() => {
			const row = document.querySelector('[data-testid^="lecture-toggle-"]');
			if (!row) return null;
			const r = row.getBoundingClientRect();
			return { top: r.top, bottom: r.bottom, height: window.innerHeight };
		});
		if (!box) throw new Error(`${label}: no lecture row on the page`);
		if (box.bottom > box.height) throw new Error(`${label}: the first lecture row ends at ${Math.round(box.bottom)}px, below the ${box.height}px viewport`);
		return box;
	};
	const toggle = async lectureId => {
		await scroll(testId(`lecture-toggle-${lectureId}`), "center");
		await click(testId(`lecture-toggle-${lectureId}`));
		await visible(testId(`lecture-body-${lectureId}`));
		// the pointer off the page, so no row under it shows its hover state in the shot
		await page.mouse.move(0, 0);
	};

	// "Study this lecture" on Lecture 3, as the page asks for it (POST from the kit: the page's own POSTs are guarded)
	const started = await fetch(`${api}/sessions`, { method: "POST", headers: { "Content-Type": "application/json", "X-LH-Time-Zone": "UTC" }, body: JSON.stringify({ mode: "learn", lectureId: "lc_ui_3", lectureWalk: true }) });
	if (started.status !== 201) throw new Error(`Starting the Lecture 3 walk: HTTP ${started.status} ${await started.text()}`);
	const walk = await started.json();
	try {
		// keep the class record as it was (the walk's start touches its activity time)
		await withCourse(ids.biology, record => record, async () => {
			// ── exam mode: Quiz 3 within 14 days → heaviest gaps first ─────────────────────────────────────────
			await open();
			await toTop();
			const exam1440 = await timelineInFirstViewport("1440 × 900, exam mode");
			await capture(90, "class-lectures-exam", `Lectures first, exam mode at 1440 × 900 (real server output), first viewport: the compact Next up (mode line naming Quiz 3, the one Continue saying what it does, Review), three Heaviest gaps + Show all, and the Lectures timeline (first row ends at ${Math.round(exam1440.bottom)} px of 900).`);
			await scrollClear(testId("heaviest-gaps"));
			await capture(91, "class-heaviest-gaps", "Heaviest gaps (exam mode): the test's scope first, then weight; topic, tier chip, lecture and the test it is on, status mark, Learn / Practice per row.", testId("heaviest-gaps"));
			await scrollClear(testId("course-lectures"));
			await capture(92, "class-lecture-timeline", "The Lectures timeline: label, date, got/total topics, tier and the class-position dot per lecture; the class's current lecture open to its topics (status, tier, depth needed vs shown, Learn / Practice) and its sessions.", testId("course-lectures"));
			await toggle("lc_ui_3");
			await scrollClear(testId("lecture-lc_ui_3"));
			await capture(94, "class-lecture-walk", "Lecture 3 opened: its whole-lecture walk (started through the API) is filed under it and in progress.", testId("lecture-lc_ui_3"));
			await scrollClear(testId("course-sessions"));
			await capture(95, "class-recent-strip", "The compact Recent strip under the timeline: the last three sessions, the walk in progress marked.", testId("course-sessions"));
		});

		// ── lecture order: every dated test 30+ days out ────────────────────────────────────────────────────
		// fixture.ts wrote it (lecturesOrderCourse, with the matching "Read exams" key)
		const lecturesOrder = JSON.parse(await readFile(join(profile, "lectures-order-course.json"), "utf8"));
		await withCourse(ids.biology, () => lecturesOrder, async () => {
			await open();
			await toTop();
			const order1440 = await timelineInFirstViewport("1440 × 900, lecture order");
			await capture(96, "class-lectures-order", `Lectures first, lecture order at 1440 × 900, first viewport (every dated test 30+ days out): 'Following the lectures', Continue names the earliest lecture with a topic not got (Study / Resume), the timeline in view (first row ends at ${Math.round(order1440.bottom)} px of 900).`);
			if (theme === "dark") {
				await page.setViewport(narrow);
				await open();
				await toTop();
				const order1024 = await timelineInFirstViewport("1024 × 768, lecture order");
				await capture(89, "class-first-viewport-1024", `The class page's first viewport at 1024 × 768, lecture order: the timeline in view (first row ends at ${Math.round(order1024.bottom)} px of 768).`);
				await page.setViewport(desktop);
				await settle();
			}
		});

		// ── a completed lecture (real server output on the seed, Glycolysis's needed depth set by the learner) ──────────
		const completed = JSON.parse(await readFile(join(profile, "completed-lecture-course.json"), "utf8"));
		await withCourse(ids.biology, () => completed, async () => {
			await open();
			await toggle("lc_ui_2");
			const counts = await page.$eval(testId("lecture-counts-lc_ui_2"), (el) => el.textContent ?? "");
			if (!/^1\/1 got/.test(counts.trim())) throw new Error(`Lecture 2 should be complete, reads "${counts}"`);
			await scrollClear(testId("lecture-lc_ui_2"));
			await capture(93, "class-lecture-completed", "A completed lecture (Lecture 2, every topic got): '1/1 got', Study this lecture disabled with the reason in words, Practice this lecture available, and its finished sessions.", testId("lecture-lc_ui_2"));
		});

		// ── a class nobody has weighed ─────────────────────────────────────────────────────────────────────
		await withCourse(ids.biology, unweighedCourse, async () => {
			await open();
			await toTop();
			await visible(testId("heaviest-gaps-unweighed"));
			await capture(97, "class-lectures-unweighed", "A class with no exam weights yet: no tier chips anywhere, Heaviest gaps says 'Exam weights appear after Read exams' with the Read exams action.");
		});

		// ── 1024 ───────────────────────────────────────────────────────────────────────────────────────────
		if (theme === "dark") {
			await page.setViewport(narrow);
			await withCourse(ids.biology, record => record, async () => {
				await open();
				await toTop();
				const exam1024 = await timelineInFirstViewport("1024 × 768, exam mode");
				await capture(98, "class-lectures-exam-1024", `Lectures first, exam mode at 1024 × 768, first viewport: the timeline in view (first row ends at ${Math.round(exam1024.bottom)} px of 768).`);
				await scrollClear(testId("course-lectures"));
				await capture(99, "class-lecture-timeline-1024", "The Lectures timeline at 1024 × 768, the current lecture open.");
			});
			await page.setViewport(desktop);
			await settle();
		}
	} finally {
		await fetch(`${origin}/api/chats/${walk.id}?mode=preserve-graph`, { method: "DELETE" }).catch(() => {});
	}
}
