import { createHash } from "node:crypto";
import type { CourseRecord } from "../core/contracts.ts";
import type { LhMarkerMessage, LhMessage } from "../core/native-messages.ts";
import { newClassNotesUpdateMarker } from "../core/native-messages.ts";
import { isTombstone, upsertEntry } from "../core/assessments.ts";
import {
	boundTeachingNotes,
	classNotesSection,
	classNotesSnapshot,
	classNotesUpdate,
	classNotesUpdateText,
	cleanNoteText,
	isClassMaterial,
	knownClassNotes,
	liveTeachingNotes,
	noteModeOf,
	readTeachingNoteEntries,
	sameTeachingNoteEntry,
	sanitizeKnown,
	sanitizeTeachingNote,
	TEACHING_FEEDBACK_MARKER,
	TEACHING_NOTES_MAX,
	type ClassMaterial,
	type KnownClassNotes,
	type OwnNoteWrite,
	type TeachingNote,
	type TeachingNoteEntry,
	type TeachingNoteMode,
	type TeachingNoteSource,
	type TeachingNoteChange,
} from "../core/class-notes.ts";
export type { TeachingNoteChange } from "../core/class-notes.ts";
import { editSkillFocus, sanitizeSkillFocus, type SkillFocusState } from "../core/skill-focus.ts";
import { activeCompactionOf, keptIndexFor } from "../core/compaction.ts";
import { FEEDBACK_APPLY_TOOL } from "../core/feedback-changes.ts";
import type { Difficulty } from "../core/difficulty.ts";
import { stores } from "./stores.ts";

/**
 * Class teaching notes, the material kind, the class's practice difficulty and focus / skip (WP11, 2026-11-30;
 * core/class-notes.ts, core/skill-focus.ts; docs/courses.md "Class teaching notes"). The one writer of these fields:
 * the class page's routes, Short question's tools (server/class-changes.ts), a session's Feedback (chat-handler) and the
 * session tutor's `class_note_save` all write through here, and each write returns the change a card shows with Undo.
 */

type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

/** A fresh stamp, always after `prev` (two writes in one millisecond still order). */
const stampAfter = (prev?: string) => new Date(Math.max(Date.now(), prev ? Date.parse(prev) + 1 : 0)).toISOString();

function entriesOf(course: CourseRecord): TeachingNoteEntry[] {
	return readTeachingNoteEntries(course.teachingNotes);
}

function write(courseId: string, entries: readonly TeachingNoteEntry[]): CourseRecord | null {
	return stores.courseStore.updateCourse(courseId, { teachingNotes: boundTeachingNotes(entries) });
}

export function teachingNotesOf(courseId: string): TeachingNote[] | null {
	const course = stores.courseStore.getCourse(courseId);
	return course ? liveTeachingNotes(course.teachingNotes) : null;
}

export function parseNoteMode(raw: unknown): { ok: true; mode: TeachingNoteMode | null } | { ok: false; error: string } {
	if (raw === null || raw === undefined || raw === "" || raw === "all") return { ok: true, mode: null };
	return raw === "learn" || raw === "practice" || raw === "review" ? { ok: true, mode: raw } : { ok: false, error: "mode must be learn, practice, review, or null for every session" };
}

/** The id of the note a class Feedback falls back to when the tutor did not apply it (S4 review 1; WP11 review 1,
 *  finding 1 minted it the same way): from its chat and the request id, so a second settle (or a retry) finds the note
 *  the first wrote instead of adding another. */
export function feedbackNoteId(chatId: string, requestId: string): string {
	return `tn_${createHash("sha256").update(`${chatId}\n${requestId}`).digest("hex").slice(0, 12)}`;
}

/** Add a note. `id` makes it idempotent: a live note with that id, from the same chat and source, is returned as the
 *  addition again; a tombstone with it (a rolled-back attempt) is replaced. (WP11's Feedback minted it from its request
 *  id; since S4 the tutor applies a Feedback, and a retried Feedback is deduplicated by its marker's request id.) */
