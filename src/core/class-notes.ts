/**
 * Class teaching notes (WP11, 2026-11-30; docs/courses.md "Class teaching notes"). PURE, browser-safe.
 *
 * The owner: "Giving feedback about a class and how it is taught is very hard. Feedback should be able to apply to ONE
 * class only, not the whole app. It should live in that class's notes", and "class feedback overrides the global stuff".
 *
 * A class carries a short list of TEACHING NOTES (`CourseRecord.teachingNotes`): how the learner wants this class taught
 * ("stop explaining with analogies", "give me the answer when I say I don't know"), written on the class page, through
 * Short question, or from a session's Feedback box (or by the session's tutor when the learner said it in the chat). A
 * note may be limited to one kind of session (`mode`: learn, practice or review); absent, it applies to every session of
 * the class. The list is synced per item like the assessments (tombstones, `mergeEntries`).
 *
 * A class also says what kind of material it is (`CourseRecord.material`: mostly reasoning, mostly memorization, or
 * mixed; absent = mixed, judged per skill) and may carry its own practice difficulty (`CourseRecord.difficulty`, the
 * same pattern as its pace).
 *
 * PRECEDENCE, in the prompt and in the docs (class redesign phase 1, S4): class teaching notes > the learner's class
 * settings (depth, pace, problem size, material) > what the class's exams say > estimates > the global learner profile
 * (`<learner>`) > the default method. Accuracy, grading honesty and safety are never overridden.
 *
 * WHERE THEY REACH THE MODEL. A session is born with a `<class-notes>` block (`classNotesSection`), frozen into its
 * record like the learner profile, so the system prompt never changes mid-session (the prompt cache survives). What
 * changes after its birth reaches it on its next turn as one hidden bracketed note in the transcript
 * (`classNotesUpdate`, read against what the session already knows: `knownClassNotes`). Empty notes and no material =
 * no block at all: the prompt is byte-identical to a class without notes.
 */

import { boundEntries, isTombstone, readEntries, type Tombstone } from "./assessments.ts";

export type TeachingNoteSource = "class-page" | "short-question" | "session";
export const TEACHING_NOTE_SOURCES: readonly TeachingNoteSource[] = ["class-page", "short-question", "session"];

/** The kinds of session a note may be limited to (absent: every session of the class). */
export type TeachingNoteMode = "learn" | "practice" | "review";
export const TEACHING_NOTE_MODES: readonly TeachingNoteMode[] = ["learn", "practice", "review"];

export interface TeachingNote {
	/** "tn_" + random. */
	id: string;
	/** The note, trimmed, at most NOTE_TEXT_MAX characters. */
	text: string;
	source: TeachingNoteSource;
	/** Only sessions of this kind follow it; absent = every session of the class. */
	mode?: TeachingNoteMode;
	/** The session it was given in (a Feedback box, the tutor's `class_note_save`, a Short question chat). */
	chatId?: string;
	createdAt: string;
	/** ISO — the last write; the sync merge keeps the later one per id. */
	updatedAt: string;
}

export type TeachingNoteEntry = TeachingNote | Tombstone;

/** A note change, as a card shows it and Undo reads it (server/class-notes.ts writes it; server/class-changes.ts undoes it). */
export interface TeachingNoteChange {
	kind: "teaching-note";
	courseId: string;
	action: "added" | "updated" | "removed";
	before: TeachingNote | null;
	after: TeachingNote | null;
	/** The entry written and its stamp: Undo is offered while the list still holds exactly this. */
	id: string;
	stamp: string;
}

/** What a class is mostly made of (absent = mixed: judge per skill). */
export type ClassMaterial = "reasoning" | "memorization" | "mixed";
export const CLASS_MATERIALS: readonly ClassMaterial[] = ["reasoning", "memorization", "mixed"];
export const MATERIAL_LABELS: Record<ClassMaterial, string> = { reasoning: "Mostly reasoning", memorization: "Mostly memorization", mixed: "Mixed" };

