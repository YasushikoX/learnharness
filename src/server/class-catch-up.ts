import { setTimeout as delay } from "node:timers/promises";
import { courseAssessments, nextAssessment } from "../core/assessments.ts";
import type { CourseRecord } from "../core/contracts.ts";
import { autoActivateDraft, courseWeighing, healOrphanDraft, maybeWeighCourse, whenWeighSettled, withClassJobsHeld } from "./courses.ts";
import { lectureLinking, maybeLinkLectures, whenLectureLinkingSettled } from "./lectures.ts";
import { stores } from "./stores.ts";

/**
 * Class redesign phase 1, existing classes (2026-11-30): after an update every class is brought onto the new structure
 * in the background, without the learner opening it. Until now that only happened when a class's page was opened
 * (courseView) or its materials changed, so a class nobody opened kept no exam-derived depths, conditions or format,
 * and a pending draft stayed pending.
 *
 * Once per server start (instrumentation.ts), never blocking startup or sync:
 *   1  waits for the sync loop's first round to settle (bounded), so nothing is read from data a pull is about to replace;
 *   2  every class: an orphaned "drafting" status is settled and a pending draft activates, by the same rules as an open
 *      (never a draft with an error; tried once per draft). Approval's own background jobs are held here;
 *   3  then, ONE CLASS AT A TIME (each settles before the next starts): lecture placement and "Read exams", each only
 *      through its usual gate (maybeLinkLectures, maybeWeighCourse: a planner model set, materials present and readable
 *      on this device and not being read, a missing or stale `weightsKey`). A class whose synced copy already carries
 *      the current key starts nothing. Learner entries are never overwritten (the weigher's own merge rules).
 *   Order: the class with the nearest upcoming assessment first, then the most recently used.
 *
 * Idempotent across restarts: a finished run stamps `weightsKey`; a run the app was closed in never did, so the next
 * start reads that class again; a run that failed stamps the key with its `weightsError`, so the same error is not
 * retried on every start (the learner's "Read exams" retries it; a change to the class's files or skills does too).
 */

export interface ClassCatchUpOptions {
	/** Resolves when the sync loop's first round has settled (instrumentation passes the sync service's). */
	afterSync?: () => Promise<void>;
	/** Wait before starting, so startup is never competed with (default 5 s; tests pass 0). */
	startDelayMs?: number;
	/** The longest the catch-up waits for the first sync round (default 2 minutes). */
	syncWaitMs?: number;
	/** The longest one class's background work is waited on before moving to the next (default 15 minutes). */
	classWaitMs?: number;
}

export interface ClassCatchUpReport {
	/** Classes whose pending draft activated (or whose orphaned "drafting" status was settled). */
	activated: string[];
	/** Classes a "Read exams" run was started for, in order. */
	weighed: string[];
	/** Classes a lecture placement run was started for. */
	linked: string[];
}

const RUN_KEY = Symbol.for("lh.classCatchUp");

/** Run the catch-up (joining one already running in this process). Never rejects. */
export function catchUpClasses(opts: ClassCatchUpOptions = {}): Promise<ClassCatchUpReport> {
	const g = globalThis as Record<symbol, Promise<ClassCatchUpReport> | undefined>;
	const running = g[RUN_KEY];
	if (running) return running;
	const run = runCatchUp(opts)
		.catch((error: unknown) => {
			console.error("[classes] The startup catch-up failed:", error);
			return { activated: [], weighed: [], linked: [] };
		})
		.finally(() => {
			if (g[RUN_KEY] === run) g[RUN_KEY] = undefined;
		});
	g[RUN_KEY] = run;
	return run;
}

/** Nearest upcoming assessment first (undated last), then the most recently used (a session of it, or the class itself). */
export function catchUpOrder(courses: readonly CourseRecord[], now = Date.now()): CourseRecord[] {
	const lastUsed = new Map<string, string>();
	for (const chat of stores.chatStore.listChats()) {
		const id = chat.course?.courseId;
		if (id && chat.updatedAt > (lastUsed.get(id) ?? "")) lastUsed.set(id, chat.updatedAt);
	}
	const used = (c: CourseRecord) => [lastUsed.get(c.id) ?? "", c.updatedAt].reduce((a, b) => (b > a ? b : a));
	const next = new Map(courses.map((c) => [c.id, nextAssessment(courseAssessments(c), now)?.date]));
	return [...courses].sort((a, b) => {
		const [da, db] = [next.get(a.id), next.get(b.id)];
		if (da !== db) {
			if (!da) return 1;
			if (!db) return -1;
			return da.localeCompare(db);
		}
		return used(b).localeCompare(used(a));
	});
}

async function bounded(work: Promise<void>, ms: number): Promise<void> {
	const timer = new AbortController();
	await Promise.race([work, delay(ms, undefined, { signal: timer.signal, ref: false }).catch(() => {})]);
	timer.abort();
}

async function runCatchUp(opts: ClassCatchUpOptions): Promise<ClassCatchUpReport> {
	const report: ClassCatchUpReport = { activated: [], weighed: [], linked: [] };
	const startDelay = opts.startDelayMs ?? 5_000;
	if (startDelay > 0) await delay(startDelay, undefined, { ref: false });
	if (opts.afterSync) await bounded(opts.afterSync().catch(() => {}), opts.syncWaitMs ?? 120_000);

	// the order is read before anything is written (an activation stamps the class's updatedAt)
	const order = catchUpOrder(stores.courseStore.listCourses()).map((c) => c.id);

	// 1. every class onto the new structure: settle an interrupted draft, activate a pending one
	withClassJobsHeld(() => {
		for (const id of order) {
			const found = stores.courseStore.getCourse(id);
			if (!found) continue;
			try {
				const healed = healOrphanDraft(found);
				const after = healed.draft ? (autoActivateDraft(id) ?? healed) : healed;
				if (after.status !== found.status || after.skills.length !== found.skills.length) report.activated.push(id);
			} catch (error) {
				console.error(`[course ${id}] could not be brought up to date:`, error);
			}
		}
	});

	// 2. the model work, one class at a time
	for (const id of order) {
		try {
			if (!stores.courseStore.getCourse(id)) continue;
			const wasLinking = lectureLinking(id);
			maybeLinkLectures(id);
			if (!wasLinking && lectureLinking(id)) report.linked.push(id);
			const wasWeighing = courseWeighing(id);
			maybeWeighCourse(id);
			if (!wasWeighing && courseWeighing(id)) report.weighed.push(id);
			await bounded(Promise.all([whenLectureLinkingSettled(id), whenWeighSettled(id)]).then(() => {}), opts.classWaitMs ?? 15 * 60_000);
		} catch (error) {
			console.error(`[course ${id}] the background catch-up failed:`, error);
		}
	}
	return report;
}
