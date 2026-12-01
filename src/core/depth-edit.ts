/**
 * Class redesign phase 1, stream S5 (2026-11-30): editing depth and exam conditions by hand — the class page's depth
 * pill and conditions form, and Short question's `skill_depth_set` / `assessment_conditions_set`. PURE, browser-safe.
 *
 * Builds on the contract in `depth.ts`; adds only readers, the learner's edit rules and the words the page shows.
 * Every edit by the learner is `source: "learner"`, which no job (the exam weigher) may overwrite.
 */

import {
	DEFAULT_FORMAT,
	DEPTHS,
	DEPTH_LABELS,
	type Depth,
	type DepthSource,
	type ExamConditions,
	type FormatMix,
	type ResolvedDepth,
	type SkillDepth,
	type SkillDepths,
} from "./depth.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T/;
const isIso = (v: unknown): v is string => typeof v === "string" && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));

export const isDepth = (v: unknown): v is Depth => typeof v === "string" && (DEPTHS as readonly string[]).includes(v);
const isSource = (v: unknown): v is DepthSource => v === "estimated" || v === "exams" || v === "learner";

/** Skills a class (or one assessment) holds a depth for, at most. */
export const SKILL_DEPTHS_MAX = 400;
export const DEPTH_REASON_MAX = 200;
export const AIDS_MAX = 12;
export const GIVEN_FORMULAS_MAX = 30;
export const ITEM_TEXT_MAX = 80;
export const MINUTES_MAX = 600;

