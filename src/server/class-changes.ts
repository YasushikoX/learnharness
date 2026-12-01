import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { CourseRecord } from "../core/contracts.ts";
import { courseAssessments, isTombstone, readAssessmentEntries, readSelfReportEntries, sameEntry, sanitizeAssessment, sortAssessments, upsertEntry, isUpcoming, type Assessment, type AssessmentEntry } from "../core/assessments.ts";
import { assessmentReadiness, classPositionOf, coveredLectures, lectureToday, positionRecord, readLectureEntries, sameLectureEntry, sanitizeClassPosition } from "../core/lectures.ts";
import { isLessonLanguage } from "../core/language.ts";
import { PACES, type Pace } from "../core/pace.ts";
import { sanitizeWeights, type SkillWeights } from "../core/exam-plan.ts";
import { mergeSkillLines } from "../core/skills.ts";
import { CLASS_CHANGE_TOOLS, type ClassChange, type ClassFactsPort, type ClassField, type NoteFields, type SessionNotePort, type WeightEntry } from "../agent/tools/class-facts.ts";
import {
	createAssessment,
	deleteAssessment,
	deleteSelfReport,
	learnerTimeZone,
	recordSelfReport,
	retractSelfReports,
	revertSelfReportRetraction,
	sameSelfReportEntry,
	startAssessmentFind,
	updateAssessment,
	writeAssessmentEntries,
} from "./assessments.ts";
import { courseView, parseFolderField, parseTitleField, renameCourse, setCourseFolder, setCourseLanguage, setCoursePace, setCourseSkillWeights } from "./courses.ts";
import { classLectures, createLecture, deleteLecture, lectureLinksStale, revertLectureChange, revertPositionChange, setClassPosition, updateLecture } from "./lectures.ts";
import { getLectureNote, listLectureNotes, restoreLectureNoteFields, updateLectureNote } from "./lecture-notes.ts";
import { stores } from "./stores.ts";
import { addTeachingNote, heldFeedbackOf, removeTeachingNote, revertTeachingNoteChange, setCourseDifficulty, setCourseMaterial, setSkillFocus, teachingNoteChangeStatus, teachingNotesOf, updateTeachingNote } from "./class-notes.ts";
import { isClassMaterial, noteModeOf, TEACHING_FEEDBACK_MARKER, type TeachingNoteChange } from "../core/class-notes.ts";
import { isDifficulty, DIFFICULTIES } from "../core/difficulty.ts";
import { sanitizeSkillFocus, type SkillFocusState } from "../core/skill-focus.ts";
import { draftRequestState, startCourseDraft, undoDraftRequest } from "./courses.ts";
import { conditionsChangeStatus, depthChangeStatus, revertConditionsChange, revertDepthChange, setConditions, setSkillDepths } from "./class-depth.ts";
import type { Depth } from "../core/depth.ts";
import type { LhMessage } from "../core/native-messages.ts";

/**
 * Short question's class changes — the port its tools write through, the change cards' status and Undo (WP8; generalized
 * in WP9, 2026-11-25: lectures, the class position, skill weights and class settings; docs/courses.md). Every change is
 * read from the chat record (the tool result's `details.change`), never from the client, and Undo is offered only while
 * the class still holds exactly what the change wrote.
 */

type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

function courseSkills(course: CourseRecord): Array<{ id: string; name: string }> {
	const all = new Map(mergeSkillLines(stores.skillStore.readSkillLines()).map((s) => [s.id, s]));
	return course.skills.flatMap((id) => (all.has(id) ? [{ id, name: all.get(id)!.name }] : []));
}

/** A class setting's current value, as a change records it. */
function settingOf(course: CourseRecord, field: ClassField): string | null {
	switch (field) {
		case "title":
			return course.title;
		case "language":
			return course.language ?? null;
		case "pace":
			return course.pace ?? null;
		case "folder":
			return course.folder ?? null;
		// WP11
		case "material":
			return course.material ?? null;
		case "difficulty":
			return course.difficulty ?? null;
	}
}

