import type { CourseRecord } from "../core/contracts.ts";
import { assessmentCovers, assessmentScope, courseAssessments, isTombstone, readAssessmentEntries, sanitizeAssessment, upsertEntry, type Assessment, type AssessmentEntry } from "../core/assessments.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import type { Depth, ExamConditions, SkillDepth, SkillDepths } from "../core/depth.ts";
import { editSkillDepths, isDepth, sanitizeExamConditions, sanitizeSkillDepths } from "../core/depth-data.ts";
import { examEvidenceOf, loweredBelowExams } from "../core/feedback-changes.ts";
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
 *  assessment; absent: the class's own depth. `addedToScope` (CR1 review fix 10): skills the change added to that
 *  assessment's scope because it did not hold them (over-teach: a depth set for the quiz means the quiz covers it); Undo
 *  takes them off again. `scopeWasUnmapped`: the assessment listed no skills before. */
export interface DepthChangeRecord {
	assessmentId?: string;
	before: Record<string, SkillDepth | null>;
	after: Record<string, SkillDepth | null>;
	addedToScope?: string[];
	scopeWasUnmapped?: true;
	/** Owner rule (S4 review 3): skills this lowered below what the exams say (applied anyway, but said, on every path:
	 *  feedback_apply, skill_depth_set and the class page). */
	lowered?: Array<{ skillId: string; exams: Depth; reason?: string }>;
}

