/**
 * Class redesign phase 1: reading, writing and syncing the depth overlay (core/depth.ts holds the contract). PURE,
 * browser-safe.
 *
 * Two stored shapes:
 *   - `SkillDepths` (CourseRecord.skillDepths, Assessment.skillDepths): skillId → { depth, source, reason?, updatedAt }.
 *     Read defensively (a malformed entry is dropped, never the map), bounded (SKILL_DEPTHS_MAX entries; past it the
 *     learner's entries first, then the newest), and synced PER SKILL ID, three-way against the last synced copy.
 *     When both devices changed one skill, a learner entry beats a job's ("exams", "estimated"); otherwise the later
 *     stamp wins. A change beats a removal made on the other device (nothing the learner or a job wrote is lost).
 *   - `ExamConditions` (CourseRecord.examConditions, Assessment.conditions): ONE value, three-way like the title; when
 *     both devices changed it, the learner's beats a job's, else the later stamp.
 *
 * Writers: a job (the exam weigher) goes through `withJobDepths` / `withJobConditions`, which never overwrite a learner
 * entry; the learner (class page, Short question) through `editSkillDepths` / `learnerConditions`.
 */

import { DEPTHS, type Depth, type DepthSource, type ExamConditions, type FormatMix, type JobSkillDepth, type SkillDepth, type SkillDepths } from "./depth.ts";

/** Entries one map holds at most (a class's skill map is far smaller; this only bounds a hostile or corrupt record). */
export const SKILL_DEPTHS_MAX = 500;
/** One line of evidence or the learner's words. */
export const DEPTH_REASON_MAX = 200;
export const AIDS_MAX = 12;
export const AID_CHARS = 80;
export const GIVEN_FORMULAS_MAX = 40;
export const GIVEN_FORMULA_CHARS = 300;
/** What a format mix's "other" items are, in a few words. */
export const OTHER_KINDS_CHARS = 120;
/** A sitting of at most a day. */
export const MINUTES_MAX = 24 * 60;

const SOURCES: readonly DepthSource[] = ["estimated", "exams", "learner"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T/;
const isIso = (v: unknown): v is string => typeof v === "string" && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
const line = (raw: unknown, max: number): string => (typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, max) : "");

export function isDepth(v: unknown): v is Depth {
	return typeof v === "string" && (DEPTHS as readonly string[]).includes(v);
}

export function isDepthSource(v: unknown): v is DepthSource {
	return typeof v === "string" && (SOURCES as readonly string[]).includes(v);
}

/** The job's result a learner entry keeps under itself (`SkillDepth.exams`); null when it cannot be read. */
function sanitizeJobDepth(raw: unknown): JobSkillDepth | null {
	if (!isObj(raw) || !isDepth(raw.depth) || (raw.source !== "exams" && raw.source !== "estimated") || !isIso(raw.updatedAt)) return null;
	const reason = line(raw.reason, DEPTH_REASON_MAX);
	return { depth: raw.depth, source: raw.source, ...(reason ? { reason } : {}), updatedAt: raw.updatedAt };
}

/** One entry checked; null when it cannot be read. A learner entry keeps the job result under it (`exams`). */
export function sanitizeSkillDepth(raw: unknown): SkillDepth | null {
	if (!isObj(raw) || !isDepth(raw.depth) || !isDepthSource(raw.source) || !isIso(raw.updatedAt)) return null;
	const reason = line(raw.reason, DEPTH_REASON_MAX);
	const exams = raw.source === "learner" ? sanitizeJobDepth(raw.exams) : null;
	return { depth: raw.depth, source: raw.source, ...(reason ? { reason } : {}), updatedAt: raw.updatedAt, ...(exams ? { exams } : {}) };
}

/** A stored map read defensively: malformed entries dropped, at most SKILL_DEPTHS_MAX (learner entries kept first, then
 *  the newest). Pure. */