const line = (raw: unknown, max: number): string => (typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** A stored `skillDepths` read defensively: a malformed entry is dropped. */
export function readSkillDepths(raw: unknown): SkillDepths {
	if (!isObj(raw)) return {};
	const out: SkillDepths = {};
	for (const [id, e] of Object.entries(raw)) {
		if (Object.keys(out).length >= SKILL_DEPTHS_MAX) break;
		if (!id || !isObj(e) || !isDepth(e.depth) || !isSource(e.source) || !isIso(e.updatedAt)) continue;
		const reason = line(e.reason, DEPTH_REASON_MAX);
		out[id] = { depth: e.depth, source: e.source, ...(reason ? { reason } : {}), updatedAt: e.updatedAt };
	}
	return out;
}

const share = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** A format mix from shares that sum to 1, or to 100 (percentages), normalised to sum 1. Null when it cannot be read. */
export function readFormatMix(raw: unknown): FormatMix | null {
	if (!isObj(raw)) return null;
	const open = share(raw.open);
	const mc = share(raw.mc);
	const other = raw.other === undefined ? 0 : share(raw.other);
	if (open === null || mc === null || other === null) return null;
	const sum = open + mc + other;
	if (sum <= 0) return null;
	// shares (sum 1) or percentages (sum 100), each within a rounding slack
	const scale = Math.abs(sum - 1) <= 0.02 ? 1 : Math.abs(sum - 100) <= 2 ? 100 : null;
	if (scale === null) return null;
	const r = (n: number) => Math.round((n / sum) * 100) / 100;
	const o = r(open);
	const m = r(mc);
	const x = other > 0 ? Math.max(0, Math.round((1 - o - m) * 100) / 100) : 0;
	return { open: o, mc: m, ...(x > 0 ? { other: x } : {}) };
}

const list = (raw: unknown, max: number): string[] | null => {
	if (!Array.isArray(raw)) return null;
	const items = raw.map((s) => line(s, ITEM_TEXT_MAX)).filter(Boolean);
	return [...new Set(items)].slice(0, max);
};

/** Stored conditions read defensively; undefined when there is nothing valid. */
export function readConditions(raw: unknown): ExamConditions | undefined {
	if (!isObj(raw) || !isSource(raw.source) || !isIso(raw.updatedAt)) return undefined;
	const aids = list(raw.aids, AIDS_MAX);
	const givenFormulas = list(raw.givenFormulas, GIVEN_FORMULAS_MAX);
	const minutes = typeof raw.minutes === "number" && Number.isFinite(raw.minutes) && raw.minutes > 0 ? Math.min(MINUTES_MAX, Math.round(raw.minutes)) : undefined;
	const format = readFormatMix(raw.format);
	const reason = line(raw.reason, DEPTH_REASON_MAX);
	return {
		...(aids && aids.length > 0 ? { aids } : {}),
		...(givenFormulas && givenFormulas.length > 0 ? { givenFormulas } : {}),
		...(minutes ? { minutes } : {}),
		...(typeof raw.showWork === "boolean" ? { showWork: raw.showWork } : {}),
		...(format ? { format } : {}),
		source: raw.source,
		...(reason ? { reason } : {}),
		updatedAt: raw.updatedAt,
	};
}

// ─── the learner's edit of depths ───────────────────────────────────────────

/** Apply depth edits (`null` = remove the entry, back to what the class or the default says) as the learner's own. Pure. */
export function editSkillDepths(held: unknown, edits: Record<string, Depth | null>, now: string, reason?: string): SkillDepths {
	const next = readSkillDepths(held);
	const why = line(reason, DEPTH_REASON_MAX);
	for (const [id, depth] of Object.entries(edits)) {
		if (depth === null) delete next[id];
		else next[id] = { depth, source: "learner", ...(why ? { reason: why } : {}), updatedAt: now };
	}
	return next;
}

/** One skill's stored entry, or null. */
export const depthEntry = (held: unknown, id: string): SkillDepth | null => readSkillDepths(held)[id] ?? null;

export function sameDepthEntry(a: SkillDepth | null | undefined, b: SkillDepth | null | undefined): boolean {
	if (!a || !b) return !a && !b;
	return a.depth === b.depth && a.source === b.source && a.updatedAt === b.updatedAt;
}

// ─── the learner's edit of conditions ───────────────────────────────────────

/** What an edit of conditions may carry; `null` clears a field. */
export interface ConditionsEdit {
	aids?: string[] | null;
	givenFormulas?: string[] | null;
	minutes?: number | null;
	showWork?: boolean | null;
	format?: FormatMix | null;
	/** The learner's words behind the change, short. */
	reason?: string;
}

/** Check an edit from the API or a tool. Strict: a wrong type is refused with the reason, never dropped silently. */
export function parseConditionsEdit(raw: unknown): { ok: true; edit: ConditionsEdit } | { ok: false; error: string } {
	if (!isObj(raw)) return { ok: false, error: "conditions must be an object" };
	const edit: ConditionsEdit = {};
	for (const key of ["aids", "givenFormulas"] as const) {
		const v = raw[key];
		if (v === undefined) continue;
		if (v === null) edit[key] = null;
		else {
			const items = list(v, key === "aids" ? AIDS_MAX : GIVEN_FORMULAS_MAX);
			if (!items) return { ok: false, error: `${key} must be a list of short texts` };
			edit[key] = items;
		}
	}
	if (raw.minutes !== undefined) {
		if (raw.minutes === null) edit.minutes = null;
		else if (typeof raw.minutes === "number" && Number.isFinite(raw.minutes) && raw.minutes >= 1 && raw.minutes <= MINUTES_MAX) edit.minutes = Math.round(raw.minutes);
		else return { ok: false, error: `minutes must be a number from 1 to ${MINUTES_MAX}` };
	}
	if (raw.showWork !== undefined) {
		if (raw.showWork === null || typeof raw.showWork === "boolean") edit.showWork = raw.showWork;
		else return { ok: false, error: "showWork must be true or false" };
	}
	if (raw.format !== undefined) {
		if (raw.format === null) edit.format = null;
		else {
			const mix = readFormatMix(raw.format);
			if (!mix) return { ok: false, error: "format needs open and mc shares (and optionally other) that add up to 1, or to 100 as percentages" };
			edit.format = mix;
		}
	}
	const reason = line(raw.reason, DEPTH_REASON_MAX);
	if (reason) edit.reason = reason;
	return { ok: true, edit };
}

/** Does the edit change any field (a reason alone is not an edit)? */
export const hasConditionsEdit = (e: ConditionsEdit): boolean => (["aids", "givenFormulas", "minutes", "showWork", "format"] as const).some((k) => e[k] !== undefined);

/** Conditions with an edit applied over them, as the learner's own (fields present replace, `null` clears). Undefined when
 *  nothing is left to hold. Pure. */
export function applyConditionsEdit(prev: ExamConditions | undefined, edit: ConditionsEdit, now: string, reason?: string): ExamConditions | undefined {
	const next: Omit<ExamConditions, "source" | "updatedAt" | "reason"> = {
		...(prev?.aids ? { aids: prev.aids } : {}),
		...(prev?.givenFormulas ? { givenFormulas: prev.givenFormulas } : {}),
		...(prev?.minutes ? { minutes: prev.minutes } : {}),
		...(prev?.showWork !== undefined ? { showWork: prev.showWork } : {}),
		...(prev?.format ? { format: prev.format } : {}),
	};
	for (const key of ["aids", "givenFormulas"] as const) {
		const v = edit[key];
		if (v === undefined) continue;
		if (v === null || v.length === 0) delete next[key];
		else next[key] = v;
	}
	if (edit.minutes !== undefined) {
		if (edit.minutes === null) delete next.minutes;
		else next.minutes = edit.minutes;
	}
	if (edit.showWork !== undefined) {
		if (edit.showWork === null) delete next.showWork;
		else next.showWork = edit.showWork;
	}
	if (edit.format !== undefined) {
		if (edit.format === null) delete next.format;
		else next.format = edit.format;
	}
	if (Object.keys(next).length === 0) return undefined;
	const why = line(edit.reason ?? reason, DEPTH_REASON_MAX);
	return { ...next, source: "learner", ...(why ? { reason: why } : {}), updatedAt: now };
}

export function sameConditions(a: ExamConditions | undefined | null, b: ExamConditions | undefined | null): boolean {
	return JSON.stringify(readConditions(a) ?? null) === JSON.stringify(readConditions(b) ?? null);
}

// ─── words ──────────────────────────────────────────────────────────────────

const pct = (n: number) => `${Math.round(n * 100)}%`;

/** "Open response", "Mostly open response", "Multiple choice", "Mixed formats". Pure. */
export function formatLabel(mix: FormatMix): string {
	if (mix.open >= 0.9) return "Open response";
	if (mix.open >= 0.6) return "Mostly open response";
	if (mix.mc >= 0.9) return "Multiple choice";
	if (mix.mc >= 0.6) return "Mostly multiple choice";
	return "Mixed formats";
}

/** The format as a sentence for a card or a tool result: "85% open response, 15% multiple choice". Pure. */
export function formatShares(mix: FormatMix): string {
	return [`${pct(mix.open)} open response`, `${pct(mix.mc)} multiple choice`, ...(mix.other ? [`${pct(mix.other)} other`] : [])].join(", ");
}

/** "Open response · formula sheet · 90 min · show work", or "" when nothing is known. Pure. */
export function conditionsSummary(c: Pick<ExamConditions, "aids" | "minutes" | "showWork" | "format"> | undefined | null): string {
	if (!c) return "";
	return [c.format ? formatLabel(c.format) : null, ...(c.aids ?? []), c.minutes ? `${c.minutes} min` : null, c.showWork ? "show work" : null].filter(Boolean).join(" · ");
}

/** The summary with its provenance: "Open response · formula sheet · 90 min · est." when the conditions are a guess. Pure. */
export function conditionsRowText(c: ExamConditions | undefined | null): string {
	const text = conditionsSummary(c);
	return text && c?.source === "estimated" ? `${text} · est.` : text;
}

/** The format choices the edit form offers, each a mix (the stored mix of an exam is rarely round, so a stored one that
 *  is none of these is kept as it is until another is chosen). */
export const FORMAT_CHOICES: ReadonlyArray<{ id: string; label: string; mix: FormatMix }> = [
	{ id: "open", label: "Open response", mix: { open: 1, mc: 0 } },
	{ id: "mostly-open", label: "Mostly open response", mix: { open: 0.8, mc: 0.2 } },
	{ id: "mixed", label: "Mixed", mix: { open: 0.5, mc: 0.5 } },
	{ id: "mostly-mc", label: "Mostly multiple choice", mix: { open: 0.2, mc: 0.8 } },
	{ id: "mc", label: "Multiple choice", mix: { open: 0, mc: 1 } },
];

/** A line per field for a change card. Pure. */
export function conditionsLines(c: ExamConditions | undefined | null): string[] {
	if (!c) return [];
	return [
		...(c.format ? [formatShares(c.format)] : []),
		...(c.aids && c.aids.length > 0 ? [`Allowed: ${c.aids.join(", ")}`] : []),
		...(c.givenFormulas && c.givenFormulas.length > 0 ? [`Given on the exam: ${c.givenFormulas.join(", ")}`] : []),
		...(c.minutes ? [`${c.minutes} minutes`] : []),
		...(c.showWork === true ? ["Working must be shown"] : c.showWork === false ? ["Working is not required"] : []),
	];
}

/** What a class sits under when its assessment says nothing: the assessment's own conditions, else the class-wide ones. */
export function effectiveConditions(course: { examConditions?: ExamConditions }, assessment?: { conditions?: ExamConditions }): { conditions: ExamConditions | undefined; from: "assessment" | "class" | "none" } {
	const own = readConditions(assessment?.conditions);
	if (own) return { conditions: own, from: "assessment" };
	const wide = readConditions(course.examConditions);
	return wide ? { conditions: wide, from: "class" } : { conditions: undefined, from: "none" };
}

/** The format mix a session would use for these conditions (the contract's default when none). */
export const formatOrDefault = (c: ExamConditions | undefined): FormatMix => c?.format ?? DEFAULT_FORMAT;

/** "Apply" or "Apply · est." — the pill on a skill row. Pure. */
export function depthPillText(r: Pick<ResolvedDepth, "depth" | "source">): string {
	return r.source === "estimated" ? `${DEPTH_LABELS[r.depth]} · est.` : DEPTH_LABELS[r.depth];
}

/** One line on where a skill's depth came from, for the row's detail. Pure. */
export function depthSourceLine(r: ResolvedDepth): string {
	const where = r.from === "assessment" ? " (for this assessment)" : "";
	if (r.source === "learner") return `Set by you${where}${r.reason ? `: ${r.reason}` : ""}`;
	if (r.source === "exams") return `From the exams${where}${r.reason ? `: ${r.reason}` : ""}`;
	return `Estimated${where}: ${r.reason ?? (r.from === "default" ? "no exam evidence yet" : "not confirmed by the exams")}`;
}