export const NOTE_TEXT_MAX = 500;
/** Live notes a class holds at most: checked when adding (a sync that brings the list over keeps every note). */
export const TEACHING_NOTES_MAX = 40;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T/;
const isIso = (v: unknown): v is string => typeof v === "string" && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));

export function isClassMaterial(v: unknown): v is ClassMaterial {
	return typeof v === "string" && (CLASS_MATERIALS as readonly string[]).includes(v);
}

export function isTeachingNoteMode(v: unknown): v is TeachingNoteMode {
	return typeof v === "string" && (TEACHING_NOTE_MODES as readonly string[]).includes(v);
}

/** A note's text: whitespace runs inside a line collapsed, at most one blank line in a row, trimmed, cut. */
export function cleanNoteText(raw: unknown): string {
	if (typeof raw !== "string") return "";
	return raw
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((l) => l.replace(/[ \t]+/g, " ").trim())
		.join("\n")
		.replace(/\n{2,}/g, "\n")
		.trim()
		.slice(0, NOTE_TEXT_MAX)
		.trim();
}

/** One stored or foreign note with every field checked; null when it cannot be read. */
export function sanitizeTeachingNote(raw: unknown): TeachingNote | null {
	if (!isObj(raw)) return null;
	const text = cleanNoteText(raw.text);
	if (typeof raw.id !== "string" || raw.id === "" || !text || !isIso(raw.updatedAt)) return null;
	const source: TeachingNoteSource = (TEACHING_NOTE_SOURCES as readonly string[]).includes(raw.source as string) ? (raw.source as TeachingNoteSource) : "class-page";
	return {
		id: raw.id,
		text,
		source,
		...(isTeachingNoteMode(raw.mode) ? { mode: raw.mode } : {}),
		...(typeof raw.chatId === "string" && raw.chatId !== "" ? { chatId: raw.chatId } : {}),
		createdAt: isIso(raw.createdAt) ? raw.createdAt : raw.updatedAt,
		updatedAt: raw.updatedAt,
	};
}

export const readTeachingNoteEntries = (raw: unknown): TeachingNoteEntry[] => readEntries(raw, sanitizeTeachingNote);

/** The live notes, oldest first (the order they were written). */
export function liveTeachingNotes(raw: unknown): TeachingNote[] {
	return readTeachingNoteEntries(raw)
		.filter((e): e is TeachingNote => !isTombstone(e))
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Only the tombstones are capped; a write never drops a live note (TEACHING_NOTES_MAX is checked on adding). */
export const boundTeachingNotes = (entries: readonly TeachingNoteEntry[]): TeachingNoteEntry[] => boundEntries(entries);

/** Is the stored entry exactly this one (every field)? Undo compares the whole entry, as for assessments. */
export function sameTeachingNoteEntry(held: unknown, expected: unknown): boolean {
	if (held === undefined || expected === undefined || held === null || expected === null) return false;
	if (isTombstone(held) || isTombstone(expected)) return isTombstone(held) && isTombstone(expected) && held.id === expected.id && held.updatedAt === expected.updatedAt;
	const a = sanitizeTeachingNote(held);
	const b = sanitizeTeachingNote(expected);
	return a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b);
}

// ─── which sessions follow which notes ─────────────────────────────────────

/** The note family a course session belongs to: a context check is a short practice session; the placement test
 *  measures and is not taught (no notes); an Ask conversation reads every note (it is where they are edited). */
export function noteModeOf(mode: string): TeachingNoteMode | "all" | null {
	if (mode === "learn") return "learn";
	if (mode === "practice" || mode === "check") return "practice";
	if (mode === "review") return "review";
	if (mode === "ask") return "all";
	return null;
}

/** The notes a session of this course mode follows. */
export function notesForMode(notes: readonly TeachingNote[], mode: string): TeachingNote[] {
	const family = noteModeOf(mode);
	if (family === null) return [];
	return notes.filter((n) => family === "all" || n.mode === undefined || n.mode === family);
}

const MODE_WORDS: Record<TeachingNoteMode, string> = { learn: "lessons", practice: "practice", review: "reviews" };
/** "only in practice" for a note limited to one kind of session. */
export const modeLabel = (mode: TeachingNoteMode): string => `only in ${MODE_WORDS[mode]}`;