export function sanitizeSkillDepths(raw: unknown): SkillDepths {
	if (!isObj(raw)) return {};
	const entries: Array<[string, SkillDepth]> = [];
	for (const [id, e] of Object.entries(raw)) {
		if (id.trim() === "" || id !== id.trim()) continue;
		const d = sanitizeSkillDepth(e);
		if (d) entries.push([id, d]);
	}
	const kept =
		entries.length > SKILL_DEPTHS_MAX
			? new Set(
					[...entries]
						.sort((a, b) => Number(b[1].source === "learner") - Number(a[1].source === "learner") || b[1].updatedAt.localeCompare(a[1].updatedAt))
						.slice(0, SKILL_DEPTHS_MAX)
						.map(([id]) => id),
				)
			: null;
	const out: SkillDepths = {};
	for (const [id, d] of entries) if (!kept || kept.has(id)) out[id] = d;
	return out;
}

/** A format mix with finite, non-negative shares, normalized to sum 1; null when it holds no share at all. */
export function sanitizeFormatMix(raw: unknown): FormatMix | null {
	if (!isObj(raw)) return null;
	const share = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
	const open = share(raw.open);
	const mc = share(raw.mc);
	const other = share(raw.other);
	const sum = open + mc + other;
	if (sum <= 0) return null;
	const round = (v: number) => Math.round((v / sum) * 1000) / 1000;
	const otherKinds = other > 0 ? line(raw.otherKinds, OTHER_KINDS_CHARS) : "";
	return { open: round(open), mc: round(mc), ...(other > 0 ? { other: round(other) } : {}), ...(otherKinds ? { otherKinds } : {}) };
}

function cleanList(raw: unknown, max: number, chars: number): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	for (const v of raw) {
		const s = line(v, chars);
		if (s && !out.includes(s)) out.push(s);
		if (out.length >= max) break;
	}
	return out;
}

/** Exam conditions checked; null when they cannot be read (no valid source or stamp). Empty lists are left out. */
export function sanitizeExamConditions(raw: unknown): ExamConditions | null {
	if (!isObj(raw) || !isDepthSource(raw.source) || !isIso(raw.updatedAt)) return null;
	const aids = cleanList(raw.aids, AIDS_MAX, AID_CHARS);
	const givenFormulas = cleanList(raw.givenFormulas, GIVEN_FORMULAS_MAX, GIVEN_FORMULA_CHARS);
	const minutes = typeof raw.minutes === "number" && Number.isFinite(raw.minutes) && raw.minutes > 0 ? Math.min(MINUTES_MAX, Math.round(raw.minutes)) : undefined;
	const format = sanitizeFormatMix(raw.format);
	const reason = line(raw.reason, DEPTH_REASON_MAX);
	return {
		...(aids.length > 0 ? { aids } : {}),
		...(givenFormulas.length > 0 ? { givenFormulas } : {}),
		...(minutes ? { minutes } : {}),
		...(typeof raw.showWork === "boolean" ? { showWork: raw.showWork } : {}),
		...(format ? { format } : {}),
		source: raw.source,
		...(reason ? { reason } : {}),
		updatedAt: raw.updatedAt,
	};
}

// ─── sync ───────────────────────────────────────────────────────────────────

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Two changed values of one entry: the learner's beats a job's, else the later stamp, a tie the preferred side's. */
function pickChanged<T extends { source: DepthSource; updatedAt: string }>(l: T, r: T, preferLocal: boolean): T {
	if (l.source === "learner" && r.source !== "learner") return l;
	if (r.source === "learner" && l.source !== "learner") return r;
	if (l.updatedAt !== r.updatedAt) return l.updatedAt > r.updatedAt ? l : r;
	return preferLocal ? l : r;
}

/** One entry, three-way. `hasBase` false: a value only one side has is kept. A change beats a removal. */
function merge3<T extends { source: DepthSource; updatedAt: string }>(b: T | undefined, l: T | undefined, r: T | undefined, hasBase: boolean, preferLocal: boolean): T | undefined {
	if (same(l, r)) return l;
	if (hasBase) {
		if (same(l, b)) return r;
		if (same(r, b)) return l;
	}
	if (l === undefined) return r;
	if (r === undefined) return l;
	return pickChanged(l, r, preferLocal);
}

/**
 * The sync merge of a depth map, per skill id, three-way against `base` (the last synced copy). A missing field is an
 * empty map (an older build keeps the field: the course store writes every field it read back). Returns undefined when
 * the merged map is empty. Pure.
 */
