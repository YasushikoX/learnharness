/**
 * THE INPUT-EVENTS CONTRACT (Wave B, owner ruling 2026-09-26: "input
 * events now, in the same pass"): POST /api/chat carries `{chatId, input}`
 * — ONE explicit event, never a client transcript. The server owns the
 * record; a send tells it what HAPPENED, not what the client's list looks
 * like. The 409 merge-retry died with the full-list body (an input event
 * retries idempotently: nothing was appended when a POST is refused).
 *
 * The four events (the complete client-originated input taxonomy):
 *   text    — a learner-authored user message (composer send, initial
 *             topic, the demo error-fix loop)
 *   answer  — the pending question's graded result (QuestionAnswerData,
 *             built client-side exactly as today; a dismissal is an answer
 *             carrying its flag). Server-side this becomes the call's
 *             native tool result — fork 1's normal agent history.
 *   continue — run the next turn on the current record (mount
 *             continuations, job-settle re-syncs: the record ends at an
 *             answered question with no teacher reaction yet).
 *   retry   — retry a failed model response (issue #110), without new
 *             input. Failed attempts stay in the record; only the retry's
 *             temporary agent history omits the trailing failures.
 *
 * (The plan verdict input died 2026-09-26 with the verdict itself — the
 * learner's post-plan reply is a natural text message.)
 *
 * Server-originated delivery (the wake pipeline's steers) is NOT a client
 * input — the handler accepts it on the same path (TurnInput) so every
 * turn rides one composition.
 */

import { normalizeQuizType, CONFIDENCE_LEVELS, type QuestionAnswerData } from "./question-core.ts";
import type { ImageContent } from "@earendil-works/pi-ai";
import { validatePluginSubmissionImageArray, validatePluginSubmissionImages, type PluginSubmissionImages, type PluginSubmissionOccurrence } from "./plugin-submissions.ts";
import type { LhMarkerMessage, LhMessage } from "./native-messages.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { unshownFiguresNote } from "./figure-show.ts";
import { keyPointsOfCall } from "./question-quality.ts";
import {
	activeProblemOf,
	activeProblemOccurrenceOf,
	concludedByDismissalPair,
	cutOffWithoutText,
	emptyCutOffIds,
	isSideQuestionMarker,
	danglingQuestionOf,
	hasUnresolvedQuestion,
	newAnswerResult,
	newNextMessage,
	newProblemDismissedMarker,
	newReplyRecoveryMarker,
	newSketchDisputeMarker,
	newTeachingFeedbackMarker,
	newThinkingMessage,
	newUserMessage,
	newMessageId,
	questionCallsOf,
	pluginQuestionCallsOf,
	pendingProblemDismissalOf,
} from "./native-messages.ts";
import { QUESTION_TOOLS, toolQuestionKind } from "./pending.ts";
import { isPluginQuestionJson, type JsonValue, type PluginQuestionOccurrence } from "./plugin-questions.ts";
import { preparePluginProblemSubmissionImages, type PluginProblemSubmissionImages } from "./plugin-submissions.ts";
import { sessionFinishOf, newLessonFinishedMarker } from "./course-session.ts";
import type { CourseMode } from "./contracts/course.ts";
import type { SketchPayload } from "./contracts/sketch.ts";
import { isSketchId, parseSketchPayload, SketchPayloadError, sketchRefOf } from "./sketch.ts";
import { sketchStatesOf } from "./sketch-gate.ts";
import { isTeachingNoteMode, noteModeOf, teachingFeedbackText } from "./class-notes.ts";

export type PluginQuestionAnswerInput = { type: "plugin-question-answer"; questionId: string; occurrence: PluginQuestionOccurrence; answer: JsonValue; thinking?: string; readingThinking?: string; images?: PluginSubmissionImages };
export type PluginProblemSubmissionInput = { type: "plugin-problem-submission"; problemId: string; occurrence: PluginSubmissionOccurrence; submission: JsonValue; thinking?: string; images?: PluginProblemSubmissionImages };
export type DismissPluginQuestionInput = { type: "dismiss-plugin-question"; questionId?: string; occurrence: PluginQuestionOccurrence };

