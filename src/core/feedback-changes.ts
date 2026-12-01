/**
 * Feedback changes anything (class redesign phase 1, stream S4, 2026-11-30; owner: "if the student doesn't like something
 * about the teaching style, the depth, anything really, the feedback is supposed to be able to change it … the student
 * shouldn't have to go in there and change it themselves even though they gave feedback on it"). PURE, browser-safe.
 *
 * ONE change vocabulary for every way the learner gives feedback (the session's Feedback button, feedback typed in a
 * session's chat, Short question). Each kind reuses a store that already exists; nothing here invents a new one:
 *
 *   note         add a class teaching note (WP11), in the learner's words; `mode` limits it to one kind of session
 *   note_edit    change one (found by its text as the <class-notes> block quotes it, or its id)
 *   note_remove  remove one
 *   setting      pace, difficulty (problem size), material or language of the class (class_update's fields); pace and
 *                difficulty are also the SESSION's own settings, so "only this session" can change them
 *   focus        skills first / skipped / back to normal (WP11 skill_focus_set)
 *   depth        how deep the class (or one assessment) needs some skills (S5 skill_depth_set)
 *   conditions   how an assessment (or every exam of the class) is sat (S5 assessment_conditions_set)
 *   profile      the GLOBAL learner profile ("How I learn best", Settings → Learner): only when the learner says it holds
 *                for all their classes; it never overrides a class setting
 *
 * The agent maps the learner's words to a list of these in ONE tool call (agent/tools/class-facts.ts feedback_apply) in
 * the turn it already answers in — no extra model call. This module parses and plans that list; server/feedback-apply.ts
 * writes it through the existing writers, and every write is a change card with Undo (grouped: "Applied 3 changes · Undo
 * all").
 */

import { isClassMaterial, isTeachingNoteMode, NOTE_TEXT_MAX, cleanNoteText, type TeachingNoteMode } from "./class-notes.ts";
import { PACES } from "./pace.ts";
import { DIFFICULTIES, isDifficulty } from "./difficulty.ts";
import { isLessonLanguage } from "./language.ts";
import { DEPTHS, depthRank, type Depth, type SkillDepth } from "./depth.ts";
import { hasConditionsEdit, parseConditionsEdit, type ConditionsEdit } from "./depth-edit.ts";
import { LEARNER_NOTE_MAX } from "./learner.ts";
import { sameTitle } from "./assessments.ts";

export const FEEDBACK_APPLY_TOOL = "feedback_apply";

export const FEEDBACK_CHANGE_KINDS = ["note", "note_edit", "note_remove", "setting", "focus", "depth", "conditions", "profile"] as const;
export type FeedbackChangeKind = (typeof FEEDBACK_CHANGE_KINDS)[number];

/** The class settings feedback may change (a subset of class_update's: title and folder are not about teaching). */
export const FEEDBACK_SETTING_FIELDS = ["pace", "difficulty", "material", "language"] as const;
export type FeedbackSettingField = (typeof FEEDBACK_SETTING_FIELDS)[number];
/** The settings a session has of its own (stamped at birth, read every turn): "only this session" can change these. */
export const SESSION_SETTING_FIELDS = ["pace", "difficulty"] as const;
export type SessionSettingField = (typeof SESSION_SETTING_FIELDS)[number];

/** The most changes one feedback may carry. */
export const FEEDBACK_CHANGES_MAX = 12;
/** One profile line's most characters (the whole note holds LEARNER_NOTE_MAX). */
export const PROFILE_LINE_MAX = 300;
/** The most skills one change may name, and the longest reference (an id, a name, a title, a quoted note) (S4 review 11). */
export const FEEDBACK_SKILLS_MAX = 40;
export const FEEDBACK_REF_MAX = 200;

export type FeedbackScope = "class" | "session";

export type FeedbackChange =
	| { kind: "note"; text: string; mode?: TeachingNoteMode }
	/** `note`: the existing note's text (as quoted to the session) or its id. `mode: null` = every session. */
	| { kind: "note_edit"; note: string; text?: string; mode?: TeachingNoteMode | null }
	| { kind: "note_remove"; note: string }
	| { kind: "setting"; field: FeedbackSettingField; value: string | null }
	/** `skills`: ids or names. */
	| { kind: "focus"; skills: string[]; state: "focus" | "skip" | "normal" }
	/** `depth: null` takes the learner's own entry off. `assessment`: an id or a title. */
	| { kind: "depth"; skills: string[]; depth: Depth | null; assessment?: string; reason?: string }
	/** `edit: null` removes every condition. */
	| { kind: "conditions"; assessment?: string; edit: ConditionsEdit | null }
	| { kind: "profile"; text: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? [...new Set((v as string[]).map((x) => x.trim()).filter(Boolean))] : undefined);
