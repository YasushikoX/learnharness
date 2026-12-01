import type { CourseRecord } from "../core/contracts.ts";
import { courseAssessments } from "../core/assessments.ts";
import { liveTeachingNotes, noteModeOf } from "../core/class-notes.ts";
import type { Depth } from "../core/depth.ts";
import type { ConditionsEdit } from "../core/depth-edit.ts";
import { changeTargetKeys, changeWords, planFeedback, profileWithLine, resolveAssessmentRef, resolveNoteRef, resolveSkillRefs, SESSION_SETTING_FIELDS, type FeedbackChange, type FeedbackScope, type SessionSettingField } from "../core/feedback-changes.ts";
import type { SkillFocusState } from "../core/skill-focus.ts";
import { mergeSkillLines } from "../core/skills.ts";
import type { TeachingNoteMode } from "../core/class-notes.ts";
import type { ClassChange, FeedbackOutcome, FeedbackPort } from "../agent/tools/class-facts.ts";
import { addTeachingNote, removeTeachingNote, setSkillFocus, updateTeachingNote } from "./class-notes.ts";
import { setConditions, setSkillDepths } from "./class-depth.ts";
import { learnerNoteOf, sessionDefaultOf, sessionSettingOf, settingOf, writeLearnerNote, writeSessionSetting, writeSetting, type SessionStampField } from "./feedback-writes.ts";
import { stores } from "./stores.ts";

/**
 * Feedback changes anything (class redesign phase 1, S4, 2026-11-30; core/feedback-changes.ts has the vocabulary). The
 * port `feedback_apply` writes through, for a class session (learn, practice, review, check) and for Short question. One
 * call is checked whole before anything is written (every skill, assessment and note it names must exist), then written
 * change by change through the writers the class page and Short question already use; a write that fails midway takes
 * back what this call wrote, so a feedback lands whole or not at all. Each change is a card row with Undo.
 */

type Out = { ok: true; value: FeedbackOutcome } | { ok: false; error: string; partial?: true };

/** One planned change, resolved against the class (ids found), ready to write. */
type Op =
	| { op: "note-add"; text: string; mode?: TeachingNoteMode }
	| { op: "note-edit"; id: string; text?: string; mode?: TeachingNoteMode | null }
	| { op: "note-remove"; id: string }
	| { op: "setting"; field: "pace" | "difficulty" | "material" | "language"; value: string | null; alsoSession: boolean }
	| { op: "session-setting"; field: SessionSettingField; value: string | null }
	| { op: "focus"; ids: string[]; state: SkillFocusState | null }
	| { op: "depth"; ids: string[]; depth: Depth | null; assessmentId?: string; reason?: string }
	| { op: "conditions"; assessmentId?: string; edit: ConditionsEdit | null }
	| { op: "profile"; line: string; next: string }
	/** S4 review 9: nothing to write (what it names is already so) */
	| { op: "already"; words: string };

function skillsOf(course: CourseRecord): Array<{ id: string; name: string }> {
	const all = new Map(mergeSkillLines(stores.skillStore.readSkillLines()).map((s) => [s.id, s]));
	return course.skills.flatMap((id) => (all.has(id) ? [{ id, name: all.get(id)!.name }] : []));
}