/** One client-originated input event (the POST body's `input`). */
export type ChatInput =
	| PluginQuestionAnswerInput
	| PluginProblemSubmissionInput
	| { type: "text"; text: string; images?: ImageContent[] }
	/** `sketch` (fork addition, 2026-10-26): the learner's handwriting as strokes — the server stores it and stamps its
	 *  own ref on the answer. An answer carries a sketch OR inline images (answer.images), never both. */
	| { type: "answer"; toolCallId: string; answer: QuestionAnswerData; sketch?: SketchPayload; occurrence?: PluginSubmissionOccurrence }
	| { type: "continue" }
	| { type: "continue-reply"; messageId: string }
	/** The failed-turn retry (issue #110): the banner's Retry button. */
	| { type: "retry"; failedHead?: string | null }
	/** Explicit replacement of the current malformed question batch. */
	| { type: "retry-question"; messageId: string; contentIndex: number; toolCallId: string }
	/** The practice dock's two buttons (owner, 2026-10-04): the learner's
	 *  thinking on the ACTIVE problem — one lane (owner 2026-10-05):
	 *  whether it claims an answer is read from the text. One
	 *  problem may carry many submissions; each is its own turn. */
	| {
			type: "thinking";
			problemCallId: string;
			text: string;
			/** Handwriting (fork): new strokes, or a kept page re-sent by id. A thinking carries a sketch OR images, never both. */
			sketch?: SketchPayload;
			sketchRef?: string;
			/** How sure the learner is of this answer, one of the confidence buttons' stops (owner, 2026-10-28). */
			confidence?: number;
			/** The learner pressed "I don't know": no answer is claimed, and no confidence goes with it. */
			dontKnow?: true;
			/** WP11: the learner pressed "I don't know" beside Hint: they do not know or cannot recall what the problem needs.
			 *  The tutor reveals and teaches it at once, concludes the problem as surrendered and re-asks it later. */
			surrender?: true;
			/** Inline images (upstream: camera / plugin editors). */
			images?: ImageContent[];
			occurrence?: PluginSubmissionOccurrence;
	  }
	/** The practice move-on signal (owner round 16): the learner's
	 *  explicit go-ahead during the between-problems pause — the Next
	 *  chip or Enter on an empty composer. Practice sessions only, and
	 *  only with nothing active (mid-problem input rides the dock). */
	| { type: "next" }
	/** The learner's dispute of the tutor's reading of a sketch (Android plan
	 *  M2): "that's not what I wrote", with what they wrote, optionally. A real,
	 *  recorded input — it re-opens the conclude gate and starts a turn. */
	| { type: "dispute"; sketchId: string; text?: string }
	/** The learner's Finish lesson (owner, 2026-10-25): course Learn
	 *  sessions only — logs the lesson finished (the skill becomes
	 *  learned) and the teacher wraps up. */
	| { type: "finish" }
	/** WP11: the learner stops a class session to say how the class should be taught (core/class-notes.ts). "class" also
	 *  saves it to the class's teaching notes (limited to this session's kind with `onlyThisMode`); "session" is for this
	 *  session only. Either way the tutor answers in one line and goes on adapted. `saved` is the server's own: the note
	 *  change the chat handler wrote (never read from the client). */
	| { type: "feedback"; text: string; scope: "class" | "session"; onlyThisMode?: boolean; requestId?: string };

/** A wake-pipeline steer delivery — same turn composition, server-origin.
 *  Wave C (2026-09-26): the idle wake carries EVERY queued marker as its
 *  input appends — with claimSteers deleted, the pump's wake is the only
 *  steer appender left (the in-run path hands markers to pi's own
 *  follow-up queue instead, so it never builds an input event). */
export type SteerInput = { type: "steers"; steers: LhMessage[] };

/** Every input the turn composition accepts. */
export type TurnInput = ChatInput | SteerInput;

/** The dismissal event (owner design 2026-10-03, "A2"): NEVER composes a
 *  turn — the silent route appends + persists and wakes nothing. The
 *  answer rides the event (mirroring the answer event) but must actually
 *  BE a dismissal: the silent path must never inject a live answer
 *  wake-free. Parallel question calls each get their own dismiss event;
 *  results reference their calls by id, so the appends stay independent. */
export type DismissInput =
	| DismissPluginQuestionInput
	| { type: "dismiss"; toolCallId: string; answer: QuestionAnswerData }
	/** The problem discard (practice, owner 2026-10-04): ask-style — the
	 *  silent route appends the UI-only marker and wakes nothing; the
	 *  conclude pair rides the user's NEXT input (inputAppends). */
	| { type: "dismiss-problem"; problemCallId: string };

/** Parse and validate a dismissal event off a request body. */
export function parseDismissInput(input: unknown): DismissInput {
	if (typeof input !== "object" || input === null) throw new ChatInputError("input must be an object");
	const i = input as Record<string, unknown>;
	if (i.type === "dismiss-plugin-question") {
		if (i.questionId !== undefined && (typeof i.questionId !== "string" || !i.questionId)) throw new ChatInputError("dismiss-plugin-question requires a valid questionId");
		return { type: "dismiss-plugin-question", ...(i.questionId !== undefined ? { questionId: i.questionId as string } : {}), occurrence: parsePluginQuestionOccurrence(i.occurrence) };
	}
	if (i.type === "dismiss-problem") {
		if (typeof i.problemCallId !== "string" || i.problemCallId.length === 0) {
			throw new ChatInputError("dismiss-problem input requires problemCallId");
		}
		return { type: "dismiss-problem", problemCallId: i.problemCallId };
	}
	if (i.type !== "dismiss") throw new ChatInputError(`unknown input type: ${String(i.type)}`);
	if (typeof i.toolCallId !== "string" || i.toolCallId.length === 0) {
		throw new ChatInputError("dismiss input requires toolCallId");
	}
	const answer = i.answer as QuestionAnswerData | undefined;
	if (typeof answer !== "object" || answer === null) {
		throw new ChatInputError("dismiss input requires the dismissal answer object");
	}
	if (answer.dismissed !== true) {
		throw new ChatInputError("dismiss input's answer must be a dismissal (dismissed: true)");
	}
	return { type: "dismiss", toolCallId: i.toolCallId, answer };
}

/** A mid-turn steer (owner arc 2026-10-03): the learner's composer message
 *  for a RUNNING turn — queued on pi's steering rail (agent.steer, drained
 *  at the next response boundary INSIDE the same run). NOT a follow-up:
 *  it never extends an ended run, and it never composes a turn of its own
 *  (a send with no live turn is a plain text send, which already exists).
 *  The id is client-minted (steer_<localid>): the queued indicator keys on
 *  it, and the drain's message events upsert the real card by the same id. */
export type UserSteerInput = { type: "steer"; id: string; text: string; images?: ImageContent[] };