/** S4 review 11: a reference too long to be one is refused, not cut. */
const refTooLong = (...refs: Array<string | undefined>): boolean => refs.some((r) => r !== undefined && r.length > FEEDBACK_REF_MAX);
const skillsError = (skills: string[] | undefined): string | null =>
	!skills || skills.length === 0 ? "name the skills (ids or names)" : skills.length > FEEDBACK_SKILLS_MAX ? `at most ${FEEDBACK_SKILLS_MAX} skills in one change` : refTooLong(...skills) ? `a skill reference holds at most ${FEEDBACK_REF_MAX} characters` : null;

/** Is `value` a valid value for a setting field (null: back to the default; language has no default to go back to)? */
export function settingValueError(field: FeedbackSettingField, value: unknown): string | null {
	if (value === null) return field === "language" ? "language must be en or nb" : null;
	switch (field) {
		case "pace":
			return PACES.some((p) => p.id === value) ? null : `pace must be ${PACES.map((p) => p.id).join(", ")}, or null for the default`;
		case "difficulty":
			return isDifficulty(value) ? null : `difficulty must be ${DIFFICULTIES.map((d) => d.id).join(", ")}, or null for the default`;
		case "material":
			return isClassMaterial(value) ? null : "material must be reasoning, memorization or mixed, or null for the default (mixed)";
		case "language":
			return isLessonLanguage(value) ? null : "language must be en or nb";
	}
}