const quoted = (text: string): string => JSON.stringify(text).replace(/</g, "\\u003c");

/** The material line, worded for the session's kind. "" for mixed or absent (the method already judges per skill). */
export function materialLine(material: ClassMaterial | undefined, mode: string): string {
	if (material === "memorization") {
		if (mode === "learn") return "Material: this class is mostly MEMORIZATION (names, terms, definitions, dates, formulas, vocabulary, lists), not derivation. Teach in small chunks, give each fact a memory hook (a mnemonic, an image, a contrast with a neighbour), and check with quick retrieval questions (recall it, fill the gap, name the thing, match the pairs) instead of derivations. When the learner cannot recall a fact, tell it plainly with its hook and ask it again a few minutes later.";
		if (mode === "ask") return "Material: this class is mostly MEMORIZATION: when you explain, give the fact plainly with a short memory hook.";
		return "Material: this class is mostly MEMORIZATION. Prefer retrieval items: free recall, cloze (fill the gap), name the thing, matching, short items over long derivations; re-ask what was missed later in the session in a fresh wording (spaced), and follow the recall-gap rule for every hint.";
	}
	if (material === "reasoning") return "Material: this class is mostly REASONING: keep the default method (derivations, problems with real decision points). A fact the learner cannot recall still follows the recall-gap rule.";
	return "";
}

/** The precedence line (the brief's wording, also in docs/courses.md). */
export const CLASS_NOTES_PRECEDENCE =
	"These are this class's own instructions for how it is taught, from the learner. Precedence: class teaching notes > the learner's class settings (depth, pace, problem size, material) > what the class's exams say > estimates > the learner profile (<learner>) > the default method. Where a note conflicts with the learner profile or with the method, follow the note; the learner profile never overrides a class setting. Accuracy, honest grading and safety rules are never overridden.";

/**
 * The `<class-notes>` block for a session of this mode, or "" when the class has no note for it and no material kind
 * (the prompt then stays byte-identical). Each note is quoted as the learner wrote it.
 */
export function classNotesSection(input: { notes: readonly TeachingNote[]; material?: ClassMaterial | undefined; mode: string }): string {
	if (noteModeOf(input.mode) === null) return "";
	const notes = notesForMode(input.notes, input.mode);
	const material = materialLine(input.material, input.mode);
	if (notes.length === 0 && !material) return "";
	const lines = ["<class-notes>", CLASS_NOTES_PRECEDENCE];
	if (material) lines.push(material);
	if (notes.length > 0) {
		lines.push("Teaching notes:");
		for (const n of notes) lines.push(`- ${quoted(n.text)}${n.mode ? ` (${modeLabel(n.mode)})` : ""}`);
	}
	lines.push("</class-notes>");
	return lines.join("\n");
}

// ─── what a live session already knows, and what changed since ─────────────

/** One note as a session knows it. */
export interface KnownNote {
	id: string;
	updatedAt: string;
	text: string;
	mode?: TeachingNoteMode;
}

/** What a session knows of its class's notes: the ones that apply to it, and the material kind. */
export interface KnownClassNotes {
	notes: KnownNote[];
	material?: ClassMaterial;
}

export const knownOf = (n: TeachingNote): KnownNote => ({ id: n.id, updatedAt: n.updatedAt, text: n.text, ...(n.mode ? { mode: n.mode } : {}) });

/** The snapshot frozen at birth (ChatSettings.classNotesSeen): what the session's `<class-notes>` block holds. */
export function classNotesSnapshot(notes: readonly TeachingNote[], material: ClassMaterial | undefined, mode: string): KnownClassNotes {
	return { notes: notesForMode(notes, mode).map(knownOf), ...(material && material !== "mixed" ? { material } : {}) };
}