/** Parse and validate a steer event off a request body. */
export function parseUserSteerInput(input: unknown): UserSteerInput {
	if (typeof input !== "object" || input === null) throw new ChatInputError("input must be an object");
	const i = input as Record<string, unknown>;
	if (i.type !== "steer") throw new ChatInputError(`unknown input type: ${String(i.type)}`);
	if (typeof i.id !== "string" || i.id.length === 0) {
		throw new ChatInputError("steer input requires a client-minted id");
	}
	const images = parseImages(i.images);
	if (typeof i.text !== "string" || (!i.text.trim() && !images)) {
		throw new ChatInputError("steer input requires non-empty text or images");
	}
	return { type: "steer", id: i.id, text: i.text, ...(images ? { images } : {}) };
}

/** The native appends a dismissal makes (pure — same orphan discipline
 *  as answers: the call must be a DANGLING question call, or — the
 *  practice variant — the ACTIVE problem). */
export function dismissAppends(record: { messages: LhMessage[] }, input: DismissInput): LhMessage[] {
	assertPluginQuestionInputAllowed(record.messages, input);
	if (input.type === "dismiss-plugin-question") throw new ChatInputError("Plugin question dismissal requires canonical server validation");
	if (input.type === "dismiss-problem") {
		const active = activeProblemOf(record.messages);
		if (!active || active.toolCallId !== input.problemCallId) {
			throw new ChatInputError("dismiss-problem input targets no active problem");
		}
		return [newProblemDismissedMarker(input.problemCallId)];
	}
	const pending = danglingQuestionOf(record.messages);
	if (!pending || pending.toolCallId !== input.toolCallId) {
		throw new ChatInputError("dismiss input targets no pending question call");
	}
	if (input.answer.kind !== toolQuestionKind(pending.tool)) {
		throw new ChatInputError("dismiss input's answer kind does not match the question");
	}
	return [newAnswerResult(input.toolCallId, pending.tool, input.answer, unshownFiguresNote(record.messages))];
}

/** WP11: Feedback is for a class session, never the placement test (it measures and is not taught). */
export function assertFeedbackAllowed(record: { course?: { mode: string } }): void {
	if (!record.course || record.course.mode === "placement" || record.course.mode === "ask") throw new ChatInputError("feedback input is a class-session affordance");
}

/** WP11: the learner's Feedback marker (pure). `requestId` rides its details so a retry of the same Feedback is
 *  recognized (review 1, finding 1). S4: nothing is written before the tutor reads it: the marker tells the tutor to apply
 *  it with feedback_apply (the class's settings and notes, or only this session's pace and problem size) in the turn it
 *  answers in. `course`: the session's class link (its mode decides "only in practice"). */
export function feedbackMarkerFor(input: Extract<ChatInput, { type: "feedback" }>, course?: { mode: string; courseId?: string }): LhMarkerMessage {
	const family = course ? noteModeOf(course.mode) : null;
	const mode = input.scope === "class" && input.onlyThisMode && isTeachingNoteMode(family) ? family : undefined;
	const content = teachingFeedbackText({ text: input.text.trim(), scope: input.scope, ...(mode ? { mode } : {}) });
	return newTeachingFeedbackMarker(content, {
		text: input.text.trim(),
		scope: input.scope,
		...(mode ? { mode } : {}),
		...(course?.courseId ? { courseId: course.courseId } : {}),
		...(input.requestId ? { requestId: input.requestId } : {}),
	});
}

/** WP11 review 1, finding 1: has this Feedback (its request id) already landed, in the transcript or held? */
export function feedbackSeen(record: { messages: readonly LhMessage[]; settings?: { heldFeedback?: readonly unknown[] } }, requestId: string | undefined): boolean {
	if (!requestId) return false;
	const is = (m: unknown) => {
		const marker = m as { role?: string; customType?: string; details?: { requestId?: unknown } } | null;
		return marker?.role === "custom" && marker.customType === "teaching-feedback" && marker.details?.requestId === requestId;
	};
	return record.messages.some(is) || (record.settings?.heldFeedback ?? []).some(is);
}

/** A malformed input event (the honest 400 — the orphan-trap discipline). */
export class ChatInputError extends Error {}

/** The most a learner may write when disputing a reading. */
export const DISPUTE_MAX_CHARS = 2000;
/** WP11 review 1, finding 1: a Feedback's client-minted request id. */
const FEEDBACK_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** WP11: a Feedback box's text (a teaching note holds 500 characters: core/class-notes.ts NOTE_TEXT_MAX). */
export const FEEDBACK_MAX_CHARS = 500;

/** An input's optional sketch, validated (the honest 400 on a bad one). */
function sketchOf(value: unknown): SketchPayload | undefined {
	if (value === undefined) return undefined;
	try {
		return parseSketchPayload(value);
	} catch (err) {
		if (err instanceof SketchPayloadError) throw new ChatInputError(err.message);
		throw err;
	}
}

/** New-question gate only: builtin semantics/settings are unchanged. Call
 * before effects and again against saved truth. New protocol requests still
 * require canonical server validation; this guard is not answer validation. */
export function assertPluginQuestionInputAllowed(messages: readonly LhMessage[], input: unknown): void {
	const type = input && typeof input === "object" ? (input as { type?: unknown }).type : undefined;
	// WP11 review 1, finding 8: a Feedback over an open question is held, never appended next to it
	if (type === "plugin-question-answer" || type === "dismiss-plugin-question" || type === "feedback") return;
	if (pluginQuestionCallsOf(messages).some(call => call.status === "answerable" || call.status === "unreadable")) {
		throw new ChatInputError("Answer or dismiss the pending plugin question first");
	}
}

