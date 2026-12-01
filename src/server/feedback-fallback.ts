import type { LhMessage } from "../core/native-messages.ts";
import { isTeachingNoteMode, noteModeOf, TEACHING_FEEDBACK_MARKER, type TeachingNoteChange } from "../core/class-notes.ts";
import { FEEDBACK_APPLY_TOOL } from "../core/feedback-changes.ts";
import { sessionFinishOf } from "../core/course-session.ts";
import { addTeachingNote, feedbackNoteId, heldFeedbackOf, revertTeachingNoteChange, teachingNoteChangeStatus } from "./class-notes.ts";
import { stores } from "./stores.ts";

/**
 * A class Feedback is never lost (S4 review 1; owner: "feedback must change any setting by itself and never be lost").
 * Since S4 the tutor applies a Feedback itself with `feedback_apply`, in the turn it answers in. When that turn settles or
 * fails WITHOUT a clean `feedback_apply` (Stop, a provider error, a reply in prose only), the Feedback's own words are
 * saved as a class teaching note — WP11's behaviour, with its deterministic id (chat + request id), so a second settle
 * finds the note instead of adding another. The change rides the Feedback marker (`details.change`, `fallback: true`):
 * its card shows it, with Undo (class-changes.ts reads it from the record).
 *
 * A later turn that answers the same Feedback with a clean `feedback_apply` (a Retry, or the next message after a Stop:
 * no finished reply came between) supersedes the fallback: the note is taken back (only while the class still holds
 * exactly what it wrote) and the marker drops its change (`superseded: true`); the tutor's own changes are its card.
 *
 * Feedback held over an open question (WP11 review 1, finding 8) rides the next learner input into the transcript, so the
 * turn that reads it settles it the same way. A session that is finished while one is still held saves it the same way.
 */

type Details = { text?: unknown; scope?: unknown; mode?: unknown; courseId?: unknown; change?: unknown; requestId?: unknown; fallback?: unknown; superseded?: unknown };

const detailsOf = (m: unknown): Details => ((m as { details?: unknown } | null)?.details ?? {}) as Details;

/** A Feedback for the whole class (scope "class"), the kind that writes to it. */
function isClassFeedback(m: unknown): boolean {
	const msg = m as { role?: unknown; customType?: unknown } | null;
	return msg?.role === "custom" && msg.customType === TEACHING_FEEDBACK_MARKER && detailsOf(m).scope === "class";
}

/** A `feedback_apply` that went through (its changes are on the class). */
function cleanApply(m: unknown): boolean {
	const msg = m as { role?: unknown; toolName?: unknown; isError?: unknown } | null;
	return msg?.role === "toolResult" && msg.toolName === FEEDBACK_APPLY_TOOL && msg.isError !== true;
}

/** A reply the tutor finished (not a failure, a Stop or a cut-off): after one, the Feedback before it had its answer. */
function finishedReply(m: unknown): boolean {
	const msg = m as { role?: unknown; stopReason?: unknown } | null;
	return msg?.role === "assistant" && msg.stopReason === "stop";
}

/** Save one Feedback's words as the class's teaching note (idempotent). Null when it could not be saved (logged; the
 *  next settle tries again). */
function saveFallbackNote(chatId: string, courseId: string, marker: LhMessage, family: string | null): TeachingNoteChange | null {
	const d = detailsOf(marker);
	const text = typeof d.text === "string" ? d.text : "";
	const mode = isTeachingNoteMode(d.mode) && d.mode === family ? d.mode : undefined;
	const requestId = typeof d.requestId === "string" && d.requestId ? d.requestId : marker.id;
	const out = addTeachingNote(courseId, { text, source: "session", ...(mode ? { mode } : {}), chatId, id: feedbackNoteId(chatId, requestId) });
	if (!out.ok) {
		console.error(`[chat ${chatId}] Feedback not saved as a teaching note: ${out.error}`);
		return null;
	}
	return out.value;
}

/**
 * Settle a class session's Feedback after a turn: `turnIds` are the messages this turn added (empty when it failed before
 * saving any). Returns true when the record changed (the caller emits record-changed). Never throws.
 */
export function settleClassFeedback(chatId: string, turnIds: ReadonlySet<string>): boolean {
	try {
		const chat = stores.chatStore.getChat(chatId);
		const link = chat?.course;
		if (!chat || !link || link.mode === "ask") return false;
		const family = noteModeOf(link.mode);
		if (family === null) return false;
		const courseId = link.courseId;
		const messages = chat.messages;
		let turnStart = messages.findIndex((m) => turnIds.has(m.id));
		if (turnStart < 0) turnStart = messages.length;
		const appliedThisTurn = messages.slice(turnStart).some(cleanApply);
		let next: LhMessage[] | null = null;
		const put = (i: number, details: Details) => {
			next ??= [...messages];
			next[i] = { ...(messages[i] as object), details } as LhMessage;
		};
		for (const [i, m] of messages.entries()) {
			if (!isClassFeedback(m)) continue;
			const d = detailsOf(m);
			if (d.change !== undefined) {
				// a fallback this turn's own feedback_apply supersedes: the Feedback had no finished reply before this turn
				if (d.fallback !== true || !appliedThisTurn || i >= turnStart || messages.slice(i + 1, turnStart).some(finishedReply)) continue;
				const change = d.change as TeachingNoteChange;
				const course = stores.courseStore.getCourse(courseId);
				// the learner changed the note since: it is theirs now (never clobbered); its card says so
				if (!course || teachingNoteChangeStatus(course, change) !== "applied") continue;
				const out = revertTeachingNoteChange(courseId, change);
				if (!out.ok) {
					console.error(`[chat ${chatId}] fallback note not superseded: ${out.error}`);
					continue;
				}
				const { change: _change, fallback: _fallback, ...rest } = d;
				put(i, { ...rest, superseded: true });
				continue;
			}
			if (d.superseded === true) continue;
			// applied by the tutor (in its turn, or since)
			if (messages.slice(i + 1).some(cleanApply)) continue;
			const saved = saveFallbackNote(chatId, courseId, m, family);
			if (saved) put(i, { ...d, change: saved, fallback: true });
		}
		let changed = false;
		if (next) {
			stores.chatStore.saveMessages(chatId, next);
			changed = true;
		}
		// held over a question in a session that is now finished: no learner input will carry it in
		if (sessionFinishOf(messages)) changed = settleHeldFeedback(chatId) || changed;
		return changed;
	} catch (err) {
		console.error(`[chat ${chatId}] Feedback not settled:`, err);
		return false;
	}
}

/** Save every class Feedback still held by a chat as its teaching note (the session ended without reading it). */
export function settleHeldFeedback(chatId: string): boolean {
	const chat = stores.chatStore.getChat(chatId);
	const link = chat?.course;
	if (!chat?.settings || !link) return false;
	const family = noteModeOf(link.mode);
	if (family === null || link.mode === "ask") return false;
	const held = heldFeedbackOf(chat);
	let changed = false;
	const kept = held.map((m) => {
		if (!isClassFeedback(m) || detailsOf(m).change !== undefined) return m;
		const saved = saveFallbackNote(chatId, link.courseId, m as LhMessage, family);
		if (!saved) return m;
		changed = true;
		return { ...m, details: { ...detailsOf(m), change: saved, fallback: true } } as typeof m;
	});
	if (changed) stores.chatStore.saveSettings(chatId, { ...chat.settings, heldFeedback: kept });
	return changed;
}