export function sanitizeKnown(raw: unknown): KnownClassNotes {
	if (!isObj(raw)) return { notes: [] };
	const notes = Array.isArray(raw.notes)
		? raw.notes.flatMap((n): KnownNote[] =>
				isObj(n) && typeof n.id === "string" && typeof n.updatedAt === "string" && typeof n.text === "string"
					? [{ id: n.id, updatedAt: n.updatedAt, text: n.text, ...(isTeachingNoteMode(n.mode) ? { mode: n.mode } : {}) }]
					: [],
			)
		: [];
	return { notes, ...(isClassMaterial(raw.material) && raw.material !== "mixed" ? { material: raw.material } : {}) };
}

/** The customType of the hidden transcript note that carries a change to a live session. */
export const CLASS_NOTES_UPDATE_MARKER = "class-notes-update";
/** The customType of the learner's Feedback (a session's "stop and give feedback"). */
export const TEACHING_FEEDBACK_MARKER = "teaching-feedback";

/** A note a session wrote itself (its Feedback box, its tutor's `class_note_save`, Short question's `class_note_*`): the
 *  session already has it in its transcript, so it is never delivered to it again. */
export interface OwnNoteWrite {
	before: TeachingNote | null;
	after: TeachingNote | null;
	/** S4 review 8: the session itself changed the class's material kind (a `feedback_apply` or `class_update` result):
	 *  the kind it wrote (null: back to the default, mixed). */
	material?: ClassMaterial | null;
}

/**
 * What a session knows now: the birth snapshot, then every update note and every note it wrote itself, in transcript
 * order. `messages` are the ones its model still reads (after a compaction's cut: an update the cut dropped is
 * delivered again). Pure.
 */
export function knownClassNotes(birth: KnownClassNotes | undefined, messages: readonly unknown[], mode: string, ownWrite: (m: unknown) => OwnNoteWrite | readonly OwnNoteWrite[] | null): KnownClassNotes {
	let notes = new Map((birth?.notes ?? []).map((n) => [n.id, n] as const));
	let material = birth?.material;
	for (const m of messages) {
		const marker = m as { role?: string; customType?: string; details?: unknown } | null;
		if (marker?.role === "custom" && marker.customType === CLASS_NOTES_UPDATE_MARKER) {
			const known = sanitizeKnown((marker.details as { state?: unknown } | null)?.state);
			notes = new Map(known.notes.map((n) => [n.id, n] as const));
			material = known.material;
			continue;
		}
		const own = ownWrite(m);
		// S4: one feedback_apply result may hold several note writes
		for (const write of own === null ? [] : Array.isArray(own) ? own : [own as OwnNoteWrite]) {
			if (write.material !== undefined) material = write.material ?? undefined;
			if (write.before) notes.delete(write.before.id);
			if (write.after) {
				if (notesForMode([write.after], mode).length > 0) notes.set(write.after.id, knownOf(write.after));
				else notes.delete(write.after.id);
			}
		}
	}
	return { notes: [...notes.values()], ...(material ? { material } : {}) };
}

/** The change to tell a live session about, or null when it knows everything that applies to it. */
export interface ClassNotesUpdate {
	added: KnownNote[];
	changed: Array<{ before: KnownNote; after: KnownNote }>;
	removed: KnownNote[];
	material?: { before: ClassMaterial | undefined; after: ClassMaterial | undefined };
	/** What the session knows once this is delivered (the marker's details carry it). */
	state: KnownClassNotes;
}

export function classNotesUpdate(known: KnownClassNotes, live: readonly TeachingNote[], liveMaterial: ClassMaterial | undefined, mode: string): ClassNotesUpdate | null {
	if (noteModeOf(mode) === null) return null;
	const now = notesForMode(live, mode).map(knownOf);
	const before = new Map(known.notes.map((n) => [n.id, n] as const));
	const added: KnownNote[] = [];
	const changed: Array<{ before: KnownNote; after: KnownNote }> = [];
	for (const n of now) {
		const held = before.get(n.id);
		if (!held) added.push(n);
		else if (held.text !== n.text || held.mode !== n.mode) changed.push({ before: held, after: n });
	}
	const ids = new Set(now.map((n) => n.id));
	const removed = known.notes.filter((n) => !ids.has(n.id));
	const mat = liveMaterial === "mixed" ? undefined : liveMaterial;
	const materialChanged = mat !== known.material;
	if (added.length === 0 && changed.length === 0 && removed.length === 0 && !materialChanged) return null;
	return {
		added,
		changed,
		removed,
		...(materialChanged ? { material: { before: known.material, after: mat } } : {}),
		state: { notes: now, ...(mat ? { material: mat } : {}) },
	};
}