export function addTeachingNote(courseId: string, input: { text: unknown; source: TeachingNoteSource; mode?: TeachingNoteMode | null; chatId?: string; id?: string }): Result<TeachingNoteChange> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	const text = cleanNoteText(input.text);
	if (!text) return { ok: false, status: 400, error: "the note needs some text" };
	const entries = entriesOf(course);
	const prior = input.id ? entries.find((e) => e.id === input.id) : undefined;
	if (prior && !isTombstone(prior)) {
		if (prior.chatId !== input.chatId || prior.source !== input.source) return { ok: false, status: 409, error: "that note id is already taken" };
		return { ok: true, value: { kind: "teaching-note", courseId, action: "added", before: null, after: prior, id: prior.id, stamp: prior.updatedAt } };
	}
	if (entries.filter((e) => !isTombstone(e)).length >= TEACHING_NOTES_MAX) return { ok: false, status: 409, error: `a class holds at most ${TEACHING_NOTES_MAX} teaching notes: remove or merge one first` };
	const now = stampAfter(prior?.updatedAt);
	const note: TeachingNote = { id: input.id ?? `tn_${crypto.randomUUID().slice(0, 12)}`, text, source: input.source, ...(input.mode ? { mode: input.mode } : {}), ...(input.chatId ? { chatId: input.chatId } : {}), createdAt: now, updatedAt: now };
	if (!write(courseId, prior ? upsertEntry<TeachingNoteEntry>(entries, note) : [...entries, note])) return { ok: false, status: 404, error: "Unknown course" };
	return { ok: true, value: { kind: "teaching-note", courseId, action: "added", before: null, after: note, id: note.id, stamp: note.updatedAt } };
}

export function updateTeachingNote(courseId: string, id: string, input: { text?: unknown; mode?: TeachingNoteMode | null }): Result<TeachingNoteChange> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	const entries = entriesOf(course);
	const held = entries.find((e) => e.id === id);
	if (!held || isTombstone(held)) return { ok: false, status: 404, error: "No teaching note has that id" };
	const text = input.text === undefined ? held.text : cleanNoteText(input.text);
	if (!text) return { ok: false, status: 400, error: "the note needs some text (to remove it, remove it)" };
	const mode = input.mode === undefined ? held.mode : (input.mode ?? undefined);
	const { mode: _old, ...rest } = held;
	const after: TeachingNote = { ...rest, text, ...(mode ? { mode } : {}), updatedAt: stampAfter(held.updatedAt) };
	if (!write(courseId, upsertEntry(entries, after))) return { ok: false, status: 404, error: "Unknown course" };
	return { ok: true, value: { kind: "teaching-note", courseId, action: "updated", before: held, after, id, stamp: after.updatedAt } };
}

export function removeTeachingNote(courseId: string, id: string): Result<TeachingNoteChange> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	const entries = entriesOf(course);
	const held = entries.find((e) => e.id === id);
	if (!held || isTombstone(held)) return { ok: false, status: 404, error: "No teaching note has that id" };
	const stamp = stampAfter(held.updatedAt);
	if (!write(courseId, upsertEntry<TeachingNoteEntry>(entries, { id, deleted: true, updatedAt: stamp }))) return { ok: false, status: 404, error: "Unknown course" };
	return { ok: true, value: { kind: "teaching-note", courseId, action: "removed", before: held, after: null, id, stamp } };
}

/** Is the change still exactly what the class holds? */
export function teachingNoteChangeStatus(course: CourseRecord, change: TeachingNoteChange): "applied" | "changed" {
	const held = entriesOf(course).find((e) => e.id === change.id);
	return sameTeachingNoteEntry(held, change.after ?? { id: change.id, deleted: true, updatedAt: change.stamp }) ? "applied" : "changed";
}

