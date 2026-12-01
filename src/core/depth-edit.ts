/**
 * Class redesign phase 1, stream S5 (2026-11-30): editing depth and exam conditions by hand — the class page's depth
 * pill and conditions form, and Short question's `skill_depth_set` / `assessment_conditions_set`. PURE, browser-safe.
 *
 * Reading, capping, syncing and the writers live in `depth-data.ts` (S1): stored depths and conditions are read with
 * `sanitizeSkillDepths` / `sanitizeExamConditions`, the learner's depth edit is `editSkillDepths`. This file adds only
 * what that one lacks: the strict check of a conditions edit from the API or a tool and its application, the comparers
 * Undo needs, and the words the page shows. Every edit by the learner is `source: "learner"`, which no job overwrites.
 */

import { DEFAULT_FORMAT, DEPTH_LABELS, resolveConditions, type ExamConditions, type FormatMix, type ResolvedDepth, type SkillDepth } from "./depth.ts";
import { AID_CHARS, AIDS_MAX, DEPTH_REASON_MAX, OTHER_KINDS_CHARS, GIVEN_FORMULA_CHARS, GIVEN_FORMULAS_MAX, MINUTES_MAX, sanitizeExamConditions, sanitizeSkillDepths } from "./depth-data.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const line = (raw: unknown, max: number): string => (typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, max) : "");
const share = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** A format mix the learner or a tool gave, checked strictly: shares that sum to 1, or to 100 (percentages), normalised
 *  to sum 1. Null when it cannot be read (unlike the stored-value reader `sanitizeFormatMix`, a mix that adds up to
 *  neither is refused rather than rescaled). */
export function parseFormatMix(raw: unknown): FormatMix | null {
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
	const kinds = x > 0 ? line(raw.otherKinds, OTHER_KINDS_CHARS) : "";
	return { open: o, mc: m, ...(x > 0 ? { other: x } : {}), ...(kinds ? { otherKinds: kinds } : {}) };
}

const list = (raw: unknown, max: number, chars: number): string[] | null => {
	if (!Array.isArray(raw)) return null;
	const items = raw.map((s) => line(s, chars)).filter(Boolean);
	return [...new Set(items)].slice(0, max);
};

// ─── the learner's edit of depths (the writer is depth-data.ts editSkillDepths) ─

/** One skill's stored entry, or null. */
export const depthEntry = (held: unknown, id: string): SkillDepth | null => sanitizeSkillDepths(held)[id] ?? null;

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
			const items = key === "aids" ? list(v, AIDS_MAX, AID_CHARS) : list(v, GIVEN_FORMULAS_MAX, GIVEN_FORMULA_CHARS);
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
			const mix = parseFormatMix(raw.format);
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
	return JSON.stringify(sanitizeExamConditions(a) ?? null) === JSON.stringify(sanitizeExamConditions(b) ?? null);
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
	return [`${pct(mix.open)} open response`, `${pct(mix.mc)} multiple choice`, ...(mix.other ? [`${pct(mix.other)} other${mix.otherKinds ? ` (${mix.otherKinds})` : ""}`] : [])].join(", ");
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

/** What an assessment is sat under: its own conditions and the class-wide ones resolved per field (core/depth.ts
 *  resolveConditions: the learner's own first at either level, then the exams', then an estimate). `from`: whether the
 *  assessment has conditions of its own. */
export function effectiveConditions(course: { examConditions?: ExamConditions }, assessment?: { conditions?: ExamConditions | null }): { conditions: ExamConditions | undefined; from: "assessment" | "class" | "none" } {
	const own = sanitizeExamConditions(assessment?.conditions);
	const wide = sanitizeExamConditions(course.examConditions);
	const conditions = resolveConditions(wide, own);
	return { conditions, from: own ? "assessment" : wide ? "class" : "none" };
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