/** Write one class setting through the class page's own setter, with the page's own checks (review 1, finding 14: the
 *  title kept whole, no public language clear). `restore`: Undo putting back a value the page cannot set (a class that had
 *  no language stamp). */
function writeSetting(courseId: string, field: ClassField, value: string | null, restore = false): Result<CourseRecord> {
	const fail = (error: string): Result<CourseRecord> => ({ ok: false, status: 400, error });
	let out: CourseRecord | null;
	switch (field) {
		case "title": {
			const parsed = parseTitleField(value);
			if (!parsed.ok) return fail(parsed.error);
			out = renameCourse(courseId, parsed.title);
			break;
		}
		case "language":
			if (value === null && restore) out = stores.courseStore.updateCourse(courseId, { language: undefined });
			else if (!isLessonLanguage(value)) return fail("language must be en or nb");
			else out = setCourseLanguage(courseId, value);
			break;
		case "pace":
			if (value !== null && !PACES.some((p) => p.id === value)) return fail(`pace must be ${PACES.map((p) => p.id).join(", ")}, or null for the default`);
			out = setCoursePace(courseId, (value ?? undefined) as Pace | undefined);
			break;
		case "folder": {
			const parsed = parseFolderField(value);
			if (!parsed.ok) return fail(parsed.error);
			out = setCourseFolder(courseId, parsed.folder);
			break;
		}
		// WP11: how the class is taught (null: back to the default)
		case "material":
			if (value !== null && !isClassMaterial(value)) return fail("material must be reasoning, memorization or mixed, or null for the default (mixed)");
			out = setCourseMaterial(courseId, value ?? undefined);
			break;
		case "difficulty":
			if (value !== null && !isDifficulty(value)) return fail(`difficulty must be ${DIFFICULTIES.map((d) => d.id).join(", ")}, or null for the default`);
			out = setCourseDifficulty(courseId, value ?? undefined);
			break;
	}
	return out ? { ok: true, value: out } : { ok: false, status: 404, error: "Unknown course" };
}

