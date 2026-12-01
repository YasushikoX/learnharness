import type { CourseRecord } from "../core/contracts.ts";
import { courseAssessments, isTombstone, readAssessmentEntries, sanitizeAssessment, upsertEntry, type Assessment, type AssessmentEntry } from "../core/assessments.ts";
import type { Depth, ExamConditions, SkillDepth } from "../core/depth.ts";
import { editSkillDepths, isDepth, sanitizeExamConditions, sanitizeSkillDepths } from "../core/depth-data.ts";
import { applyConditionsEdit, depthEntry, hasConditionsEdit, parseConditionsEdit, sameConditions, sameDepthEntry, type ConditionsEdit } from "../core/depth-edit.ts";
import { stampAfter, updateAssessment, writeAssessmentEntries } from "./assessments.ts";
import { stores } from "./stores.ts";

/**
 * The learner's own depth and exam conditions (class redesign phase 1, stream S5, 2026-11-30; docs/courses.md "Class
 * redesign phase 1"). The class page's depth control and conditions form, and Short question's `skill_depth_set` /
 * `assessment_conditions_set`, all write through here as `source: "learner"` — which no job (the exam weigher) overwrites.
 * Every write returns the change a card (or the page's inline note) shows with Undo; Undo is offered, and applied, only
 * while the class still holds exactly what the change wrote.
 */

type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

/** One depth change: each edited skill's entry before and after (null: none). `assessmentId`: the override on one
 *  assessment; absent: the class's own depth. */
export interface DepthChangeRecord {
	assessmentId?: string;
	before: Record<string, SkillDepth | null>;
	after: Record<string, SkillDepth | null>;
}

/** One conditions change: the class-wide default, or one assessment's. */
export interface ConditionsChangeRecord {
	assessmentId?: string;
	before: ExamConditions | null;
	after: ExamConditions | null;
}

const fail = (status: number, error: string): { ok: false; status: number; error: string } => ({ ok: false, status, error });

/** An assessment as it is stored: the old exam date, read as an item, becomes a stored one first (the learner's edit of
 *  it, as the page's own edit does). */
function storedAssessment(courseId: string, id: string): Result<Assessment> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return fail(404, "Unknown course");
	const found = courseAssessments(course).find((a) => a.id === id);
	if (!found) return fail(404, "Unknown assessment");
	if (!found.legacy) return { ok: true, value: found };
	const out = updateAssessment(courseId, id, { title: found.title }, "manual");
	return out.ok && out.value.after ? { ok: true, value: out.value.after } : fail(409, "Could not save the exam date as an item first");
}

function writeAssessmentFields(courseId: string, item: Assessment, fields: { skillDepths?: Record<string, SkillDepth>; conditions?: ExamConditions }): CourseRecord | null {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return null;
	const next: Assessment = { ...item, updatedAt: stampAfter(item.updatedAt) };
	delete next.skillDepths;
	delete next.conditions;
	if (fields.skillDepths && Object.keys(fields.skillDepths).length > 0) next.skillDepths = fields.skillDepths;
	if (fields.conditions) next.conditions = fields.conditions;
	return writeAssessmentEntries(courseId, upsertEntry<AssessmentEntry>(readAssessmentEntries(course.assessments), next));
}

const liveAssessment = (course: CourseRecord, id: string): Assessment | null => {
	const e = readAssessmentEntries(course.assessments).find((x) => x.id === id);
	return e && !isTombstone(e) ? sanitizeAssessment(e) : null;
};

// ─── depths ─────────────────────────────────────────────────────────────────

/** Parse the API's / a tool's edits: skill id → depth, or null to take the entry off. */
export function parseDepthEdits(raw: unknown): Result<Record<string, Depth | null>> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail(400, "edits must be an object of skill id → depth");
	const out: Record<string, Depth | null> = {};
	for (const [id, d] of Object.entries(raw)) {
		if (d === null) out[id] = null;
		else if (isDepth(d)) out[id] = d;
		else return fail(400, `${JSON.stringify(d)} is not a depth: use recognize, recall, apply or derive, or null`);
	}
	if (Object.keys(out).length === 0) return fail(400, "name at least one skill");
	return { ok: true, value: out };
}