/** Undo one note change (the caller checked it still holds): an addition becomes a newer tombstone, an edit or a
 *  removal puts the earlier note back with a fresh stamp (so the card that wrote it no longer holds). */
export function revertTeachingNoteChange(courseId: string, change: TeachingNoteChange): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "The class was deleted" };
	const entries = entriesOf(course);
	const before = change.before ? sanitizeTeachingNote(change.before) : null;
	let next: TeachingNoteEntry[];
	if (change.action === "added") next = upsertEntry<TeachingNoteEntry>(entries, { id: change.id, deleted: true, updatedAt: stampAfter(change.stamp) });
	else if (before) next = upsertEntry<TeachingNoteEntry>(entries, { ...before, updatedAt: stampAfter(change.stamp) });
	else return { ok: false, status: 422, error: "This change cannot be undone" };
	const out = write(courseId, next);
	return out ? { ok: true, value: out } : { ok: false, status: 404, error: "The class was deleted" };
}

// ─── material, difficulty, focus / skip ────────────────────────────────────

export function setCourseMaterial(courseId: string, material: ClassMaterial | undefined): CourseRecord | null {
	return stores.courseStore.updateCourse(courseId, { material });
}

export function setCourseDifficulty(courseId: string, difficulty: Difficulty | undefined): CourseRecord | null {
	return stores.courseStore.updateCourse(courseId, { difficulty });
}

/** Focus or skip some approved skills (`null` = back to normal). Returns each edited skill's state before and after. */
export function setSkillFocus(courseId: string, edits: Record<string, SkillFocusState | null>): Result<{ before: Record<string, SkillFocusState | null>; after: Record<string, SkillFocusState | null>; course: CourseRecord }> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	const ids = Object.keys(edits);
	if (ids.length === 0) return { ok: false, status: 400, error: "name at least one skill" };
	const unknown = ids.filter((id) => !course.skills.includes(id));
	if (unknown.length > 0) return { ok: false, status: 400, error: `not a skill of this class: ${unknown.join(", ")}` };
	const held = sanitizeSkillFocus(course.skillFocus);
	const before = Object.fromEntries(ids.map((id) => [id, held[id]?.state ?? null]));
	const next = editSkillFocus(held, edits, new Date().toISOString());
	const out = stores.courseStore.updateCourse(courseId, { skillFocus: Object.keys(next).length > 0 ? next : undefined });
	if (!out) return { ok: false, status: 404, error: "Unknown course" };
	return { ok: true, value: { before, after: Object.fromEntries(ids.map((id) => [id, next[id]?.state ?? null])), course: out } };
}

// ─── reaching the model ────────────────────────────────────────────────────

/** The block and snapshot a new session of this mode is born with (frozen into its settings). */
export function classNotesBirth(course: CourseRecord, mode: string): { section: string; seen: KnownClassNotes } | undefined {
	if (noteModeOf(mode) === null) return undefined;
	const notes = liveTeachingNotes(course.teachingNotes);
	return { section: classNotesSection({ notes, material: course.material, mode }), seen: classNotesSnapshot(notes, course.material, mode) };
}

/** The notes this session wrote itself: its Feedback card's change (before S4), a `class_note_*` tool result's, or (S4)
 *  the teaching-note changes of a `feedback_apply` result. */