const weightEntry = (weights: SkillWeights | undefined, id: string): WeightEntry => {
	const e = weights?.[id];
	return e ? { w: e.w, by: e.by, ...(e.reason ? { reason: e.reason } : {}) } : null;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const noteFields = (n: { title: string; titleBy?: "auto" | "learner"; date: string }): NoteFields => ({ title: n.title, ...(n.titleBy ? { titleBy: n.titleBy } : {}), date: n.date });

// ─── status and Undo ─────────────────────────────────────────────────────────

/** applied: the change is still what the class holds (Undo is offered) · changed: it was undone or changed since. */
export type ChangeStatus = "applied" | "changed";

/** Is the change still exactly what the class holds? Every field Undo would restore is compared. */
export function changeStatus(course: CourseRecord, change: ClassChange): ChangeStatus {
	switch (change.kind) {
		case "self-report": {
			const held = readSelfReportEntries(course.selfReports).find((e) => e.id === change.report.id);
			return held && !isTombstone(held) && held.updatedAt === change.report.updatedAt ? "applied" : "changed";
		}
		case "assessment": {
			if (!change.stamp) return "changed";
			const held = readAssessmentEntries(course.assessments).find((e) => e.id === change.id);
			const expected: AssessmentEntry | null = change.after ?? { id: change.id, deleted: true, updatedAt: change.stamp };
			if (!sameEntry(held, expected)) return "changed";
			if (change.before?.legacy && course.examDate) return "changed";
			return "applied";
		}
		case "lecture": {
			const held = readLectureEntries(course.lectures).find((e) => e.id === change.id);
			if (!sameLectureEntry(held, change.after ?? { id: change.id, deleted: true, updatedAt: change.stamp })) return "changed";
			// review 1, finding 1: the position it moved must still be what it wrote; and undoing an addition the position
			// has since been set to would leave the position on a lecture that is gone
			if (change.position && !same(positionRecord(course.classPosition), change.position.after)) return "changed";
			if (change.action === "added" && sanitizeClassPosition(course.classPosition)?.lectureId === change.id) return "changed";
			return "applied";
		}
		case "position": {
			// review 1, finding 4: the revision it wrote (a clear has one too); a card from before compares what is shown
			if (change.afterRev !== undefined ? !same(positionRecord(course.classPosition), change.afterRev) : !same(sanitizeClassPosition(course.classPosition), change.after)) return "changed";
			// the position it would restore names a lecture that is gone: no dangling Undo
			const back = change.beforeRev !== undefined ? change.beforeRev : change.before;
			const lectureId = back && "lectureId" in back ? back.lectureId : undefined;
			if (lectureId && !classLectures(course).some((l) => l.id === lectureId)) return "changed";
			return "applied";
		}
		case "weights": {
			const weights = sanitizeWeights(course.skillWeights);
			return Object.entries(change.after).every(([id, e]) => same(weightEntry(weights, id), e)) ? "applied" : "changed";
		}
		case "setting":
			return settingOf(course, change.field) === change.after ? "applied" : "changed";
		case "self-report-retract": {
			const entries = readSelfReportEntries(course.selfReports);
			return change.after.every((e) => sameSelfReportEntry(entries.find((h) => h.id === e.id), e)) ? "applied" : "changed";
		}
		case "note": {
			const note = getLectureNote(course.id, change.noteId);
			return note && same(noteFields(note), change.after) ? "applied" : "changed";
		}
		// WP11
		case "teaching-note":
			return teachingNoteChangeStatus(course, change);
		case "focus": {
			const held = sanitizeSkillFocus(course.skillFocus);
			return Object.entries(change.after).every(([id, s]) => (held[id]?.state ?? null) === s) ? "applied" : "changed";
		}
		// review 1, finding 11: while it runs, or while its proposal is the one waiting
		case "redraft":
			return draftRequestState(course.id, change.requestId) === "gone" ? "changed" : "applied";
		// class redesign phase 1 (S5)
		case "depth":
			return depthChangeStatus(course, change);
		case "conditions":
			return conditionsChangeStatus(course, change);
	}
}

/** The change cards of a chat, by their key: a class tool's result (its tool call id) in Short question, or (WP11) a
 *  teaching session's `class_note_save` result and a Feedback marker (its message id) in any class session. Read from the
 *  record, never from the client. A teaching session's tools write only teaching notes. */
function changesOf(chat: { course?: { mode: string; courseId: string }; messages: readonly LhMessage[]; settings?: { heldFeedback?: unknown } }): Array<{ key: string; change: ClassChange }> {
	if (!chat.course) return [];
	const ask = chat.course.mode === "ask";
	const out: Array<{ key: string; change: ClassChange }> = [];
	// WP11 review 1, finding 8: a Feedback held over an open question has its card (and Undo) before it is in the transcript
	const inTranscript = new Set(chat.messages.map((m) => m.id));
	const held = heldFeedbackOf(chat).filter((m) => !inTranscript.has(m.id));
	for (const m of [...chat.messages, ...held]) {
		const role = (m as { role?: string }).role;
		let key: string | null = null;
		let change: ClassChange | undefined;
		if (role === "toolResult") {
			const r = m as unknown as ToolResultMessage;
			if (r.isError || !CLASS_CHANGE_TOOLS.includes(r.toolName)) continue;
			change = (r.details as { change?: ClassChange } | undefined)?.change;
			if (!ask && change?.kind !== "teaching-note") continue;
			key = r.toolCallId;
		} else if (role === "custom" && (m as { customType?: string }).customType === TEACHING_FEEDBACK_MARKER) {
			change = ((m as { details?: unknown }).details as { change?: ClassChange } | null)?.change;
			key = m.id;
		}
		if (key && change && typeof change === "object" && typeof change.kind === "string") out.push({ key, change });
	}
	return out;
}

/** One change card's change, read from the chat record (never from the client). */
function changeIn(chatId: string, key: string): { courseId: string; change: ClassChange } | null {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat?.course) return null;
	const found = changesOf(chat).find((c) => c.key === key);
	return found ? { courseId: chat.course.courseId, change: found.change } : null;
}