function parsePluginQuestionOccurrence(value: unknown): PluginQuestionOccurrence {
	if (!value || typeof value !== "object") throw new ChatInputError("Plugin question input requires an exact occurrence");
	const o = value as Record<string, unknown>;
	if (typeof o.messageId !== "string" || !o.messageId || typeof o.toolCallId !== "string" || !o.toolCallId || typeof o.toolName !== "string" || !o.toolName || typeof o.contentIndex !== "number" || !Number.isSafeInteger(o.contentIndex) || o.contentIndex < 0) throw new ChatInputError("Plugin question input requires an exact occurrence");
	return { messageId: o.messageId, contentIndex: o.contentIndex, toolCallId: o.toolCallId, toolName: o.toolName };
}

function parseImages(value: unknown): ImageContent[] | undefined {
	if (value === undefined) return undefined;
	try {
		const images = validatePluginSubmissionImageArray(value);
		return images.length ? images : undefined;
	} catch (error) { throw new ChatInputError(error instanceof Error ? error.message : "Invalid submission images"); }
}
function parseImageChannels(value: unknown): PluginSubmissionImages | undefined {
	if (value === undefined) return undefined;
	try {
		const images = validatePluginSubmissionImages(value);
		return Object.keys(images).length ? images : undefined;
	} catch (error) { throw new ChatInputError(error instanceof Error ? error.message : "Invalid submission image channels"); }
}
function parseOptionalOccurrence(value: unknown, images: unknown): PluginSubmissionOccurrence | undefined {
	if (value !== undefined) return parsePluginQuestionOccurrence(value);
	if (images) throw new ChatInputError("Image-bearing submissions require an exact occurrence");
	return undefined;
}