export function mergeSkillDepths(base: unknown, local: unknown, remote: unknown, preferLocal: boolean, hasBase: boolean): SkillDepths | undefined {
	const b = sanitizeSkillDepths(base);
	const l = sanitizeSkillDepths(local);
	const r = sanitizeSkillDepths(remote);
	const out: SkillDepths = {};
	for (const id of new Set([...Object.keys(l), ...Object.keys(r)])) {
		const v = merge3(b[id], l[id], r[id], hasBase, preferLocal);
		if (v) out[id] = v;
	}
	return Object.keys(out).length > 0 ? sanitizeSkillDepths(out) : undefined;
}

/** The sync merge of one conditions value, three-way: the changed side's; both changed: the learner's beats a job's,
 *  else the later stamp. A missing or unreadable value is "none". Pure. */
export function mergeExamConditions(base: unknown, local: unknown, remote: unknown, preferLocal: boolean, hasBase: boolean): ExamConditions | undefined {
	const b = sanitizeExamConditions(base) ?? undefined;
	const l = sanitizeExamConditions(local) ?? undefined;
	const r = sanitizeExamConditions(remote) ?? undefined;
	return merge3(b, l, r, hasBase, preferLocal);
}

// ─── writing ────────────────────────────────────────────────────────────────

/** A job's result written over a held map: every entry the job gives replaces a job's or an estimate; on a LEARNER entry
 *  it is kept under it (`exams`: what "Let the exams decide" falls back to), never over it. Entries the job does not
 *  mention are kept. Pure. */
export function withJobDepths(held: unknown, incoming: Readonly<Record<string, { depth: Depth; reason?: string }>>, source: Exclude<DepthSource, "learner">, now: string): SkillDepths {
	const next = sanitizeSkillDepths(held);
	for (const [id, v] of Object.entries(incoming)) {
		if (!isDepth(v?.depth)) continue;
		const reason = line(v.reason, DEPTH_REASON_MAX);
		const job: JobSkillDepth = { depth: v.depth, source, ...(reason ? { reason } : {}), updatedAt: now };
		const own = next[id];
		next[id] = own?.source === "learner" ? { ...own, exams: job } : job;
	}
	return sanitizeSkillDepths(next);
}

/** The job's result under a learner entry, or the job entry itself; undefined when the entry holds none. Pure. */
export function jobDepthOf(entry: SkillDepth | null | undefined): JobSkillDepth | undefined {
	if (!entry) return undefined;
	if (entry.source !== "learner") return { depth: entry.depth, source: entry.source, ...(entry.reason ? { reason: entry.reason } : {}), updatedAt: entry.updatedAt };
	return entry.exams;
}

/** The learner's edits. A depth makes the learner's entry and keeps the job's result it overrides under it (`exams`);
 *  `null` takes the learner's entry off: back to that kept result when there is one (no new model run), else to the
 *  class's or the default. Pure. */
export function editSkillDepths(held: unknown, edits: Readonly<Record<string, Depth | null>>, now: string, reason?: string): SkillDepths {
	const next = sanitizeSkillDepths(held);
	const why = line(reason, DEPTH_REASON_MAX);
	for (const [id, depth] of Object.entries(edits)) {
		const job = jobDepthOf(next[id]);
		if (depth === null) {
			if (next[id]?.source !== "learner") continue; // nothing of the learner's to take off
			if (job) next[id] = job;
			else delete next[id];
		} else if (isDepth(depth)) next[id] = { depth, source: "learner", ...(why ? { reason: why } : {}), updatedAt: now, ...(job ? { exams: job } : {}) };
	}
	return sanitizeSkillDepths(next);
}

/** A job's conditions: replaces held ones unless the learner set them. Pure. */
export function withJobConditions(held: unknown, incoming: Omit<ExamConditions, "source" | "updatedAt">, source: Exclude<DepthSource, "learner">, now: string): ExamConditions | undefined {
	const h = sanitizeExamConditions(held) ?? undefined;
	if (h?.source === "learner") return h;
	return sanitizeExamConditions({ ...incoming, source, updatedAt: now }) ?? h;
}