/** GET /api/chats/[id]/class-changes: every change card's status in one request. */
export function classChangeStatuses(chatId: string): Record<string, ChangeStatus> {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat?.course) return {};
	const course = stores.courseStore.getCourse(chat.course.courseId);
	const out: Record<string, ChangeStatus> = {};
	for (const { key, change } of changesOf(chat)) out[key] = course ? changeStatus(course, change) : "changed";
	return out;
}

/** Undo exactly one change a Short question card shows. Refused (409) when the class changed since: Undo never clobbers a
 *  later edit. */
export function undoClassChange(chatId: string, toolCallId: string): Result<{ status: "undone" }> {
	const found = changeIn(chatId, toolCallId);
	if (!found) return { ok: false, status: 404, error: "No change to undo" };
	const { courseId, change } = found;
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "The class was deleted" };
	if (changeStatus(course, change) !== "applied") return { ok: false, status: 409, error: "This was already undone or changed since" };
	const done = { ok: true as const, value: { status: "undone" as const } };
	switch (change.kind) {
		case "self-report": {
			const out = deleteSelfReport(courseId, change.report.id);
			return out.ok ? done : out;
		}
		case "lecture": {
			const out = revertLectureChange(courseId, change);
			return out.ok ? done : out;
		}
		case "position": {
			const out = revertPositionChange(courseId, { beforeRev: change.beforeRev !== undefined ? change.beforeRev : change.before });
			return out.ok ? done : out;
		}
		case "weights": {
			const next: SkillWeights = { ...(sanitizeWeights(course.skillWeights) ?? {}) };
			for (const [id, e] of Object.entries(change.before)) {
				if (e === null) delete next[id];
				else next[id] = { w: e.w, by: e.by, ...(e.reason ? { reason: e.reason } : {}) };
			}
			stores.courseStore.updateCourse(courseId, { skillWeights: Object.keys(next).length > 0 ? next : undefined });
			return done;
		}
		case "setting": {
			const out = writeSetting(courseId, change.field, change.before, true);
			return out.ok ? done : out;
		}
		case "self-report-retract": {
			const out = revertSelfReportRetraction(courseId, change);
			return out.ok ? done : out;
		}
		case "note":
			return restoreLectureNoteFields(courseId, change.noteId, change.before) ? done : { ok: false, status: 404, error: "The lecture note was deleted" };
		// WP11
		case "teaching-note": {
			const out = revertTeachingNoteChange(courseId, change);
			return out.ok ? done : out;
		}
		case "focus": {
			const out = setSkillFocus(courseId, change.before);
			return out.ok ? done : out;
		}
		case "redraft": {
			const out = undoDraftRequest(courseId, change.requestId, change.previous);
			return out.ok ? done : out;
		}
		case "depth": {
			const out = revertDepthChange(courseId, change);
			return out.ok ? done : out;
		}
		case "conditions": {
			const out = revertConditionsChange(courseId, change);
			return out.ok ? done : out;
		}
		case "assessment":
			break;
	}
	const entries = readAssessmentEntries(course.assessments);
	const stampAfter = (prev: string) => new Date(Math.max(Date.now(), Date.parse(prev) + 1)).toISOString();
	if (change.before?.legacy) {
		// the old exam date comes back; the entry the change wrote (the item that replaced it, or the deletion's
		// tombstone) is superseded by a newer tombstone, so this card no longer holds
		writeAssessmentEntries(courseId, upsertEntry<AssessmentEntry>(entries, { id: change.id, deleted: true, updatedAt: stampAfter(change.stamp) }), { examDate: change.before.date });
		return done;
	}
	const before = change.before ? sanitizeAssessment(change.before) : null;
	if (change.action === "added") {
		writeAssessmentEntries(courseId, upsertEntry<AssessmentEntry>(entries, { id: change.id, deleted: true, updatedAt: stampAfter(change.stamp) }));
	} else if (before) {
		writeAssessmentEntries(courseId, upsertEntry<AssessmentEntry>(entries, { ...before, id: change.id, updatedAt: stampAfter(change.stamp) }));
	} else return { ok: false, status: 422, error: "This change cannot be undone" };
	return done;
}