/** One conditions change: the class-wide default, or one assessment's. */
export interface ConditionsChangeRecord {
	assessmentId?: string;
	before: ExamConditions | null;
	after: ExamConditions | null;
	/** The assessment had no conditions at all before (not an explicit clear): Undo restores that absence, so "Read exams"
	 *  may fill them again (an explicit `null` is the learner's clear, which a job never fills). */
	beforeAbsent?: true;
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

/** Write the fields given over a stored assessment, and ONLY those (CR1 review fix 2): a field left out is kept verbatim,
 *  a stored `conditions: null` included. A cleared depth map is written `{}` and cleared conditions `null`: the explicit
 *  clears a sync keeps past an older build's copy (core/sync-merge.ts). */
function writeAssessmentFields(courseId: string, item: Assessment, fields: { skillDepths?: SkillDepths; conditions?: ExamConditions | null | "absent"; skillIds?: string[] }): CourseRecord | null {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return null;
	const next: Assessment = { ...item, updatedAt: stampAfter(item.updatedAt) };
	if (fields.skillDepths !== undefined) next.skillDepths = fields.skillDepths;
	if (fields.conditions === "absent") delete next.conditions;
	else if (fields.conditions !== undefined) next.conditions = fields.conditions;
	if (fields.skillIds !== undefined) next.skillIds = fields.skillIds;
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

/** Set (or take off, `null`) the learner's depth for some skills of the class, or of one assessment. A depth set for an
 *  assessment whose MAPPED scope lacks the skill (unmapped, or listing others) adds the skill to its scope in the same
 *  write (over-teach), recorded on the change for its card and its Undo. */
export function setSkillDepths(courseId: string, edits: Record<string, Depth | null>, opts: { assessmentId?: string; reason?: string } = {}): Result<{ change: DepthChangeRecord; course: CourseRecord; assessmentTitle?: string }> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return fail(404, "Unknown course");
	const ids = Object.keys(edits);
	if (ids.length === 0) return fail(400, "name at least one skill");
	const unknown = ids.filter((id) => !course.skills.includes(id));
	if (unknown.length > 0) return fail(400, `not a skill of this class: ${unknown.join(", ")}`);
	const now = stampAfter();
	// S4 review 3: what the exams say before the edit, per skill: the assessment's own evidence, else the class's (a
	// learner entry keeps the exams' result under itself)
	const classDepths = sanitizeSkillDepths(course.skillDepths);
	const loweredBy = (own: Record<string, SkillDepth> | undefined) => {
		const out: DepthChangeRecord["lowered"] = [];
		const byDepth = new Map<Depth, string[]>();
		for (const id of ids) {
			const d = edits[id];
			if (d) byDepth.set(d, [...(byDepth.get(d) ?? []), id]);
		}
		for (const [d, list] of byDepth) out.push(...loweredBelowExams(Object.fromEntries(list.map((id) => [id, examEvidenceOf(own?.[id]) ?? examEvidenceOf(classDepths[id])])), d));
		return out.length > 0 ? { lowered: out } : {};
	};
	if (opts.assessmentId) {
		const item = storedAssessment(courseId, opts.assessmentId);
		if (!item.ok) return item;
		const held = item.value.skillDepths;
		const next = editSkillDepths(held, edits, now, opts.reason);
		const added = ids.filter((id) => edits[id] !== null && !assessmentCovers(item.value, id));
		const unmapped = assessmentScope(item.value).kind === "unmapped";
		const out = writeAssessmentFields(courseId, item.value, { skillDepths: next, ...(added.length > 0 ? { skillIds: [...item.value.skillIds, ...added] } : {}) });
		if (!out) return fail(404, "Unknown course");
		const change: DepthChangeRecord = {
			assessmentId: item.value.id,
			before: Object.fromEntries(ids.map((id) => [id, depthEntry(held, id)])),
			after: Object.fromEntries(ids.map((id) => [id, next[id] ?? null])),
			...(added.length > 0 ? { addedToScope: added, ...(unmapped ? { scopeWasUnmapped: true as const } : {}) } : {}),
			...loweredBy(sanitizeSkillDepths(held)),
		};
		return { ok: true, value: { change, course: out, assessmentTitle: item.value.title } };
	}
	const held = course.skillDepths;
	const next = editSkillDepths(held, edits, now, opts.reason);
	const out = stores.courseStore.updateCourse(courseId, { skillDepths: Object.keys(next).length > 0 ? next : undefined });
	if (!out) return fail(404, "Unknown course");
	const change: DepthChangeRecord = { before: Object.fromEntries(ids.map((id) => [id, depthEntry(held, id)])), after: Object.fromEntries(ids.map((id) => [id, next[id] ?? null])), ...loweredBy(undefined) };
	return { ok: true, value: { change, course: out } };
}

function heldDepths(course: CourseRecord, assessmentId: string | undefined): Record<string, SkillDepth> | null {
	if (!assessmentId) return sanitizeSkillDepths(course.skillDepths);
	const a = liveAssessment(course, assessmentId);
	return a ? sanitizeSkillDepths(a.skillDepths) : null;
}

/** Is a change record one this class could have written (CR1 review fix 6)? The same non-empty skill set before and
 *  after, every skill on the class's map, a scope addition only of those skills. Null when it is; else the reason. */
function depthChangeProblem(course: CourseRecord, change: DepthChangeRecord): string | null {
	const before = Object.keys(change.before ?? {}).sort();
	const after = Object.keys(change.after ?? {}).sort();
	if (after.length === 0 || before.join("\n") !== after.join("\n")) return "This change cannot be undone";
	if (after.some((id) => !course.skills.includes(id))) return "This change names a skill that is not in this class";
	if ((change.addedToScope ?? []).some((id) => !after.includes(id))) return "This change cannot be undone";
	if (change.addedToScope && !change.assessmentId) return "This change cannot be undone";
	return null;
}

/** Does the class still hold exactly what this change wrote (each entry, and each skill it added to the scope)? */
export function depthChangeStatus(course: CourseRecord, change: DepthChangeRecord): "applied" | "changed" {
	if (depthChangeProblem(course, change)) return "changed";
	const held = heldDepths(course, change.assessmentId);
	if (!held) return "changed";
	if (!Object.entries(change.after).every(([id, e]) => sameDepthEntry(held[id], e))) return "changed";
	if (change.addedToScope && change.assessmentId) {
		const item = liveAssessment(course, change.assessmentId);
		if (!item || !change.addedToScope.every((id) => item.skillIds.includes(id))) return "changed";
	}
	return "applied";
}

/** What Undo puts back for one skill: the entry before the change, with any job result the class holds now (a run
 *  that finished since keeps its newer result: "Let the exams decide" stays right). */
function restoredEntry(before: SkillDepth | null, held: SkillDepth | undefined): SkillDepth | null {
	const job = held?.source === "learner" ? held.exams : undefined;
	if (before === null) return job ?? null;
	if (before.source !== "learner") return job && job.updatedAt > before.updatedAt ? job : before;
	return { ...before, ...(job ? { exams: job } : {}) };
}

/** Put the entries a change replaced back (and take off the skills it added to the scope). Refused (409) once the class
 *  holds something else; 422 for a change this class could not have written. Callers pass a change the SERVER stored (a
 *  chat card's tool result, or the page's remembered change), never one from a request body. */
export function revertDepthChange(courseId: string, change: DepthChangeRecord): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return fail(404, "Unknown course");
	const problem = depthChangeProblem(course, change);
	if (problem) return fail(422, problem);
	if (depthChangeStatus(course, change) !== "applied") return fail(409, "This was already undone or changed since");
	const held = heldDepths(course, change.assessmentId)!;
	const next = { ...held };
	for (const [id, e] of Object.entries(change.before)) {
		const back = restoredEntry(e, held[id]);
		if (back === null) delete next[id];
		else next[id] = back;
	}
	if (change.assessmentId) {
		const item = liveAssessment(course, change.assessmentId)!;
		const added = new Set(change.addedToScope ?? []);
		const out = writeAssessmentFields(courseId, item, { skillDepths: next, ...(added.size > 0 ? { skillIds: item.skillIds.filter((id) => !added.has(id)) } : {}) });
		return out ? { ok: true, value: out } : fail(404, "Unknown course");
	}
	const out = stores.courseStore.updateCourse(courseId, { skillDepths: Object.keys(next).length > 0 ? next : undefined });
	return out ? { ok: true, value: out } : fail(404, "Unknown course");
}