/** One change from the tool's flat input object, strictly: the first problem is the error. Pure. */
export function parseFeedbackChange(raw: unknown): { ok: true; change: FeedbackChange } | { ok: false; error: string } {
	if (!isObj(raw)) return { ok: false, error: "a change must be an object" };
	const kind = raw.kind;
	const fail = (error: string) => ({ ok: false as const, error: `${String(kind)}: ${error}` });
	const mode = (v: unknown): { ok: true; mode: TeachingNoteMode | null | undefined } | { ok: false } =>
		v === undefined ? { ok: true, mode: undefined } : v === null || v === "all" ? { ok: true, mode: null } : isTeachingNoteMode(v) ? { ok: true, mode: v } : { ok: false };
	switch (kind) {
		case "note": {
			const text = cleanNoteText(raw.text);
			if (!text) return fail("give the note's text, in the learner's words");
			if (typeof raw.text === "string" && raw.text.trim().length > NOTE_TEXT_MAX) return fail(`a note holds at most ${NOTE_TEXT_MAX} characters`);
			const m = mode(raw.mode);
			if (!m.ok) return fail("mode must be all, learn, practice or review");
			return { ok: true, change: { kind, text, ...(m.mode ? { mode: m.mode } : {}) } };
		}
		case "note_edit": {
			const note = str(raw.note);
			if (!note) return fail("give the note to change (its text as quoted, or its id)");
			if (note.length > NOTE_TEXT_MAX) return fail(`the note reference holds at most ${NOTE_TEXT_MAX} characters`);
			const text = raw.text === undefined ? undefined : cleanNoteText(raw.text);
			if (text === "") return fail("the new text is empty (to drop the note, use note_remove)");
			// S4 review 11: as strict as a new note (never cut short silently)
			if (typeof raw.text === "string" && raw.text.trim().length > NOTE_TEXT_MAX) return fail(`a note holds at most ${NOTE_TEXT_MAX} characters`);
			const m = mode(raw.mode);
			if (!m.ok) return fail("mode must be all, learn, practice or review");
			if (text === undefined && m.mode === undefined) return fail("give the new text or mode");
			return { ok: true, change: { kind, note, ...(text !== undefined ? { text } : {}), ...(m.mode !== undefined ? { mode: m.mode } : {}) } };
		}
		case "note_remove": {
			const note = str(raw.note);
			if (note && note.length > NOTE_TEXT_MAX) return fail(`the note reference holds at most ${NOTE_TEXT_MAX} characters`);
			return note ? { ok: true, change: { kind, note } } : fail("give the note to remove (its text as quoted, or its id)");
		}
		case "setting": {
			const field = raw.field;
			if (!(FEEDBACK_SETTING_FIELDS as readonly unknown[]).includes(field)) return fail(`field must be ${FEEDBACK_SETTING_FIELDS.join(", ")}`);
			const value = raw.value === undefined ? undefined : raw.value === null ? null : typeof raw.value === "string" ? raw.value.trim() : raw.value;
			if (value === undefined) return fail("give the value (null: back to the default)");
			const err = settingValueError(field as FeedbackSettingField, value);
			return err ? fail(err) : { ok: true, change: { kind, field: field as FeedbackSettingField, value: value as string | null } };
		}
		case "focus": {
			const skills = strList(raw.skills);
			const skillsErr = skillsError(skills);
			if (skillsErr) return fail(skillsErr);
			if (raw.state !== "focus" && raw.state !== "skip" && raw.state !== "normal") return fail("state must be focus, skip or normal");
			return { ok: true, change: { kind, skills: skills!, state: raw.state } };
		}
		case "depth": {
			const skills = strList(raw.skills);
			const skillsErr = skillsError(skills);
			if (skillsErr) return fail(skillsErr);
			const depth = raw.depth === "default" || raw.depth === null ? null : (DEPTHS as readonly unknown[]).includes(raw.depth) ? (raw.depth as Depth) : undefined;
			if (depth === undefined) return fail("depth must be recognize, recall, apply, derive or default");
			const assessment = str(raw.assessment);
			if (refTooLong(assessment)) return fail(`an assessment reference holds at most ${FEEDBACK_REF_MAX} characters`);
			const reason = str(raw.reason);
			return { ok: true, change: { kind, skills: skills!, depth, ...(assessment ? { assessment } : {}), ...(reason ? { reason } : {}) } };
		}
		case "conditions": {
			const assessment = str(raw.assessment);
			if (refTooLong(assessment)) return fail(`an assessment reference holds at most ${FEEDBACK_REF_MAX} characters`);
			if (raw.clearAll === true) return { ok: true, change: { kind, ...(assessment ? { assessment } : {}), edit: null } };
			const fields = ["aids", "givenFormulas", "minutes", "showWork", "format"] as const;
			// S4 review 11: a field to clear that is not one is refused (never silently dropped)
			if (raw.clear !== undefined && !Array.isArray(raw.clear)) return fail(`clear must be a list of ${fields.join(", ")}`);
			const unknownClear = Array.isArray(raw.clear) ? raw.clear.filter((f) => !(fields as readonly unknown[]).includes(f)) : [];
			if (unknownClear.length > 0) return fail(`clear holds ${unknownClear.map((f) => JSON.stringify(f)).join(", ")}: it takes ${fields.join(", ")}`);
			const cleared = Array.isArray(raw.clear) ? (raw.clear as Array<(typeof fields)[number]>) : [];
			const parsed = parseConditionsEdit({
				...Object.fromEntries(fields.filter((f) => raw[f] !== undefined).map((f) => [f, raw[f]])),
				...Object.fromEntries(cleared.map((f) => [f, null])),
				...(str(raw.reason) ? { reason: str(raw.reason) } : {}),
			});
			if (!parsed.ok) return fail(parsed.error);
			if (!hasConditionsEdit(parsed.edit)) return fail("say what changes: aids, givenFormulas, minutes, showWork or format (or clearAll)");
			return { ok: true, change: { kind, ...(assessment ? { assessment } : {}), edit: parsed.edit } };
		}
		case "profile": {
			const text = str(raw.text);
			if (!text) return fail("give the line for the learner's profile, in their words");
			if (text.length > PROFILE_LINE_MAX) return fail(`one profile line holds at most ${PROFILE_LINE_MAX} characters`);
			return { ok: true, change: { kind, text: text.replace(/\s+/g, " ") } };
		}
		default:
			return { ok: false, error: `kind must be one of ${FEEDBACK_CHANGE_KINDS.join(", ")}` };
	}
}

