import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { CourseRecord, CourseView } from "../core/contracts.ts";
import { sessionsOfGroup, type LecturesProgressView } from "../core/lecture-progress.ts";
import { courseAssessments, isTombstone, readAssessmentEntries, readSelfReportEntries, sameEntry, sanitizeAssessment, sortAssessments, upsertEntry, isUpcoming, type Assessment, type AssessmentEntry } from "../core/assessments.ts";
import { assessmentReadiness, classPositionOf, coveredLectures, lectureToday, positionRecord, readLectureEntries, sameLectureEntry, sanitizeClassPosition } from "../core/lectures.ts";
import { sanitizeWeights, type SkillWeights } from "../core/exam-plan.ts";
import { mergeSkillLines } from "../core/skills.ts";
import { CLASS_CHANGE_TOOLS, type ClassChange, type ClassFactsPort, type FeedbackPort, type NoteFields, type WeightEntry } from "../agent/tools/class-facts.ts";
import { FEEDBACK_APPLY_TOOL } from "../core/feedback-changes.ts";
import { feedbackPortFor } from "./feedback-apply.ts";
import { learnerNoteOf, sessionSettingOf, settingOf, writeLearnerNote, writeSessionSetting, writeSetting } from "./feedback-writes.ts";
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
import { courseView, setCourseSkillWeights } from "./courses.ts";
import { classLectures, createLecture, deleteLecture, lectureLinksStale, revertLectureChange, revertPositionChange, setClassPosition, updateLecture } from "./lectures.ts";
import { getLectureNote, listLectureNotes, restoreLectureNoteFields, updateLectureNote } from "./lecture-notes.ts";
import { stores } from "./stores.ts";
import { addTeachingNote, heldFeedbackOf, removeTeachingNote, revertTeachingNoteChange, setSkillFocus, teachingNoteChangeStatus, teachingNotesOf, updateTeachingNote } from "./class-notes.ts";
import { TEACHING_FEEDBACK_MARKER, type TeachingNoteChange } from "../core/class-notes.ts";
import { sanitizeSkillFocus } from "../core/skill-focus.ts";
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
		// class redesign phase 1 (S4): a session's own setting, and the global profile, are read where they live
		case "session-setting":
			return stores.chatStore.getChat(change.chatId) && sessionSettingOf(change.chatId, change.field) === change.after ? "applied" : "changed";
		case "profile":
			return learnerNoteOf() === change.after ? "applied" : "changed";
	}
}

/** The change cards of a chat, by their key: a class tool's result (its tool call id) in Short question, or (WP11) a
 *  teaching session's `class_note_save` result and a Feedback marker (its message id) in any class session; (S4) a
 *  `feedback_apply` result in either, under its tool call id for the whole group ("Undo all") and `<id>.<n>` for each of
 *  its changes. Read from the record, never from the client. */
function changesOf(chat: { course?: { mode: string; courseId: string }; messages: readonly LhMessage[]; settings?: { heldFeedback?: unknown } }): Array<{ key: string; changes: ClassChange[] }> {
	if (!chat.course) return [];
	const ask = chat.course.mode === "ask";
	const out: Array<{ key: string; changes: ClassChange[] }> = [];
	const isChange = (c: unknown): c is ClassChange => !!c && typeof c === "object" && typeof (c as { kind?: unknown }).kind === "string";
	// WP11 review 1, finding 8: a Feedback held over an open question has its card (and Undo) before it is in the transcript
	const inTranscript = new Set(chat.messages.map((m) => m.id));
	const held = heldFeedbackOf(chat).filter((m) => !inTranscript.has(m.id));
	for (const m of [...chat.messages, ...held]) {
		const role = (m as { role?: string }).role;
		let key: string | null = null;
		let change: ClassChange | undefined;
		if (role === "toolResult") {
			const r = m as unknown as ToolResultMessage;
			if (r.isError) continue;
			if (r.toolName === FEEDBACK_APPLY_TOOL) {
				const all = (r.details as { changes?: unknown } | undefined)?.changes;
				const changes = Array.isArray(all) ? all.filter(isChange) : [];
				if (changes.length === 0) continue;
				out.push({ key: r.toolCallId, changes });
				if (changes.length > 1) changes.forEach((c, i) => out.push({ key: `${r.toolCallId}.${i}`, changes: [c] }));
				continue;
			}
			if (!CLASS_CHANGE_TOOLS.includes(r.toolName)) continue;
			change = (r.details as { change?: ClassChange } | undefined)?.change;
			if (!ask && change?.kind !== "teaching-note") continue;
			key = r.toolCallId;
		} else if (role === "custom" && (m as { customType?: string }).customType === TEACHING_FEEDBACK_MARKER) {
			// a Feedback from before S4 saved its note itself (a Feedback now is applied by the tutor's feedback_apply)
			change = ((m as { details?: unknown }).details as { change?: ClassChange } | null)?.change;
			key = m.id;
		}
		if (key && isChange(change)) out.push({ key, changes: [change] });
	}
	return out;
}

/** One change card's changes (a group's, or one), read from the chat record (never from the client). */
function changeIn(chatId: string, key: string): { courseId: string; changes: ClassChange[] } | null {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat?.course) return null;
	const found = changesOf(chat).find((c) => c.key === key);
	return found ? { courseId: chat.course.courseId, changes: found.changes } : null;
}

/** A group holds while every change in it holds. */
const groupStatus = (course: CourseRecord, changes: readonly ClassChange[]): ChangeStatus => (changes.every((c) => changeStatus(course, c) === "applied") ? "applied" : "changed");