/** Resolve one change against the class, or say what is wrong (so the agent can correct the call). */
function resolve(c: FeedbackChange, target: "class" | "session" | "global", course: CourseRecord, inSession: boolean): { ok: true; op: Op } | { ok: false; error: string } {
	const skills = () => skillsOf(course);
	const skillIds = (refs: string[]): { ok: true; ids: string[] } | { ok: false; error: string } => {
		const all = skills();
		if (all.length === 0) return { ok: false, error: "the class has no skill map yet, so no skill can be named" };
		const { ids, unknown } = resolveSkillRefs(refs, all);
		return unknown.length > 0 ? { ok: false, error: `no skill of this class is called ${unknown.map((u) => JSON.stringify(u)).join(", ")}; its skills (id :: name): ${all.map((s) => `${s.id} :: ${s.name}`).join("; ")}` } : { ok: true, ids };
	};
	const assessmentId = (ref: string | undefined): { ok: true; id?: string } | { ok: false; error: string } => {
		if (!ref) return { ok: true };
		const list = courseAssessments(course);
		const id = resolveAssessmentRef(ref, list);
		return id ? { ok: true, id } : { ok: false, error: `no single assessment matches ${JSON.stringify(ref)}; the class's assessments (id · title): ${list.map((a) => `${a.id} · ${a.title}`).join("; ") || "none"}` };
	};
	const noteId = (ref: string): { ok: true; id: string } | { ok: false; error: string } => {
		const notes = liveTeachingNotes(course.teachingNotes);
		const id = resolveNoteRef(ref, notes);
		return id ? { ok: true, id } : { ok: false, error: `no single teaching note matches ${JSON.stringify(ref)}; the notes: ${notes.map((n) => JSON.stringify(n.text)).join("; ") || "none"}` };
	};
	switch (c.kind) {
		case "note":
			return { ok: true, op: { op: "note-add", text: c.text, ...(c.mode ? { mode: c.mode } : {}) } };
		case "note_edit": {
			const n = noteId(c.note);
			return n.ok ? { ok: true, op: { op: "note-edit", id: n.id, ...(c.text !== undefined ? { text: c.text } : {}), ...(c.mode !== undefined ? { mode: c.mode } : {}) } } : n;
		}
		case "note_remove": {
			const n = noteId(c.note);
			return n.ok ? { ok: true, op: { op: "note-remove", id: n.id } } : n;
		}
		case "setting": {
			// S4 review 6: the session the learner said it in follows a new class pace / problem size / language at once (its
			// own stamp is read every turn), a reset to the default included
			const sessionField = (SESSION_SETTING_FIELDS as readonly string[]).includes(c.field) || c.field === "language";
			if (target === "session") return { ok: true, op: { op: "session-setting", field: c.field as SessionSettingField, value: c.value } };
			return { ok: true, op: { op: "setting", field: c.field, value: c.value, alsoSession: inSession && sessionField } };
		}
		case "focus": {
			const s = skillIds(c.skills);
			return s.ok ? { ok: true, op: { op: "focus", ids: s.ids, state: c.state === "normal" ? null : c.state } } : s;
		}
		case "depth": {
			const s = skillIds(c.skills);
			if (!s.ok) return s;
			const a = assessmentId(c.assessment);
			if (!a.ok) return a;
			return { ok: true, op: { op: "depth", ids: s.ids, depth: c.depth, ...(a.id ? { assessmentId: a.id } : {}), ...(c.reason ? { reason: c.reason } : {}) } };
		}
		case "conditions": {
			const a = assessmentId(c.assessment);
			if (!a.ok) return a;
			return { ok: true, op: { op: "conditions", ...(a.id ? { assessmentId: a.id } : {}), edit: c.edit } };
		}
		case "profile": {
			const next = profileWithLine(learnerNoteOf() ?? undefined, c.text);
			// S4 review 9: a line the profile already has is no change (no card, no Undo)
			if (next !== null && next === (learnerNoteOf() ?? "")) return { ok: true, op: { op: "already", words: `the profile line ${JSON.stringify(c.text)} (already in their profile)` } };
			return next === null ? { ok: false, error: "the learner's general profile note is full: save it as a class teaching note instead, or ask them to shorten their note in Settings → Learner" } : { ok: true, op: { op: "profile", line: c.text, next } };
		}
	}
}