/** Parse and validate an input event off a request body. */
export function parseChatInput(input: unknown): ChatInput {
	if (typeof input !== "object" || input === null) throw new ChatInputError("input must be an object");
	const i = input as Record<string, unknown>;
	switch (i.type) {
		case "plugin-problem-submission": {
			if (typeof i.problemId !== "string" || !i.problemId) throw new ChatInputError("plugin-problem-submission requires problemId");
			if (!isPluginQuestionJson(i.submission)) throw new ChatInputError("plugin-problem-submission requires finite JSON submission");
			if (i.thinking !== undefined && typeof i.thinking !== "string") throw new ChatInputError("Problem thinking must be text");
			let images;
			try { images = i.images === undefined ? undefined : preparePluginProblemSubmissionImages(i.images); }
			catch { throw new ChatInputError("Invalid problem submission images"); }
			return { type: "plugin-problem-submission", problemId: i.problemId, occurrence: parsePluginQuestionOccurrence(i.occurrence), submission: i.submission, ...(i.thinking !== undefined ? { thinking: i.thinking as string } : {}), ...(images ? { images } : {}) };
		}
		case "plugin-question-answer": {
			if (typeof i.questionId !== "string" || !i.questionId) throw new ChatInputError("plugin-question-answer requires questionId");
			if (!isPluginQuestionJson(i.answer)) throw new ChatInputError("plugin-question-answer requires finite JSON answer");
			if ((i.thinking !== undefined && typeof i.thinking !== "string") || (i.readingThinking !== undefined && typeof i.readingThinking !== "string")) throw new ChatInputError("Plugin question thinking must be text");
			const images = parseImageChannels(i.images);
			return { type: "plugin-question-answer", questionId: i.questionId, occurrence: parsePluginQuestionOccurrence(i.occurrence), answer: i.answer, ...(i.thinking !== undefined ? { thinking: i.thinking as string } : {}), ...(i.readingThinking !== undefined ? { readingThinking: i.readingThinking as string } : {}), ...(images ? { images } : {}) };
		}
		case "text": {
			const images = parseImages(i.images);
			if (typeof i.text !== "string" || (!i.text.trim() && !images)) {
				throw new ChatInputError("text input requires non-empty text or images");
			}
			return { type: "text", text: i.text, ...(images ? { images } : {}) };
		}
		case "answer": {
			if (typeof i.toolCallId !== "string" || i.toolCallId.length === 0) {
				throw new ChatInputError("answer input requires toolCallId");
			}
			if (typeof i.answer !== "object" || i.answer === null) {
				throw new ChatInputError("answer input requires the graded answer object");
			}
			const sketch = sketchOf(i.sketch);
			const answer = i.answer as QuestionAnswerData;
			const images = parseImageChannels(answer.images);
			if (sketch && images) throw new ChatInputError("an answer carries either a sketch or images, not both");
			const occurrence = parseOptionalOccurrence(i.occurrence, images);
			// The ref is the server's to derive, never the client's say.
			const { sketch: _clientRef, images: _images, ...fields } = answer;
			return {
				type: "answer",
				toolCallId: i.toolCallId,
				answer: { ...fields, ...(images ? { images } : {}), ...(sketch ? { sketch: sketchRefOf(sketch) } : {}) },
				...(sketch ? { sketch } : {}),
				...(occurrence ? { occurrence } : {}),
			};
		}
		case "continue":
			return { type: "continue" };
		case "continue-reply":
			if (typeof i.messageId !== "string" || !i.messageId) throw new ChatInputError("Continue requires the cut-off reply's id");
			return { type: "continue-reply", messageId: i.messageId };
		case "retry":
			if (i.failedHead === undefined) return { type: "retry" };
			if (i.failedHead !== null && (typeof i.failedHead !== "string" || !i.failedHead)) throw new ChatInputError("Retry requires a saved record head");
			return { type: "retry", failedHead: i.failedHead };
		case "retry-question":
			if (typeof i.messageId !== "string" || !i.messageId || typeof i.toolCallId !== "string" || !i.toolCallId ||
				typeof i.contentIndex !== "number" || !Number.isSafeInteger(i.contentIndex) || i.contentIndex < 0) {
				throw new ChatInputError("retry-question input requires an exact question occurrence");
			}
			return { type: "retry-question", messageId: i.messageId, contentIndex: i.contentIndex, toolCallId: i.toolCallId };
		case "thinking": {
			if (typeof i.problemCallId !== "string" || i.problemCallId.length === 0) {
				throw new ChatInputError("thinking input requires problemCallId");
			}
			const sketch = sketchOf(i.sketch);
			const images = parseImages(i.images);
			if (images && (sketch || i.sketchRef !== undefined)) throw new ChatInputError("thinking carries either a sketch or images, not both");
			const occurrence = parseOptionalOccurrence(i.occurrence, images);
			// A sketch or images may stand alone; without either the text is required (WP11: not with "I don't know" beside Hint).
			if (i.surrender !== undefined && i.surrender !== true) throw new ChatInputError("thinking surrender must be true");
			if (typeof i.text !== "string" || (!sketch && !images && i.surrender !== true && i.text.trim().length === 0)) {
				throw new ChatInputError("thinking input requires non-empty text or images");
			}
			if (i.sketchRef !== undefined && (sketch || !isSketchId(i.sketchRef))) {
				throw new ChatInputError("thinking sketchRef must be a sketch id and cannot ride with a sketch");
			}
			if (i.confidence !== undefined && !CONFIDENCE_LEVELS.some((l) => l.stop === i.confidence)) {
				throw new ChatInputError("thinking confidence must be one of the confidence levels");
			}
			if (i.dontKnow !== undefined && (i.dontKnow !== true || i.confidence !== undefined)) {
				throw new ChatInputError("thinking dontKnow must be true and cannot ride with a confidence");
			}
			const mark = {
				...(i.confidence !== undefined ? { confidence: i.confidence as number } : {}),
				...(i.dontKnow ? { dontKnow: true as const } : {}),
				...(i.surrender === true ? { surrender: true as const } : {}),
			};
			// A kept page re-sent with no new ink (M3): only its id travels; the server resolves it against the stored strokes.
			const carried = {
				...(typeof i.sketchRef === "string" ? { sketchRef: i.sketchRef } : sketch ? { sketch } : {}),
				...(images ? { images } : {}),
				...(occurrence ? { occurrence } : {}),
			};
			return { type: "thinking", problemCallId: i.problemCallId, text: i.text, ...carried, ...mark };
		}
		case "next":
			return { type: "next" };
		case "dispute":
			if (!isSketchId(i.sketchId)) throw new ChatInputError("dispute input requires a valid sketchId");
			if (i.text !== undefined && (typeof i.text !== "string" || i.text.length > DISPUTE_MAX_CHARS)) {
				throw new ChatInputError(`dispute text must be a string of at most ${DISPUTE_MAX_CHARS} characters`);
			}
			return typeof i.text === "string" && i.text.trim().length > 0
				? { type: "dispute", sketchId: i.sketchId, text: i.text }
				: { type: "dispute", sketchId: i.sketchId };
		case "finish":
			return { type: "finish" };
		case "feedback": {
			if (typeof i.text !== "string" || i.text.trim().length === 0) throw new ChatInputError("feedback input requires text");
			if (i.text.length > FEEDBACK_MAX_CHARS) throw new ChatInputError(`feedback text must be at most ${FEEDBACK_MAX_CHARS} characters`);
			if (i.scope !== "class" && i.scope !== "session") throw new ChatInputError("feedback scope must be class or session");
			if (i.onlyThisMode !== undefined && typeof i.onlyThisMode !== "boolean") throw new ChatInputError("feedback onlyThisMode must be a boolean");
			// WP11 review 1, finding 1: the client's id for this one Feedback, kept across its retries (deduped server-side)
			if (i.requestId !== undefined && (typeof i.requestId !== "string" || !FEEDBACK_REQUEST_ID.test(i.requestId))) throw new ChatInputError("feedback requestId must be 8 to 64 letters, digits, - or _");
			return { type: "feedback", text: i.text, scope: i.scope, ...(i.onlyThisMode ? { onlyThisMode: true } : {}), ...(typeof i.requestId === "string" ? { requestId: i.requestId } : {}) };
		}
		default:
			throw new ChatInputError(`unknown input type: ${String(i.type)}`);
	}
}

/**
 * The native appends an input event makes to the record (pure). The caller
 * persists them write-ahead; the agent's context is the record plus these.
 *
 * Answer validation is the orphan-400 discipline: the call must be a
 * DANGLING QUESTION call in the record (posed, never answered) — anything
 * else 400s honestly instead of silently interrupting a question or
 * double-answering.
 */