/** What becomes of one change under the feedback's scope. */
export type FeedbackTarget =
	/** the class (and, for pace / difficulty given inside a session, that session's own setting too) */
	| "class"
	/** the session's own pace or difficulty only */
	| "session"
	/** the global learner profile */
	| "global"
	/** stored nowhere: "only this session" for something only the class holds; the tutor just teaches that way */
	| "not-stored";

export interface PlannedChange {
	change: FeedbackChange;
	target: FeedbackTarget;
}

/**
 * Parse a feedback's changes and decide where each goes. Pure. Refused (with the reason, so the agent can correct the
 * call) when a change is malformed, when there are none or too many, or when two changes edit the same thing (the second
 * would hide the first from its own Undo). `inSession`: given in a class session (Short question has no session settings).
 *
 *   scope "class":   everything to the class; pace / difficulty also to the session itself (inSession); profile global
 *   scope "session": pace / difficulty to the session only; everything else is stored nowhere (the tutor adapts)
 */
export function planFeedback(rawChanges: unknown, scope: FeedbackScope, inSession: boolean): { ok: true; plan: PlannedChange[] } | { ok: false; error: string } {
	if (!Array.isArray(rawChanges) || rawChanges.length === 0) return { ok: false, error: "give at least one change" };
	if (rawChanges.length > FEEDBACK_CHANGES_MAX) return { ok: false, error: `at most ${FEEDBACK_CHANGES_MAX} changes in one call` };
	if (scope === "session" && !inSession) return { ok: false, error: "scope session needs a session: Short question changes the class" };
	const plan: PlannedChange[] = [];
	for (const [i, raw] of rawChanges.entries()) {
		const parsed = parseFeedbackChange(raw);
		if (!parsed.ok) return { ok: false, error: `change ${i + 1}: ${parsed.error}` };
		const c = parsed.change;
		const sessionField = c.kind === "setting" && (SESSION_SETTING_FIELDS as readonly string[]).includes(c.field);
		const target: FeedbackTarget = scope === "session" ? (sessionField && inSession ? "session" : "not-stored") : c.kind === "profile" ? "global" : "class";
		plan.push({ change: c, target });
	}
	const seen = new Set<string>();
	for (const { change: c, target } of plan) {
		if (target === "not-stored") continue;
		const keys =
			c.kind === "setting"
				? [`setting:${c.field}`]
				: c.kind === "focus"
					? c.skills.map((s) => `focus:${s.toLowerCase()}`)
					: c.kind === "depth"
						? c.skills.map((s) => `depth:${(c.assessment ?? "").toLowerCase()}:${s.toLowerCase()}`)
						: c.kind === "conditions"
							? [`conditions:${(c.assessment ?? "").toLowerCase()}`]
							: c.kind === "note_edit" || c.kind === "note_remove"
								? [`note:${c.note.toLowerCase()}`]
								: c.kind === "profile"
									? ["profile"]
									: [];
		for (const k of keys) {
			if (seen.has(k)) return { ok: false, error: `two changes edit the same thing (${k.replace(/:+$/, "")}): merge them into one` };
			seen.add(k);
		}
	}
	return { ok: true, plan };
}

// ─── reading the learner's references against the class ─────────────────────

const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").replace(/\s+/g, " ").trim();

/** Skill references (ids or names) to the class's skill ids; `unknown` lists what matched nothing. Pure. */
export function resolveSkillRefs(refs: readonly string[], skills: ReadonlyArray<{ id: string; name: string }>): { ids: string[]; unknown: string[] } {
	const ids: string[] = [];
	const unknown: string[] = [];
	for (const ref of refs) {
		const hit = skills.find((s) => s.id === ref) ?? skills.find((s) => fold(s.name) === fold(ref));
		if (hit) {
			if (!ids.includes(hit.id)) ids.push(hit.id);
		} else unknown.push(ref);
	}
	return { ids, unknown };
}

/** An assessment reference (an id or a title) to its id; null when none or several match. Pure. */
export function resolveAssessmentRef(ref: string, assessments: ReadonlyArray<{ id: string; title: string }>): string | null {
	const byId = assessments.find((a) => a.id === ref);
	if (byId) return byId.id;
	const same = assessments.filter((a) => sameTitle(a.title, ref));
	return same.length === 1 ? same[0]!.id : null;
}