/** Write one resolved change; the change its card shows. */
function write(op: Op, ctx: { courseId: string; chatId: string; inSession: boolean }): { ok: true; change: ClassChange } | { ok: true; change: null; already: string } | { ok: false; error: string; stuck?: string } {
	const { courseId, chatId } = ctx;
	const names = (course: CourseRecord) => Object.fromEntries(skillsOf(course).map((s) => [s.id, s.name]));
	switch (op.op) {
		case "note-add": {
			const out = addTeachingNote(courseId, { text: op.text, source: ctx.inSession ? "session" : "short-question", ...(op.mode ? { mode: op.mode } : {}), chatId });
			return out.ok ? { ok: true, change: out.value } : out;
		}
		case "note-edit": {
			const out = updateTeachingNote(courseId, op.id, { ...(op.text !== undefined ? { text: op.text } : {}), ...(op.mode !== undefined ? { mode: op.mode } : {}) });
			return out.ok ? { ok: true, change: out.value } : out;
		}
		case "note-remove": {
			const out = removeTeachingNote(courseId, op.id);
			return out.ok ? { ok: true, change: out.value } : out;
		}
		case "setting": {
			const course = stores.courseStore.getCourse(courseId);
			if (!course) return { ok: false, error: "the class was deleted" };
			const before = settingOf(course, op.field);
			const sessionField = op.field as SessionStampField;
			// the running session's value after the change: the class's new value, or (a reset) what a new session of the
			// class is stamped with (S4 review 6: efficient pace, the class's problem size, never "thorough" by absence)
			const sessionValue = (c: CourseRecord) => settingOf(c, op.field) ?? sessionDefaultOf(c, sessionField);
			if (before === op.value) {
				// S4 review 9: the class already holds it: no class change; the session follows it if it differs
				if (!op.alsoSession) return { ok: true, change: null, already: `${op.field} ${op.value ?? "default"} (the class already has it)` };
				const want = sessionValue(course);
				if (sessionSettingOf(chatId, sessionField) === want) return { ok: true, change: null, already: `${op.field} ${op.value ?? "default"} (already so)` };
				const s = writeSessionSetting(chatId, sessionField, want);
				if (!s.ok) return s;
				return { ok: true, change: { kind: "session-setting", courseId, chatId, field: sessionField, ...s.value, followsClass: true } };
			}
			const out = writeSetting(courseId, op.field, op.value);
			if (!out.ok) return out;
			const after = settingOf(out.value, op.field);
			if (!op.alsoSession) return { ok: true, change: { kind: "setting", courseId, field: op.field, before, after } };
			const want = sessionValue(out.value);
			if (sessionSettingOf(chatId, sessionField) === want) return { ok: true, change: { kind: "setting", courseId, field: op.field, before, after } };
			const session = writeSessionSetting(chatId, sessionField, want);
			if (!session.ok) {
				// the class write is taken back; if that fails too, the caller reports it as still changed (final re-check 2)
				let problem: string | null = null;
				try {
					const back = writeSetting(courseId, op.field, before, true);
					if (!back.ok) problem = back.error;
				} catch (err) {
					problem = err instanceof Error ? err.message : String(err);
				}
				return problem ? { ok: false, error: session.error, stuck: `setting ${op.field} (${problem})` } : session;
			}
			return { ok: true, change: { kind: "setting", courseId, field: op.field, before, after, session: { chatId, ...session.value } } };
		}
		case "session-setting": {
			// S4 review 6: "back to the default" for this session is the class's own (what a new session gets), never absence
			const course = stores.courseStore.getCourse(courseId);
			if (!course) return { ok: false, error: "the class was deleted" };
			const value = op.value ?? sessionDefaultOf(course, op.field);
			if (sessionSettingOf(chatId, op.field) === value) return { ok: true, change: null, already: `this session's ${op.field} ${value ?? "default"} (already so)` };
			const out = writeSessionSetting(chatId, op.field, value);
			return out.ok ? { ok: true, change: { kind: "session-setting", courseId, chatId, field: op.field, ...out.value } } : out;
		}
		case "focus": {
			const edits = Object.fromEntries(op.ids.map((id) => [id, op.state]));
			const out = setSkillFocus(courseId, edits);
			return out.ok ? { ok: true, change: { kind: "focus", courseId, before: out.value.before, after: out.value.after, names: names(out.value.course) } } : out;
		}
		case "depth": {
			const edits = Object.fromEntries(op.ids.map((id) => [id, op.depth]));
			// the shared depth writer says what this lowered below the exams (S4 review 3: every path sees it)
			const out = setSkillDepths(courseId, edits, { ...(op.assessmentId ? { assessmentId: op.assessmentId } : {}), ...(op.reason ? { reason: op.reason } : {}) });
			if (!out.ok) return out;
			const { change, course, assessmentTitle } = out.value;
			return { ok: true, change: { kind: "depth", courseId, ...change, ...(assessmentTitle ? { assessmentTitle } : {}), names: names(course) } };
		}
		case "conditions": {
			const out = setConditions(courseId, op.assessmentId, op.edit, { source: "chat", ...(op.edit?.reason ? { reason: op.edit.reason } : {}) });
			if (!out.ok) return out;
			const { change, assessmentTitle } = out.value;
			return { ok: true, change: { kind: "conditions", courseId, ...change, ...(assessmentTitle ? { assessmentTitle } : {}) } };
		}
		case "profile": {
			const out = writeLearnerNote(op.next);
			return out.ok ? { ok: true, change: { kind: "profile", courseId, line: op.line, ...out.value } } : out;
		}
		case "already":
			return { ok: true, change: null, already: op.words };
	}
}