export function inputAppends(
	record: { messages: LhMessage[]; kind?: string; course?: { mode: string; courseId?: string } },
	input: ChatInput,
): LhMessage[] {
	assertPluginQuestionInputAllowed(record.messages, input);
	assertNativeSubmissionTarget(record.messages, input);
	switch (input.type) {
		case "plugin-problem-submission":
			throw new ChatInputError("Plugin problem submissions require canonical server validation");
		case "plugin-question-answer":
			throw new ChatInputError("Plugin question answers require canonical server validation");
		case "text":
			return [...dismissalConclusion(record), newUserMessage(input.text, input.images)];
		case "answer": {
			const pending = danglingQuestionOf(record.messages);
			if (!pending || pending.toolCallId !== input.toolCallId) {
				throw new ChatInputError("answer input targets no pending question call");
			}
			// The soft figure reminder (owner, 2026-11-12) is computed from the FULL record, so compaction never drops it.
			// The key points come from the call the server holds, never from the client's answer (WP6).
			return [newAnswerResult(input.toolCallId, pending.tool, input.answer, unshownFiguresNote(record.messages), keyPointsOfCall(pending.tool, pending.input), normalizeQuizType((pending.input as { type?: unknown } | null | undefined)?.type) === "final")];
		}
		case "continue":
			return dismissalConclusion(record);
		case "continue-reply": {
			// Without visible text there is nothing to continue: the turn re-runs from its saved input, like Retry, and
			// an empty cut-off never reaches the model again (emptyCutOffIds).
			const cutoff = requireCutOffReply(record.messages, input.messageId);
			return cutoff.hasText ? [newReplyRecoveryMarker()] : [];
		}
		case "retry":
			// The input already landed write-ahead. retryDrops affects only
			// the temporary agent history — nothing new appends here.
			return [];
		case "retry-question":
			return questionRecoveryAppends(record.messages, input);
		case "thinking": {
			const active = activeProblemOf(record.messages);
			if (!active || active.toolCallId !== input.problemCallId) {
				throw new ChatInputError("thinking input targets no active problem");
			}
			// WP11 review 1, finding 12: "I don't know" claims no answer, so a plugin problem takes it without its editor: text
			// only, and only for the exact occurrence (assertNativeSubmissionTarget above checked it against the active one)
			if (active.pluginProblem && !(input.surrender && input.occurrence && !input.sketch && input.sketchRef === undefined && !input.images?.length)) {
				throw new ChatInputError(input.surrender ? "\"I don't know\" on this problem needs its exact occurrence and no sketch or images" : "This problem requires its registered submission editor");
			}
			const ref = input.sketch ? sketchRefOf(input.sketch) : undefined;
			return [
				...dismissalConclusion(record),
				newThinkingMessage(input.problemCallId, input.text, ref, { confidence: input.confidence, dontKnow: input.dontKnow, surrender: input.surrender }, input.images),
			];
		}
		case "next": {
			// Honest 400s, the thinking gate's discipline: the signal is a
			// between-problems affordance — practice sessions only, nothing
			// active (mid-problem input rides the dock), and the client gates
			// make violations unreachable in practice anyway.
			if (record.kind !== "practice") {
				throw new ChatInputError("next input is a practice-session affordance");
			}
			if (activeProblemOf(record.messages)) {
				throw new ChatInputError("next input requires no active problem");
			}
			return [...dismissalConclusion(record), newNextMessage()];
		}
		case "dispute": {
			// Honest 400s (owner, M2): only a sketch the tutor has READ can be
			// disputed, and never over an open question — nothing else may
			// generate while a question dangles (the dock owns that moment).
			if (!sketchStatesOf(record.messages as AgentMessage[]).get(input.sketchId)?.read) {
				throw new ChatInputError("dispute input targets a sketch that has not been read");
			}
			if (danglingQuestionOf(record.messages)) throw new ChatInputError("dispute input requires no open question");
			return [...dismissalConclusion(record), newSketchDisputeMarker(input.sketchId, input.text)];
		}
		case "finish": {
			// Honest 400s: a course session, finished at most once, and never
			// over an open question or a live practice problem (answer or
			// dismiss it first).
			if (!record.course) throw new ChatInputError("finish input is a course-session affordance");
			// An Ask conversation (2026-11-25) has no end to log: it is never finished, never evidence.
			if (record.course.mode === "ask") throw new ChatInputError("an Ask conversation has no finish");
			// In a Learn session the marker is a REQUEST for the final problem (owner, 2026-11-13): it finishes nothing,
			// so it may be pressed again after a final problem that was not passed.
			if (sessionFinishOf(record.messages)) throw new ChatInputError("this session is already finished");
			if (danglingQuestionOf(record.messages)) throw new ChatInputError("finish input requires no open question");
			if (record.kind === "practice" && activeProblemOf(record.messages)) throw new ChatInputError("finish input requires no active problem");
			return [...dismissalConclusion(record), newLessonFinishedMarker(record.course.mode as CourseMode)];
		}
		case "feedback": {
			// WP11: a class session (not the placement test), never over an open question (its answer must stay adjacent:
			// the chat handler holds a Feedback given then, review 1 finding 8)
			assertFeedbackAllowed(record);
			if (hasUnresolvedQuestion(record.messages)) throw new ChatInputError("Answer or dismiss the open question first");
			return [...dismissalConclusion(record), feedbackMarkerFor(input, record.course)];
		}
	}
}

/** Reusable post-await guard against canonical saved truth. Legacy text-only
 * callers retain their existing ID-based contract; fresh images require binding. */