/** Set (or take off, `null`) the learner's depth for some skills of the class, or of one assessment. */
export function setSkillDepths(courseId: string, edits: Record<string, Depth | null>, opts: { assessmentId?: string; reason?: string } = {}): Result<{ change: DepthChangeRecord; course: CourseRecord; assessmentTitle?: string }> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return fail(404, "Unknown course");
	const ids = Object.keys(edits);
	if (ids.length === 0) return fail(400, "name at least one skill");
	const unknown = ids.filter((id) => !course.skills.includes(id));
	if (unknown.length > 0) return fail(400, `not a skill of this class: ${unknown.join(", ")}`);
	const now = stampAfter();
	if (opts.assessmentId) {
		const item = storedAssessment(courseId, opts.assessmentId);
		if (!item.ok) return item;
		const held = item.value.skillDepths;
		const next = editSkillDepths(held, edits, now, opts.reason);
		const out = writeAssessmentFields(courseId, item.value, { skillDepths: next, ...(item.value.conditions ? { conditions: item.value.conditions } : {}) });
		if (!out) return fail(404, "Unknown course");
		const change: DepthChangeRecord = { assessmentId: item.value.id, before: Object.fromEntries(ids.map((id) => [id, depthEntry(held, id)])), after: Object.fromEntries(ids.map((id) => [id, next[id] ?? null])) };
		return { ok: true, value: { change, course: out, assessmentTitle: item.value.title } };
	}
	const held = course.skillDepths;
	const next = editSkillDepths(held, edits, now, opts.reason);
	const out = stores.courseStore.updateCourse(courseId, { skillDepths: Object.keys(next).length > 0 ? next : undefined });
	if (!out) return fail(404, "Unknown course");
	const change: DepthChangeRecord = { before: Object.fromEntries(ids.map((id) => [id, depthEntry(held, id)])), after: Object.fromEntries(ids.map((id) => [id, next[id] ?? null])) };
	return { ok: true, value: { change, course: out } };
}

function heldDepths(course: CourseRecord, assessmentId: string | undefined): Record<string, SkillDepth> | null {
	if (!assessmentId) return sanitizeSkillDepths(course.skillDepths);
	const a = liveAssessment(course, assessmentId);
	return a ? sanitizeSkillDepths(a.skillDepths) : null;
}

/** Does the class still hold exactly what this change wrote? */
export function depthChangeStatus(course: CourseRecord, change: DepthChangeRecord): "applied" | "changed" {
	const held = heldDepths(course, change.assessmentId);
	if (!held) return "changed";
	return Object.entries(change.after).every(([id, e]) => sameDepthEntry(held[id], e)) ? "applied" : "changed";
}

/** Put the entries a change replaced back. Refused (409) once the class holds something else. */
export function revertDepthChange(courseId: string, change: DepthChangeRecord): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return fail(404, "Unknown course");
	if (depthChangeStatus(course, change) !== "applied") return fail(409, "This was already undone or changed since");
	const held = heldDepths(course, change.assessmentId)!;
	const next = { ...held };
	for (const [id, e] of Object.entries(change.before)) {
		if (e === null) delete next[id];
		else next[id] = e;
	}
	if (change.assessmentId) {
		const item = liveAssessment(course, change.assessmentId)!;
		const out = writeAssessmentFields(courseId, item, { skillDepths: next, ...(item.conditions ? { conditions: item.conditions } : {}) });
		return out ? { ok: true, value: out } : fail(404, "Unknown course");
	}
	const out = stores.courseStore.updateCourse(courseId, { skillDepths: Object.keys(next).length > 0 ? next : undefined });
	return out ? { ok: true, value: out } : fail(404, "Unknown course");
}