function ownWrite(m: unknown): OwnNoteWrite[] | null {
	const msg = m as { role?: string; customType?: string; details?: unknown; toolName?: string; isError?: boolean } | null;
	let changes: unknown[] = [];
	if (msg?.role === "custom" && msg.customType === TEACHING_FEEDBACK_MARKER) changes = [(msg.details as { change?: unknown } | null)?.change];
	else if (msg?.role === "toolResult" && !msg.isError && typeof msg.toolName === "string") {
		if (msg.toolName.startsWith("class_note_")) changes = [(msg.details as { change?: unknown } | null)?.change];
		else if (msg.toolName === FEEDBACK_APPLY_TOOL) changes = ((all) => (Array.isArray(all) ? all : []))((msg.details as { changes?: unknown } | null)?.changes);
	}
	const writes = changes.flatMap((change): OwnNoteWrite[] => {
		// S4 review 8: a material kind this session set itself is known to it (no update note echoes it back)
		const m = change as { kind?: unknown; field?: unknown; after?: unknown } | undefined;
		if (m?.kind === "setting" && m.field === "material") return [{ before: null, after: null, material: isClassMaterial(m.after) ? m.after : null }];
		const c = change as Partial<TeachingNoteChange> | undefined;
		if (!c || c.kind !== "teaching-note") return [];
		return [{ before: c.before ? sanitizeTeachingNote(c.before) : null, after: c.after ? sanitizeTeachingNote(c.after) : null }];
	});
	return writes.length > 0 ? writes : null;
}

/** What the session's model still reads: after a compaction, only from its cut on (an update before it was summarized
 *  away, so it is delivered again). */
function readMessages(messages: readonly LhMessage[]): readonly LhMessage[] {
	const active = activeCompactionOf(messages);
	if (!active) return messages;
	const kept = keptIndexFor(messages, active);
	return kept > 0 ? messages.slice(kept) : messages;
}

/**
 * The hidden note for a live course session whose class's teaching notes (or material kind) changed since it last
 * knew them; null when nothing changed, the chat is not a class session that reads notes, or the class is gone. Read
 * at the start of each learner turn and appended with the turn's input, so the system prompt never changes.
 */
export function classNotesUpdateFor(chatId: string, messages: readonly LhMessage[]): LhMessage | null {
	const chat = stores.chatStore.getChat(chatId);
	const link = chat?.course;
	if (!chat || !link || noteModeOf(link.mode) === null) return null;
	const course = stores.courseStore.getCourse(link.courseId);
	if (!course) return null;
	const birth = chat.settings?.classNotesSeen ? sanitizeKnown(chat.settings.classNotesSeen) : undefined;
	const known = knownClassNotes(birth, readMessages(messages), link.mode, ownWrite);
	const update = classNotesUpdate(known, liveTeachingNotes(course.teachingNotes), course.material, link.mode);
	if (!update) return null;
	return newClassNotesUpdateMarker(classNotesUpdateText(update, link.mode), update.state) as LhMessage;
}

// ─── Feedback given while a question is open (WP11 review 1, finding 8) ────

/** The Feedback markers a chat holds until its next learner input carries them into the transcript. */
export function heldFeedbackOf(chat: { settings?: { heldFeedback?: unknown } } | null | undefined): LhMarkerMessage[] {
	const held = chat?.settings?.heldFeedback;
	return Array.isArray(held) ? (held.filter((m) => (m as { role?: unknown; customType?: unknown } | null)?.role === "custom" && (m as { customType?: unknown }).customType === TEACHING_FEEDBACK_MARKER) as LhMarkerMessage[]) : [];
}

/** Hold one Feedback marker (read-modify-write of the chat's settings, synchronous). False when the chat is gone. */
export function holdFeedback(chatId: string, marker: LhMarkerMessage): boolean {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat) return false;
	stores.chatStore.saveSettings(chatId, { ...(chat.settings ?? {}), heldFeedback: [...heldFeedbackOf(chat), marker] });
	return true;
}

/** Drop the held markers that are now in the transcript (by id); the rest stay held. */
export function releaseHeldFeedback(chatId: string, ids: readonly string[]): void {
	if (ids.length === 0) return;
	const chat = stores.chatStore.getChat(chatId);
	if (!chat?.settings?.heldFeedback) return;
	const gone = new Set(ids);
	const left = heldFeedbackOf(chat).filter((m) => !gone.has(m.id));
	const { heldFeedback: _held, ...rest } = chat.settings;
	stores.chatStore.saveSettings(chatId, left.length > 0 ? { ...rest, heldFeedback: left } : rest);
}