export function assertNativeSubmissionTarget(messages: readonly LhMessage[], input: ChatInput): void {
	if (input.type !== "answer" && input.type !== "thinking") return;
	const hasImages = input.type === "answer"
		? Object.values(input.answer.images ?? {}).some(images => images?.length)
		: !!input.images?.length;
	if (!input.occurrence) {
		if (hasImages) throw new ChatInputError("Image-bearing submissions require an exact occurrence");
		return;
	}
	let occurrence: PluginSubmissionOccurrence | undefined;
	if (input.type === "answer") {
		const pending = questionCallsOf(messages).find(call => call.status === "answerable");
		if (pending && pending.toolCallId === input.toolCallId) occurrence = {
			messageId: pending.messageId, contentIndex: pending.contentIndex, toolCallId: pending.toolCallId, toolName: pending.tool,
		};
	} else {
		const active = activeProblemOccurrenceOf(messages);
		if (active?.toolCallId === input.problemCallId) occurrence = active;
	}
	if (!occurrence || occurrence.messageId !== input.occurrence.messageId || occurrence.contentIndex !== input.occurrence.contentIndex || occurrence.toolCallId !== input.occurrence.toolCallId || occurrence.toolName !== input.occurrence.toolName) {
		throw new ChatInputError("Submission target is no longer active. Refresh the session.");
	}
}

/** Validate before any turn effects, then again against current saved truth.
 * Never accepts a failed/aborted generation (the existing Retry/new-message
 * paths own those), a stale occurrence, or an answerable sibling. */
export function questionRecoveryAppends(
	messages: readonly LhMessage[],
	input: Extract<ChatInput, { type: "retry-question" }>,
): LhMessage[] {
	assertPluginQuestionInputAllowed(messages, input);
	const calls = questionCallsOf(messages);
	const target = calls.find(call => call.messageId === input.messageId && call.contentIndex === input.contentIndex && call.toolCallId === input.toolCallId);
	if (!target || target.status !== "malformed") throw new ChatInputError("This malformed question is no longer available to retry. Refresh the session.");
	if (calls.some(call => call.status === "answerable")) throw new ChatInputError("Answer or discard the remaining question before retrying this one.");
	return calls.filter(call => call.status === "malformed").map(call => ({
		id: newMessageId(), role: "toolResult", toolCallId: call.toolCallId, toolName: call.tool,
		content: [{ type: "text", text: `Tool call "${call.tool}" could not be displayed as a complete question. The learner requested a replacement, not an answer. Re-issue the question with complete, valid arguments.` }],
		details: { questionRecovery: true }, isError: true, timestamp: Date.now(),
	}));
}

/** The failure owning the ephemeral banner. Plan presentation and
 * compaction do not resolve an error; substantive later input/output does.
 * This is deliberately broader than Retry eligibility below. */
export function failedResponseAtEnd(messages: readonly LhMessage[]): Extract<LhMessage, { role: "assistant" }> | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "custom" && (m.customType === "plan-block" || m.customType === "compaction" || isSideQuestionMarker(m))) continue;
		return m.role === "assistant" && m.stopReason === "error" ? m : undefined;
	}
	return undefined;
}

/** The server's refusal of a `continue` whose record no longer owes a reply (another tab's turn answered it): the client
 *  treats it as "the session moved on" and syncs, never posting again (follow-ups 1, finding 2). */
export const CONTINUE_NOT_OWED_TEXT = "The session moved on: the tutor already replied. Syncing the session.";
/** Learner-facing: why a failure or an empty cut-off has no Retry once a compaction landed after it. */
export const RETRY_AFTER_COMPACTION_TEXT = "This response cannot be retried after compaction. Send a new message to continue.";

const isCompactionMarker = (m: LhMessage) => m.role === "custom" && m.customType === "compaction";

export interface CutOffReply {
	messageId: string;
	hasText: boolean;
	/** An empty cut-off re-runs from its input, which a later compaction changed: like Retry, it is not offered. */
	blockedByCompaction?: true;
	/** An empty cut-off of a Continue: the reply's first part is on screen, the continuation added nothing (follow-ups 1). */
	afterContinue?: true;
	/** The recovery turn's temporary history omits these (pi's continue() rejects an assistant tail). */
	omittedOnRetry: Set<string>;
}

/** The reply at the end that the output limit cut off, when Continue (visible text) or Retry (none) owns it. A length
 * stop can be followed by the SDK's errors for its unexecuted tool calls. An unanswered question call in it belongs to
 * the malformed-question flow alone (one recovery per situation). */
export function cutOffReplyAtEnd(messages: readonly LhMessage[]): CutOffReply | undefined {
	const results: Extract<LhMessage, { role: "toolResult" }>[] = [];
	let compacted = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (isCompactionMarker(message)) { compacted = true; continue; }
		if (message.role === "custom" && (message.customType === "plan-block" || isSideQuestionMarker(message))) continue;
		if (message.role === "toolResult" && message.isError) { results.push(message); continue; }
		if (message.role !== "assistant" || message.stopReason !== "length") return;
		if (results.some(result => !message.content.some(block => block.type === "toolCall" && block.id === result.toolCallId && block.name === result.toolName))) return;
		if (questionCallsOf(messages).length > 0) return; // the newest assistant is this one: its unanswered question calls
		if (!cutOffWithoutText(message)) return { messageId: message.id, hasText: true, omittedOnRetry: new Set() };
		// The cut-off, and earlier empty cut-offs and failed attempts in a row (a Retry that was cut off again), leave
		// the tail. A cut-off with tool calls ends in pi's error results, which stay: the model re-issues those calls.
		const { ids: omittedOnRetry, before } = failedTail(messages);
		const afterContinue = before?.role === "custom" && before.customType === "reply-recovery";
		return { messageId: message.id, hasText: false, omittedOnRetry, ...(compacted ? { blockedByCompaction: true as const } : {}), ...(afterContinue ? { afterContinue: true as const } : {}) };
	}
}