/** A note reference (its id, its text as quoted, or a unique part of it of 8+ characters) to the note's id. Pure. */
export function resolveNoteRef(ref: string, notes: ReadonlyArray<{ id: string; text: string }>): string | null {
	const byId = notes.find((n) => n.id === ref);
	if (byId) return byId.id;
	const key = fold(ref);
	const exact = notes.filter((n) => fold(n.text) === key);
	if (exact.length === 1) return exact[0]!.id;
	if (key.length < 8) return null;
	const part = notes.filter((n) => fold(n.text).includes(key));
	return part.length === 1 ? part[0]!.id : null;
}

/** What the exams say about one skill's depth in one layer (an assessment's override, or the class): the layer's own
 *  exams entry, or the exams result a learner entry keeps under itself (`exams`). Null when that layer has no exam
 *  evidence. Pure. */
export function examEvidenceOf(entry: SkillDepth | null | undefined): { depth: Depth; reason?: string } | null {
	if (!entry) return null;
	const e = entry.source === "exams" ? entry : entry.source === "learner" && entry.exams?.source === "exams" ? entry.exams : null;
	return e ? { depth: e.depth, ...(e.reason ? { reason: e.reason } : {}) } : null;
}

/** Owner rule (over-teach rather than under-teach): the skills a depth edit LOWERS below what the exams say. `evidence`
 *  per skill: the effective exam evidence before the edit (the assessment's, else the class's: server/class-depth.ts reads
 *  it). The change is applied anyway (the learner asked), but they are told ("the 2024 exam asks to derive this — lowered
 *  anyway, say so if you want it back"). Pure. */
export function loweredBelowExams(evidence: Readonly<Record<string, { depth: Depth; reason?: string } | null>>, depth: Depth | null): Array<{ skillId: string; exams: Depth; reason?: string }> {
	if (depth === null) return [];
	return Object.entries(evidence).flatMap(([skillId, e]) => (e && depthRank(e.depth) > depthRank(depth) ? [{ skillId, exams: e.depth, ...(e.reason ? { reason: e.reason } : {}) }] : []));
}

/** S4 review 2: the things one resolved change edits, by canonical id (after names, titles and quoted notes are read
 *  against the class): two changes of one feedback may not edit the same thing (the later would hide the earlier from its
 *  own Undo, and "Undo all" would never hold). Pure. */
export function changeTargetKeys(op: { op: string; field?: string; ids?: readonly string[]; id?: string; assessmentId?: string }): string[] {
	switch (op.op) {
		case "setting":
			return [`setting:${op.field}`];
		case "session-setting":
			return [`session-setting:${op.field}`];
		case "focus":
			return (op.ids ?? []).map((id) => `focus:${id}`);
		case "depth":
			return (op.ids ?? []).map((id) => `depth:${op.assessmentId ?? ""}:${id}`);
		case "conditions":
			return [`conditions:${op.assessmentId ?? ""}`];
		case "note-edit":
		case "note-remove":
			return [`note:${op.id}`];
		case "profile":
			return ["profile"];
		default:
			return [];
	}
}

/** The global learner note with one line added (it never replaces what the learner wrote), or null when it would not fit. */
export function profileWithLine(note: string | undefined, line: string): string | null {
	const prev = note?.trim() ?? "";
	if (prev.split("\n").some((l) => fold(l) === fold(line))) return prev;
	const next = prev ? `${prev}\n${line}` : line;
	return next.length <= LEARNER_NOTE_MAX ? next : null;
}

/** One change in a few words (what "only this session" left unstored, for the tool's reply). Pure. */
export function changeWords(c: FeedbackChange): string {
	switch (c.kind) {
		case "note":
			return `the note ${JSON.stringify(c.text)}`;
		case "note_edit":
			return `a change to the note ${JSON.stringify(c.note)}`;
		case "note_remove":
			return `removing the note ${JSON.stringify(c.note)}`;
		case "setting":
			return `${c.field} ${c.value ?? "default"}`;
		case "focus":
			return `${c.state} for ${c.skills.join(", ")}`;
		case "depth":
			return `depth ${c.depth ?? "default"} for ${c.skills.join(", ")}${c.assessment ? ` (${c.assessment})` : ""}`;
		case "conditions":
			return `how ${c.assessment ?? "the exams"} ${c.assessment ? "is" : "are"} sat`;
		case "profile":
			return `the profile line ${JSON.stringify(c.text)}`;
	}
}