// ─── the port Short question's tools write through ───────────────────────────

/** The port the Ask agent's class tools use, bound to one Ask conversation. Null when the chat is not an Ask chat of a
 *  class that still exists. */
export function classFactsPort(chatId: string): ClassFactsPort | null {
	const chat = stores.chatStore.getChat(chatId);
	if (chat?.course?.mode !== "ask") return null;
	const courseId = chat.course.courseId;
	const course = () => stores.courseStore.getCourse(courseId);
	if (!course()) return null;
	const names = (c: CourseRecord) => new Map(courseSkills(c).map((s) => [s.id, s.name]));
	const withNames = (c: CourseRecord, ids: readonly string[]) => ids.map((id) => names(c).get(id) ?? id);
	const today = () => lectureToday(Date.now(), learnerTimeZone(chatId));
	const lectureTitle = (c: CourseRecord, id: string | undefined) => (id ? (classLectures(c).find((l) => l.id === id)?.title ?? null) : null);
	return {
		now: () => Date.now(),
		timeZone: () => learnerTimeZone(chatId),
		hasSkills: () => (course()?.skills.length ?? 0) > 0,
		list: () => {
			const c = course();
			return c ? { assessments: sortAssessments(courseAssessments(c)), skills: courseSkills(c) } : { assessments: [], skills: [] };
		},
		save: (id, input) => {
			const out = id ? updateAssessment(courseId, id, input, "chat") : createAssessment(courseId, input, "chat");
			if (!out.ok) return { ok: false, error: out.error };
			const a: Assessment | null = out.value.after ?? out.value.before;
			return { ok: true, change: { kind: "assessment", courseId, ...out.value, skillNames: withNames(course()!, a?.skillIds ?? []) } };
		},
		remove: (id) => {
			const out = deleteAssessment(courseId, id);
			if (!out.ok) return { ok: false, error: out.error };
			return { ok: true, change: { kind: "assessment", courseId, ...out.value, skillNames: withNames(course()!, out.value.before?.skillIds ?? []) } };
		},
		selfReport: (input) => {
			const out = recordSelfReport(courseId, { ...input, chatId });
			if (!out.ok) return { ok: false, error: out.error };
			return { ok: true, change: { kind: "self-report", courseId, report: out.value, skillNames: withNames(course()!, out.value.skillIds) } };
		},
		findInSyllabus: () => {
			const out = startAssessmentFind(courseId);
			return out.ok ? { ok: true } : { ok: false, error: out.error };
		},
		// WP9
		lectures: () => {
			const c = course();
			if (!c) return { lectures: [], position: null, files: {}, skills: [] };
			const lectures = classLectures(c);
			const position = classPositionOf(lectures, sanitizeClassPosition(c.classPosition), today());
			const at = position?.lectureId ? lectures.find((l) => l.id === position.lectureId) : undefined;
			const files: Record<string, string> = {};
			for (const m of stores.materialStore.list(courseId)) files[m.id] = m.name;
			return { lectures, position: position ? { ...position, ...(at ? { label: at.title } : {}), ...(at?.date ? { date: at.date } : {}) } : null, files, skills: courseSkills(c) };
		},
		saveLecture: (id, input) => {
			const out = id ? updateLecture(courseId, id, input, "chat") : createLecture(courseId, input, "chat");
			if (!out.ok) return { ok: false, error: out.error };
			const l = out.value.after ?? out.value.before;
			return { ok: true, change: { kind: "lecture", courseId, ...out.value, skillNames: withNames(course()!, l?.skillIds ?? []) } };
		},
		removeLecture: (id) => {
			const out = deleteLecture(courseId, id);
			if (!out.ok) return { ok: false, error: out.error };
			return { ok: true, change: { kind: "lecture", courseId, ...out.value, skillNames: withNames(course()!, out.value.before?.skillIds ?? []) } };
		},
		setPosition: (input) => {
			// the day it was said is the learner's (review 1, finding 10)
			const out = setClassPosition(courseId, input, learnerTimeZone(chatId));
			if (!out.ok) return { ok: false, error: out.error };
			const c = course()!;
			const { before, after, beforeRev, afterRev } = out.value;
			return { ok: true, change: { kind: "position", courseId, before, after, label: lectureTitle(c, after?.lectureId), beforeLabel: lectureTitle(c, before?.lectureId), beforeRev, afterRev } };
		},
		setWeights: (edits) => {
			const c = course()!;
			const weights = sanitizeWeights(c.skillWeights);
			const before: Record<string, WeightEntry> = {};
			for (const id of Object.keys(edits)) before[id] = weightEntry(weights, id);
			const out = setCourseSkillWeights(courseId, edits);
			if (!out.ok) return { ok: false, error: out.error };
			const now = sanitizeWeights(out.value.skillWeights);
			const after: Record<string, WeightEntry> = {};
			for (const id of Object.keys(edits)) after[id] = weightEntry(now, id);
			return { ok: true, change: { kind: "weights", courseId, before, after, names: Object.fromEntries(names(c)) } };
		},
		update: (field, value) => {
			const before = settingOf(course()!, field);
			const out = writeSetting(courseId, field, value);
			if (!out.ok) return { ok: false, error: out.error };
			return { ok: true, change: { kind: "setting", courseId, field, before, after: settingOf(out.value, field) } };
		},
		overview: () => {
			// review 1, finding 5: strictly read-only: no write, no job start (not even the page's own), no model call
			const tz = learnerTimeZone(chatId);
			const view = courseView(courseId, { readOnly: true, ...(tz ? { timeZone: tz } : {}) });
			const standing = view?.standing ?? null;
			const learned = new Set((view?.skills ?? []).filter((s) => s.learned).map((s) => s.id));
			const order = (view?.skills ?? []).map((s) => s.id);
			const names = Object.fromEntries((view?.skills ?? []).map((s) => [s.id, s.name]));
			const c = course();
			if (!c || !standing) return { standing, upcoming: [], names };
			const covered = coveredLectures(standing.lectures, standing.position);
			const upcoming = courseAssessments(c)
				.filter((a): a is Assessment & { date: string } => isUpcoming(a, Date.now(), tz))
				.slice(0, 3)
				.map((a) => assessmentReadiness(a, standing.lectures, covered, (id) => learned.has(id), order));
			return { standing, upcoming, names, ...(lectureLinksStale(c) ? { linksStale: true } : {}) };
		},
		// review 1, finding 13
		retractSelfReport: (skillIds) => {
			const out = retractSelfReports(courseId, skillIds);
			if (!out.ok) return { ok: false, error: out.error };
			const ids = [...new Set(out.value.before.flatMap((r) => r.skillIds).filter((id) => skillIds.includes(id)))];
			return { ok: true, change: { kind: "self-report-retract", courseId, ...out.value, skillNames: withNames(course()!, ids) } };
		},
		notes: () => (listLectureNotes(courseId) ?? []).map((n) => ({ id: n.id, title: n.title, date: n.date })),
		updateNote: (noteId, input) => {
			const before = getLectureNote(courseId, noteId);
			if (!before) return { ok: false, error: "Unknown lecture note" };
			const after = updateLectureNote(courseId, noteId, input);
			if (!after) return { ok: false, error: "the title must have some text and the date must be a real date" };
			return { ok: true, change: { kind: "note", courseId, noteId, before: noteFields(before), after: noteFields(after) } };
		},
		// WP11: how the class is taught, and what is taught
		teachingNotes: () => teachingNotesOf(courseId) ?? [],
		saveTeachingNote: (id, input) => {
			const out = id ? updateTeachingNote(courseId, id, input) : addTeachingNote(courseId, { text: input.text ?? "", source: "short-question", ...(input.mode ? { mode: input.mode } : {}), chatId });
			return out.ok ? { ok: true, change: out.value } : { ok: false, error: out.error };
		},
		removeTeachingNote: (id) => {
			const out = removeTeachingNote(courseId, id);
			return out.ok ? { ok: true, change: out.value } : { ok: false, error: out.error };
		},
		setFocus: (edits) => {
			const out = setSkillFocus(courseId, edits);
			if (!out.ok) return { ok: false, error: out.error };
			return { ok: true, change: { kind: "focus", courseId, before: out.value.before, after: out.value.after, names: Object.fromEntries(names(out.value.course)) } };
		},
		// class redesign phase 1 (S5): how deep a skill is needed, and how an assessment is sat
		setDepths: ({ skillIds, depth, assessmentId, reason }) => {
			const edits: Record<string, Depth | null> = {};
			for (const id of skillIds) edits[id] = depth;
			const out = setSkillDepths(courseId, edits, { ...(assessmentId ? { assessmentId } : {}), ...(reason ? { reason } : {}) });
			if (!out.ok) return { ok: false, error: out.error };
			const { change, course: now, assessmentTitle } = out.value;
			return { ok: true, change: { kind: "depth", courseId, ...change, ...(assessmentTitle ? { assessmentTitle } : {}), names: Object.fromEntries(names(now)) } };
		},
		setConditions: ({ assessmentId, edit }) => {
			const out = setConditions(courseId, assessmentId, edit, { source: "chat", ...(edit?.reason ? { reason: edit.reason } : {}) });
			if (!out.ok) return { ok: false, error: out.error };
			const { change, assessmentTitle } = out.value;
			return { ok: true, change: { kind: "conditions", courseId, ...change, ...(assessmentTitle ? { assessmentTitle } : {}) } };
		},
		redraft: (instruction) => {
			// the learner's words ride the draft as its feedback; the new map waits for their approval on the page. The card
			// keeps the request's id and the proposal that waited before, for its Undo (review 1, finding 11)
			const previous = stores.courseStore.getCourse(courseId)?.draft ?? null;
			const requestId = `rd_${crypto.randomUUID().slice(0, 12)}`;
			const out = startCourseDraft(courseId, undefined, { request: instruction, requestId });
			return out.ok ? { ok: true, change: { kind: "redraft", courseId, requestId, instruction, previous } } : { ok: false, error: out.error };
		},
	};
}

/** WP11: the port a teaching session's `class_note_save` writes through; null outside a class session that reads notes
 *  (the placement test, Short question: it has its own tools). */
export function sessionNotePort(chatId: string): SessionNotePort | null {
	const chat = stores.chatStore.getChat(chatId);
	const link = chat?.course;
	if (!link || link.mode === "ask") return null;
	const family = noteModeOf(link.mode);
	if (family === null || family === "all") return null;
	return {
		save: ({ text, onlyThisMode }) => {
			const out = addTeachingNote(link.courseId, { text, source: "session", ...(onlyThisMode ? { mode: family } : {}), chatId });
			return out.ok ? { ok: true, change: out.value } : { ok: false, error: out.error };
		},
	};
}

export type { TeachingNoteChange };