// ─── the class page's Undo (CR1 review fix 6) ──────────────────────────────

/** Page changes kept for Undo, newest last; the oldest go past this many (a page's Undo note is offered right after its
 *  change, so a short memory is enough). */
export const PAGE_CHANGES_MAX = 200;

type PageChange = { courseId: string; change: DepthChangeRecord };

/** Where the page's changes are kept across a restart (this device only: data/page-changes/ is not synced). */
const pageChangesFile = () => path.join(/* turbopackIgnore: true */ PATHS.data, "page-changes", "depth.json");

/** The changes the class page made, by id: the page's Undo names one by id, and the server reverts what IT stored (bound
 *  to the class), never a before-state the client sends. Read from disk once (a restart keeps them, capped), kept across
 *  hot reloads. */
function pageChanges(): Map<string, PageChange> {
	const g = globalThis as { __lhDepthPageChanges?: Map<string, PageChange> };
	if (g.__lhDepthPageChanges) return g.__lhDepthPageChanges;
	const all = new Map<string, PageChange>();
	try {
		const raw = JSON.parse(fs.readFileSync(pageChangesFile(), "utf8")) as unknown;
		if (Array.isArray(raw))
			for (const e of raw as Array<{ id?: unknown; courseId?: unknown; change?: unknown }>) {
				if (typeof e?.id === "string" && typeof e.courseId === "string" && e.change && typeof e.change === "object") all.set(e.id, { courseId: e.courseId, change: e.change as DepthChangeRecord });
			}
	} catch {
		// none yet, or unreadable: no Undo to offer from before the restart
	}
	while (all.size > PAGE_CHANGES_MAX) all.delete(all.keys().next().value!);
	return (g.__lhDepthPageChanges = all);
}

function savePageChanges(all: Map<string, PageChange>): void {
	try {
		const file = pageChangesFile();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		writeFileAtomicSync(file, JSON.stringify([...all].map(([id, v]) => ({ id, ...v }))));
	} catch (err) {
		// the change itself is saved with the class; only its Undo after a restart is lost
		console.error("[class-depth] page change for Undo not saved:", err);
	}
}

/** Forget the in-memory copy (tests: a restart). */
export function forgetPageChangesCache(): void {
	delete (globalThis as { __lhDepthPageChanges?: unknown }).__lhDepthPageChanges;
}

/** Remember a change the page made; returns the id its Undo names. */
export function rememberDepthChange(courseId: string, change: DepthChangeRecord): string {
	const id = `dc_${randomUUID()}`;
	const all = pageChanges();
	all.set(id, { courseId, change });
	while (all.size > PAGE_CHANGES_MAX) all.delete(all.keys().next().value!);
	savePageChanges(all);
	return id;
}

/** Undo one remembered page change of this class. 404 when the id is unknown or belongs to another class. */
export function revertPageDepthChange(courseId: string, changeId: unknown): Result<CourseRecord> {
	if (typeof changeId !== "string" || changeId === "") return fail(400, "restore must be the changeId a change returned");
	const stored = pageChanges().get(changeId);
	if (!stored || stored.courseId !== courseId) return fail(404, "No change to undo");
	const out = revertDepthChange(courseId, stored.change);
	if (out.ok) {
		pageChanges().delete(changeId);
		savePageChanges(pageChanges());
	}
	return out;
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
		const beforeAbsent = item.value.conditions === undefined;
		const out = updateAssessment(courseId, item.value.id, { conditions: edit === null ? null : { ...edit, ...(opts.reason && !edit.reason ? { reason: opts.reason } : {}) } }, opts.source ?? "manual");
		if (!out.ok) return out;
		const now = stores.courseStore.getCourse(courseId)!;
		return { ok: true, value: { change: { assessmentId: item.value.id, before, after: heldConditions(now, item.value.id) ?? null, ...(beforeAbsent && before === null ? { beforeAbsent: true as const } : {}) }, course: now, assessmentTitle: item.value.title } };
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
		// only the conditions (CR1 review fix 2): back to none is an explicit null, the depth map stays verbatim; a first
		// edit of an assessment that had none goes back to none at all (a job may fill it again)
		const out = writeAssessmentFields(courseId, item, { conditions: change.before === null && change.beforeAbsent ? "absent" : change.before });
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