/** GET /api/chats/[id]/class-changes: every change card's status in one request. */
export function classChangeStatuses(chatId: string): Record<string, ChangeStatus> {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat?.course) return {};
	const course = stores.courseStore.getCourse(chat.course.courseId);
	const out: Record<string, ChangeStatus> = {};
	for (const { key, changes } of changesOf(chat)) out[key] = course ? groupStatus(course, changes) : "changed";
	return out;
}

/** Undo exactly what one card shows: one change, or (S4) every change of a feedback ("Undo all"), last first. Refused
 *  (409) when the class changed since (for a group: when any of its changes did): Undo never clobbers a later edit. */
export function undoClassChange(chatId: string, toolCallId: string): Result<{ status: "undone" }> {
	const found = changeIn(chatId, toolCallId);
	if (!found) return { ok: false, status: 404, error: "No change to undo" };
	const { courseId, changes } = found;
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "The class was deleted" };
	if (groupStatus(course, changes) !== "applied") return { ok: false, status: 409, error: changes.length > 1 ? "Some of these were undone or changed since: undo the rest one by one" : "This was already undone or changed since" };
	// S4 review 4: every precondition is checked before anything is written, so a group is undone whole or not at all
	for (const change of changes) {
		const problem = revertProblem(change);
		if (problem) return { ok: false, ...problem };
	}
	let done = 0;
	for (const change of [...changes].reverse()) {
		const out = revertChange(courseId, change);
		if (!out.ok) {
			if (done === 0) return out;
			console.error(`[chat ${chatId}] Undo all stopped after ${done} of ${changes.length}:`, out.error);
			return { ok: false, status: out.status, error: `Undid ${done} of ${changes.length} changes; the rest could not be undone (${out.error}). Their rows show which still hold.` };
		}
		done++;
	}
	return { ok: true, value: { status: "undone" } };
}

/** What would stop one change's Undo that its status does not show (the store it lives in is gone, or the change
 *  carries no state to go back to). Null when nothing does. */
function revertProblem(change: ClassChange): { status: number; error: string } | null {
	switch (change.kind) {
		case "session-setting":
			return stores.chatStore.getChat(change.chatId) ? null : { status: 404, error: "That session was deleted" };
		case "note":
			return getLectureNote(change.courseId, change.noteId) ? null : { status: 404, error: "The lecture note was deleted" };
		case "teaching-note":
			return change.action === "added" || change.before ? null : { status: 422, error: "This change cannot be undone" };
		case "assessment":
			return change.before?.legacy || change.action === "added" || change.before ? null : { status: 422, error: "This change cannot be undone" };
		default:
			return null;
	}
}

/** Take one change back (the caller checked it still holds). */
function revertChange(courseId: string, change: ClassChange): Result<null> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "The class was deleted" };
	const done = { ok: true as const, value: null };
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
			if (!out.ok) return out;
			// S4: the session it was said in goes back too, while it still holds what this wrote
			const s = change.session;
			if (s && (change.field === "pace" || change.field === "difficulty" || change.field === "language") && sessionSettingOf(s.chatId, change.field) === s.after) writeSessionSetting(s.chatId, change.field, s.before);
			return done;
		}
		case "session-setting": {
			const out = writeSessionSetting(change.chatId, change.field, change.before);
			return out.ok ? done : out;
		}
		case "profile": {
			const out = writeLearnerNote(change.before);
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

/** S4: the feedback port of one class chat, with Undo's own revert to take a half-written feedback back. */
function feedbackPort(chatId: string): FeedbackPort | null {
	return feedbackPortFor(chatId, (change) => {
		const courseId = (change as { courseId: string }).courseId;
		// S4 review 4: a step that cannot be taken back says why (the applier reports it, never "nothing was changed")
		const out = revertChange(courseId, change);
		return out.ok ? null : out.error;
	});
}

/** S4: the feedback port of a class session (learn, practice, review, check); null for Short question (its own port
 *  carries it), the placement test and chats outside a class. */
export function sessionFeedbackPort(chatId: string): FeedbackPort | null {
	const link = stores.chatStore.getChat(chatId)?.course;
	return link && link.mode !== "ask" ? feedbackPort(chatId) : null;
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
			return {
				standing,
				upcoming,
				names,
				...(lectureLinksStale(c) ? { linksStale: true } : {}),
				// lectures first (2026-12-11): per-lecture progress and what to study next, from the same read
				// (the view sends each lecture's sessions as ids into its flat rows: resolved here, so the overview reads them)
				...(view?.lecturesProgress ? { lecturesProgress: withSessionRows(view.lecturesProgress, view.sessions) } : {}),
				...(view?.studyFocus ? { studyFocus: view.studyFocus } : {}),
			};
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
		// S4: feedback on how the class is taught, mapped to every change it implies (and the global profile)
		...((feedback) => (feedback ? { feedback } : {}))(feedbackPort(chatId)),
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

export type { TeachingNoteChange };

/** The timeline with each lecture's sessions as rows again (the course view sends ids into its flat `sessions`: Astra
 *  review, finding 12). */
function withSessionRows(view: LecturesProgressView, rows: CourseView["sessions"]): LecturesProgressView {
	const byId = new Map(rows.map((r) => [r.id, r]));
	const toRef = (r: CourseView["sessions"][number]) => ({ id: r.id, title: r.title, mode: r.mode, updatedAt: r.updatedAt, ...(r.finished ? { finished: true } : {}), ...(r.lectureWalk ? { walk: true } : {}), skillIds: [...(r.skillIds ?? [])] });
	return {
		lectures: view.lectures.map((l) => ({ ...l, sessions: sessionsOfGroup(l, byId, toRef) })),
		other: { ...view.other, sessions: sessionsOfGroup(view.other, byId, toRef) },
	};
}