/** A change record read from a request body (the page's Undo): only the shape; the server compares it to the class. */
export function parseDepthChange(raw: unknown): Result<DepthChangeRecord> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail(400, "restore must be a change the server returned");
	const r = raw as { assessmentId?: unknown; before?: unknown; after?: unknown };
	const side = (v: unknown): Record<string, SkillDepth | null> | null => {
		if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
		const out: Record<string, SkillDepth | null> = {};
		for (const [id, e] of Object.entries(v)) {
			if (e === null) out[id] = null;
			else {
				const read = sanitizeSkillDepths({ [id]: e })[id];
				if (!read) return null;
				out[id] = read;
			}
		}
		return out;
	};
	const before = side(r.before);
	const after = side(r.after);
	if (!before || !after) return fail(400, "restore must be a change the server returned");
	if (r.assessmentId !== undefined && typeof r.assessmentId !== "string") return fail(400, "assessmentId must be text");
	return { ok: true, value: { ...(typeof r.assessmentId === "string" ? { assessmentId: r.assessmentId } : {}), before, after } };
}

// ─── conditions ─────────────────────────────────────────────────────────────

function heldConditions(course: CourseRecord, assessmentId: string | undefined): ExamConditions | null | undefined {
	if (!assessmentId) return sanitizeExamConditions(course.examConditions) ?? null;
	const a = liveAssessment(course, assessmentId);
	return a ? (sanitizeExamConditions(a.conditions) ?? null) : undefined;
}

/** Change the conditions of one assessment (`assessmentId`) or the class-wide default: the fields given replace those
 *  fields (`null` clears one); `edit: null` removes the conditions altogether. */
export function setConditions(courseId: string, assessmentId: string | undefined, edit: ConditionsEdit | null, opts: { reason?: string; source?: "manual" | "chat" } = {}): Result<{ change: ConditionsChangeRecord; course: CourseRecord; assessmentTitle?: string }> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return fail(404, "Unknown course");
	if (edit !== null && !hasConditionsEdit(edit)) return fail(400, "say at least one thing: aids, given formulas, minutes, show work or the format mix");
	if (assessmentId) {
		const item = storedAssessment(courseId, assessmentId);
		if (!item.ok) return item;
		const before = sanitizeExamConditions(item.value.conditions) ?? null;
		const out = updateAssessment(courseId, item.value.id, { conditions: edit === null ? null : { ...edit, ...(opts.reason && !edit.reason ? { reason: opts.reason } : {}) } }, opts.source ?? "manual");
		if (!out.ok) return out;
		const now = stores.courseStore.getCourse(courseId)!;
		return { ok: true, value: { change: { assessmentId: item.value.id, before, after: heldConditions(now, item.value.id) ?? null }, course: now, assessmentTitle: item.value.title } };
	}
	const before = sanitizeExamConditions(course.examConditions) ?? null;
	const next = edit === null ? undefined : applyConditionsEdit(before ?? undefined, edit, stampAfter(before?.updatedAt), opts.reason);
	const out = stores.courseStore.updateCourse(courseId, { examConditions: next });
	if (!out) return fail(404, "Unknown course");
	return { ok: true, value: { change: { before, after: next ?? null }, course: out } };
}

export function conditionsChangeStatus(course: CourseRecord, change: ConditionsChangeRecord): "applied" | "changed" {
	const held = heldConditions(course, change.assessmentId);
	if (held === undefined) return "changed";
	return sameConditions(held, change.after) ? "applied" : "changed";
}

export function revertConditionsChange(courseId: string, change: ConditionsChangeRecord): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return fail(404, "Unknown course");
	if (conditionsChangeStatus(course, change) !== "applied") return fail(409, "This was already undone or changed since");
	if (change.assessmentId) {
		const item = liveAssessment(course, change.assessmentId)!;
		const out = writeAssessmentFields(courseId, item, { ...(item.skillDepths ? { skillDepths: item.skillDepths } : {}), ...(change.before ? { conditions: change.before } : {}) });
		return out ? { ok: true, value: out } : fail(404, "Unknown course");
	}
	const out = stores.courseStore.updateCourse(courseId, { examConditions: change.before ?? undefined });
	return out ? { ok: true, value: out } : fail(404, "Unknown course");
}

/** The body of PATCH-ing conditions from the page or a tool: a checked edit, or null to remove them all. */
export function parseConditionsBody(raw: unknown): Result<ConditionsEdit | null> {
	if (raw === null) return { ok: true, value: null };
	const parsed = parseConditionsEdit(raw);
	return parsed.ok ? { ok: true, value: parsed.edit } : fail(400, parsed.error);
}
