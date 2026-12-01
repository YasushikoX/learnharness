/**
 * What is taught in a class: skills the learner wants FIRST, and skills they want SKIPPED (WP11, 2026-11-30; docs/courses.md
 * "Class teaching notes"). PURE, browser-safe.
 *
 * `CourseRecord.skillFocus`: per skill id `{ state: "focus" | "skip", updatedAt }`. Absent skill = normal. Synced as one
 * value, three-way, like the title (a focus is a deliberate, rare edit).
 *
 * A SKIPPED skill never appears in Next up, Today's lessons, "Practice all", or a review session of this class until it is
 * un-skipped (`withoutSkipped` on the partition, so every list downstream follows); its row still shows on the page, marked,
 * and the learner can still start it by hand. What builds on a skipped skill stays locked until it is learned: skipping
 * never credits a skill. A FOCUSED skill goes first in Next up (before the assessment and lecture order).
 */

export type SkillFocusState = "focus" | "skip";
export const SKILL_FOCUS_STATES: readonly SkillFocusState[] = ["focus", "skip"];

export type SkillFocus = Record<string, { state: SkillFocusState; updatedAt: string }>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isSkillFocusState(v: unknown): v is SkillFocusState {
	return v === "focus" || v === "skip";
}

/** The stored map read defensively (a malformed entry dropped). */
export function sanitizeSkillFocus(raw: unknown): SkillFocus {
	if (!isObj(raw)) return {};
	const out: SkillFocus = {};
	for (const [id, e] of Object.entries(raw)) {
		if (id && isObj(e) && isSkillFocusState(e.state) && typeof e.updatedAt === "string") out[id] = { state: e.state, updatedAt: e.updatedAt };
	}
	return out;
}

export function skippedSkills(raw: unknown): Set<string> {
	return new Set(Object.entries(sanitizeSkillFocus(raw)).filter(([, e]) => e.state === "skip").map(([id]) => id));
}

export function focusedSkills(raw: unknown): Set<string> {
	return new Set(Object.entries(sanitizeSkillFocus(raw)).filter(([, e]) => e.state === "focus").map(([id]) => id));
}

/** A partition with the skipped skills taken out of every list a session or Next up picks from. Pure. */
export function withoutSkipped<P extends { review: string[]; fading: string[]; nextUp: string[]; learning: string[] }>(p: P, skipped: ReadonlySet<string>): P {
	if (skipped.size === 0) return p;
	const keep = (ids: string[]) => ids.filter((id) => !skipped.has(id));
	return { ...p, review: keep(p.review), fading: keep(p.fading), nextUp: keep(p.nextUp), learning: keep(p.learning) };
}

/** Focused skills first, each list keeping its own order otherwise. Pure. */
export function focusedFirst(ids: readonly string[], focused: ReadonlySet<string>): string[] {
	if (focused.size === 0) return [...ids];
	return [...ids.filter((id) => focused.has(id)), ...ids.filter((id) => !focused.has(id))];
}

/**
 * WP11 review 1, finding 10: a review session's batch with the focused skills that are due taken first. `picked` is the
 * usual pick (pickReviewSkills: the weakest, the stalest, a morale skill) from `pool` (every skill due). The batch keeps
 * the pick's size; focused due skills go first (in the pick's order, then the pool's), the rest of the pick fills it in its
 * own order. No focused skill due: the pick unchanged. Pure.
 */
export function focusedReviewBatch(picked: readonly string[], pool: readonly string[], focused: ReadonlySet<string>): string[] {
	const due = pool.filter((id) => focused.has(id));
	if (due.length === 0 || picked.length === 0) return [...picked];
	const rank = (id: string) => (picked.includes(id) ? picked.indexOf(id) : picked.length + pool.indexOf(id));
	const first = [...due].sort((a, b) => rank(a) - rank(b)).slice(0, picked.length);
	return [...first, ...picked.filter((id) => !focused.has(id))].slice(0, picked.length);
}

/** Apply edits (`null` = back to normal) with a fresh stamp. Pure. */
export function editSkillFocus(raw: unknown, edits: Record<string, SkillFocusState | null>, now: string): SkillFocus {
	const next = sanitizeSkillFocus(raw);
	for (const [id, state] of Object.entries(edits)) {
		if (state === null) delete next[id];
		else next[id] = { state, updatedAt: now };
	}
	return next;
}