export function requireCutOffReply(messages: readonly LhMessage[], messageId: string): CutOffReply {
	const cutoff = cutOffReplyAtEnd(messages);
	if (!cutoff || cutoff.messageId !== messageId) throw new ChatInputError("This cut-off reply is no longer the latest reply. Refresh the session.");
	if (cutoff.blockedByCompaction) throw new ChatInputError(RETRY_AFTER_COMPACTION_TEXT);
	// Follow-ups 1 (retryDrops' guard): an empty cut-off re-runs from the input before it; pi's continue() rejects an
	// assistant there.
	if (!cutoff.hasText) {
		const { before } = failedTail(messages);
		if (!before || before.role === "assistant") throw new ChatInputError("This cut-off reply has no input to retry from. Send a new message to continue.");
	}
	return cutoff;
}

/** A retained loop/save failure may have no saved assistant to omit. */
export function retryTurnDrops(messages: readonly LhMessage[], failedHead: string | null | undefined, retainedFailure?: string): Set<string> {
	if (failedHead !== undefined && (messages.at(-1)?.id ?? null) !== failedHead) throw new ChatInputError("The session changed before Retry. Refresh the session.");
	if (failedHead !== undefined && retainedFailure && !failedResponseAtEnd(messages)) {
		const { ids, before } = failedTail(messages);
		// A compaction is a boundary Retry may not cross, retained failure or not.
		if (before && isCompactionMarker(before)) throw new ChatInputError(`${retainedFailure}\n\n${RETRY_AFTER_COMPACTION_TEXT}`);
		if (before && before.role !== "assistant") return ids;
	}
	return retryDrops(messages);
}

/** True when the failure the banner shows can no longer be retried because a compaction landed after it, so the
 * banner says why instead of offering nothing. `retainedFailure`: the failure was retained by the server (a loop or
 * save failure with no saved failed response). */
export function failureBlockedByCompaction(messages: readonly LhMessage[], retainedFailure: boolean): boolean {
	let compacted = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (isCompactionMarker(m)) { compacted = true; continue; }
		if (m.role === "custom" && (m.customType === "plan-block" || isSideQuestionMarker(m))) continue;
		if (m.role === "assistant" && m.stopReason === "error") return compacted;
		return compacted && retainedFailure;
	}
	return false;
}

/** Does the record end in a failure with input that can be retried?
 * Aborts are deliberate stops; compaction after a failure requires new
 * learner input rather than a retry using a changed context. */
export function endsInFailedTurn(messages: readonly LhMessage[]): boolean {
	const { failed, before } = failedTail(messages);
	return failed && before !== undefined && before.role !== "assistant";
}

/** The ids omitted ONLY from the retry's temporary agent history.
 * Failed attempts (including partial text and their ids) stay on disk.
 * Pi's provider conversion already skips error/aborted responses, but
 * continue() rejects an assistant tail BEFORE conversion. Omitting the
 * trailing failures lets that continuation start from the saved input or
 * completed tool results without replaying tools or resubmitting input.
 * Plan blocks may follow the failure and stay; later compaction blocks
 * Retry without changing compaction itself. */
export function retryDrops(messages: readonly LhMessage[]): Set<string> {
	const { ids, failed, before } = failedTail(messages);
	if (!failed) {
		const failure = failedResponseAtEnd(messages);
		if (failure) {
			throw new ChatInputError(`${failure.errorMessage ?? "An error occurred."}\n\n${RETRY_AFTER_COMPACTION_TEXT}`);
		}
		throw new ChatInputError("retry input requires a failed turn to retry");
	}
	if (!before || before.role === "assistant") throw new ChatInputError("retry input leaves no input to continue from");
	return ids;
}

/** Walk back over failed assistants and UI-only plan blocks. A compaction
 * is a boundary, not a marker Retry may cross. A failure AFTER a compaction
 * can still retry: that compacted context was already its starting state.
 * Empty cut-offs are walked over too: when the recovery turn of one fails,
 * its Retry continues from the same input. */
function failedTail(messages: readonly LhMessage[]): { ids: Set<string>; failed: boolean; before: LhMessage | undefined } {
	const ids = new Set<string>();
	const empty = emptyCutOffIds(messages);
	let failed = false;
	let i = messages.length - 1;
	for (; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "assistant" && m.stopReason === "error") { ids.add(m.id); failed = true; }
		else if (empty.has(m.id)) ids.add(m.id);
		else if (!(m.role === "custom" && (m.customType === "plan-block" || isSideQuestionMarker(m)))) break;
	}
	return { ids, failed, before: messages[i] };
}

/** The deferred conclude synthesis (owner ruling, 2026-10-04): a
 *  problem-dismissal marker waits for the user's next input — the pair
 *  (synthetic conclude call + ack) rides ahead of it, so the agent reads
 *  the dismissal through its own vocabulary and the slot frees. Pure;
 *  empty when nothing dismissals pend. */
function dismissalConclusion(record: { messages: LhMessage[] }): LhMessage[] {
	const problemCallId = pendingProblemDismissalOf(record.messages);
	return problemCallId ? concludedByDismissalPair(problemCallId) : [];
}

/** Is this tool name a question tool (dock-owned, answer-gated)? */
export function isQuestionTool(name: string): boolean {
	return (QUESTION_TOOLS as readonly string[]).includes(name);
}