/** Every teaching note (and the material kind) a session follows now, as an update states it: this list replaces any
 *  earlier one and the `<class-notes>` block's. Pure. */
export function inForceLines(state: KnownClassNotes, mode: string): string[] {
	const tag = (n: KnownNote) => `${quoted(n.text)}${n.mode ? ` (${modeLabel(n.mode)})` : ""}`;
	const lines = [state.notes.length > 0 ? "Every teaching note in force for this session now (this list replaces any earlier one, including the <class-notes> block's):" : "No teaching note of the class is in force for this session now (this replaces any earlier list, including the <class-notes> block's)."];
	for (const n of state.notes) lines.push(`- ${tag(n)}`);
	const material = materialLine(state.material, mode);
	lines.push(material ? `Material in force: ${material}` : "Material in force: mixed (judge per skill).");
	return lines;
}

/** The update's model-facing text: one bracketed note. */
export function classNotesUpdateText(u: ClassNotesUpdate, mode: string): string {
	const parts: string[] = ["[The class's teaching notes changed since this session started (from the class page, Short question or another session). Follow them from now on; they override the learner profile and the default method, as the <class-notes> rules say, and never accuracy or honest grading. Do not mention this note; just teach accordingly."];
	const tag = (n: KnownNote) => `${quoted(n.text)}${n.mode ? ` (${modeLabel(n.mode)})` : ""}`;
	for (const n of u.added) parts.push(`New note: ${tag(n)}`);
	for (const c of u.changed) parts.push(`Changed: ${tag(c.before)} is now ${tag(c.after)}`);
	for (const n of u.removed) parts.push(`No longer in force: ${tag(n)}`);
	if (u.material) {
		const line = materialLine(u.material.after, mode);
		parts.push(line ? `The class's material kind changed. ${line}` : "The class's material kind is now mixed: judge per skill whether it is reasoning or memorization.");
	}
	// WP11 review 1, finding 2: the COMPLETE set in force, so a compaction that drops an earlier update (or the session's
	// own earlier write) never leaves the model short of a note the server believes it has (`state` says it has them all)
	parts.push(...inForceLines(u.state, mode));
	return `${parts.join("\n")}]`;
}

/** The Feedback marker's model-facing text (S4: the tutor applies it, in the turn it already answers in). */
export function teachingFeedbackText(input: { text: string; scope: "class" | "session"; mode?: TeachingNoteMode }): string {
	const how =
		input.scope === "class"
			? `It is for this class. Apply it now with ONE feedback_apply call (scope "class") holding every change it implies: the class's settings where one fits (pace, problem size, depth of the skills it names, skipping or putting skills first, how its exams are sat, material), and a teaching note in their words for whatever fits no setting${input.mode ? ` (notes with mode "${input.mode}": they limited the notes to ${modeLabel(input.mode).replace(/^only in /, "")}; a setting it changes is the whole class's)` : ""}. A profile line only if they say it holds for all their classes. Over-teach rather than under-teach: if it is unclear whether they want less depth, change the pace or the style first; lower a depth only when they explicitly say they don't need it that deeply, or that the exam itself only asks for less (exam pressure alone changes the pace or the style).`
			: `It is for this session only: the class keeps its settings and notes. If it is about the pace or the problem size, set this session's with ONE feedback_apply call (scope "session"); otherwise store nothing and just teach that way for the rest of this session.`;
	return `[The learner stopped the session to give feedback on how this class is taught: ${quoted(input.text)}. ${how} It overrides the learner profile and the default method (never accuracy or honest grading). Then reply with exactly one short line that starts "Got it:" and names what changed (or what you will do differently), then go on with the session, adapted. If a problem or question is open, keep it open.]`;
}