/**
 * The feedback port of one class chat: a class session (not the placement test: it measures and is not taught) or a
 * Short question conversation. Null otherwise. `revert` takes one written change back (server/class-changes.ts, the
 * Undo path; null when done, else why not), injected so a feedback that fails midway is taken back whole — and a step
 * that cannot be taken back is reported, never hidden behind "nothing was changed" (S4 review 4).
 */
export function feedbackPortFor(chatId: string, revert: (change: ClassChange) => string | null): FeedbackPort | null {
	const link = stores.chatStore.getChat(chatId)?.course;
	if (!link || noteModeOf(link.mode) === null) return null;
	const courseId = link.courseId;
	const inSession = link.mode !== "ask";
	return {
		inSession,
		apply: ({ scope, changes }: { scope: FeedbackScope; changes: unknown[] }): Out => {
			const course = stores.courseStore.getCourse(courseId);
			if (!course) return { ok: false, error: "the class was deleted" };
			const planned = planFeedback(changes, scope, inSession);
			if (!planned.ok) return planned;
			const ops: Op[] = [];
			const notStored: string[] = [];
			for (const [i, { change, target }] of planned.plan.entries()) {
				if (target === "not-stored") {
					notStored.push(changeWords(change));
					continue;
				}
				const r = resolve(change, target, course, inSession);
				if (!r.ok) return { ok: false, error: `change ${i + 1} (${change.kind}): ${r.error}` };
				ops.push(r.op);
			}
			// S4 review 2: two changes may not edit the same thing once names, titles and quoted notes are read as ids
			const seen = new Set<string>();
			for (const op of ops) {
				for (const k of changeTargetKeys(op)) {
					if (seen.has(k)) return { ok: false, error: `two changes edit the same thing (${k.replace(/:+/g, " ").trim()}): merge them into one` };
					seen.add(k);
				}
			}
			const written: ClassChange[] = [];
			const alreadySet: string[] = [];
			for (const op of ops) {
				const out = write(op, { courseId, chatId, inSession });
				if (!out.ok) {
					const stuck: string[] = "stuck" in out && out.stuck ? [out.stuck] : [];
					for (const c of [...written].reverse()) {
						let problem: string | null;
						try {
							problem = revert(c);
						} catch (err) {
							problem = err instanceof Error ? err.message : String(err);
						}
						if (problem) {
							console.error(`[chat ${chatId}] feedback change not taken back:`, problem);
							stuck.push(`${c.kind}${"field" in c ? ` ${c.field}` : ""} (${problem})`);
						}
					}
					if (stuck.length > 0) return { ok: false, partial: true, error: `${out.error}; the changes before it were taken back except ${stuck.join("; ")}: those are still changed (the class page shows them)` };
					return { ok: false, error: `${out.error}; nothing was changed` };
				}
				if (out.change) written.push(out.change);
				else alreadySet.push(out.already);
			}
			return { ok: true, value: { changes: written, notStored, ...(alreadySet.length > 0 ? { alreadySet } : {}) } };
		},
	};
}
