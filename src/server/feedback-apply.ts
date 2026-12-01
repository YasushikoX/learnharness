import type { CourseRecord } from "../core/contracts.ts";
import { courseAssessments } from "../core/assessments.ts";
import { liveTeachingNotes, noteModeOf } from "../core/class-notes.ts";
import type { Depth } from "../core/depth.ts";
import type { ConditionsEdit } from "../core/depth-edit.ts";
import { changeWords, loweredBelowExams, planFeedback, profileWithLine, resolveAssessmentRef, resolveNoteRef, resolveSkillRefs, SESSION_SETTING_FIELDS, type FeedbackChange, type FeedbackScope, type SessionSettingField } from "../core/feedback-changes.ts";
import type { SkillFocusState } from "../core/skill-focus.ts";
import { mergeSkillLines } from "../core/skills.ts";
import type { TeachingNoteMode } from "../core/class-notes.ts";
import type { ClassChange, FeedbackOutcome, FeedbackPort } from "../agent/tools/class-facts.ts";
import { addTeachingNote, removeTeachingNote, setSkillFocus, updateTeachingNote } from "./class-notes.ts";
import { setConditions, setSkillDepths } from "./class-depth.ts";
import { learnerNoteOf, settingOf, writeLearnerNote, writeSessionSetting, writeSetting } from "./feedback-writes.ts";
import { stores } from "./stores.ts";

/**
 * Feedback changes anything (class redesign phase 1, S4, 2026-11-30; core/feedback-changes.ts has the vocabulary). The
 * port `feedback_apply` writes through, for a class session (learn, practice, review, check) and for Short question. One
 * call is checked whole before anything is written (every skill, assessment and note it names must exist), then written
 * change by change through the writers the class page and Short question already use; a write that fails midway takes
 * back what this call wrote, so a feedback lands whole or not at all. Each change is a card row with Undo.
 */

type Out = { ok: true; value: FeedbackOutcome } | { ok: false; error: string };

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
	| { op: "profile"; line: string; next: string };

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
			const sessionField = (SESSION_SETTING_FIELDS as readonly string[]).includes(c.field);
			if (target === "session") return { ok: true, op: { op: "session-setting", field: c.field as SessionSettingField, value: c.value } };
			// the session the learner said it in follows a new class pace / problem size at once (its own stamp is read every turn)
			return { ok: true, op: { op: "setting", field: c.field, value: c.value, alsoSession: inSession && sessionField && c.value !== null } };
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
			return next === null ? { ok: false, error: "the learner's general profile note is full: save it as a class teaching note instead, or ask them to shorten their note in Settings → Learner" } : { ok: true, op: { op: "profile", line: c.text, next } };
		}
	}
}

/** Write one resolved change; the change its card shows. */
function write(op: Op, ctx: { courseId: string; chatId: string; inSession: boolean }): { ok: true; change: ClassChange } | { ok: false; error: string } {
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
			const out = writeSetting(courseId, op.field, op.value);
			if (!out.ok) return out;
			const after = settingOf(out.value, op.field);
			if (!op.alsoSession) return { ok: true, change: { kind: "setting", courseId, field: op.field, before, after } };
			const session = writeSessionSetting(chatId, op.field as SessionSettingField, after);
			if (!session.ok) {
				writeSetting(courseId, op.field, before, true);
				return session;
			}
			return { ok: true, change: { kind: "setting", courseId, field: op.field, before, after, session: { chatId, ...session.value } } };
		}
		case "session-setting": {
			const out = writeSessionSetting(chatId, op.field, op.value);
			return out.ok ? { ok: true, change: { kind: "session-setting", courseId, chatId, field: op.field, ...out.value } } : out;
		}
		case "focus": {
			const edits = Object.fromEntries(op.ids.map((id) => [id, op.state]));
			const out = setSkillFocus(courseId, edits);
			return out.ok ? { ok: true, change: { kind: "focus", courseId, before: out.value.before, after: out.value.after, names: names(out.value.course) } } : out;
		}
		case "depth": {
			const edits = Object.fromEntries(op.ids.map((id) => [id, op.depth]));
			const out = setSkillDepths(courseId, edits, { ...(op.assessmentId ? { assessmentId: op.assessmentId } : {}), ...(op.reason ? { reason: op.reason } : {}) });
			if (!out.ok) return out;
			const { change, course, assessmentTitle } = out.value;
			const lowered = loweredBelowExams(change.before, op.depth);
			return { ok: true, change: { kind: "depth", courseId, ...change, ...(assessmentTitle ? { assessmentTitle } : {}), names: names(course), ...(lowered.length > 0 ? { lowered } : {}) } };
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
	}
}

/**
 * The feedback port of one class chat: a class session (not the placement test: it measures and is not taught) or a
 * Short question conversation. Null otherwise. `revert` takes one written change back (server/class-changes.ts, the
 * Undo path), injected so a feedback that fails midway is taken back whole.
 */
export function feedbackPortFor(chatId: string, revert: (change: ClassChange) => void): FeedbackPort | null {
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
			const written: ClassChange[] = [];
			for (const op of ops) {
				const out = write(op, { courseId, chatId, inSession });
				if (!out.ok) {
					for (const c of [...written].reverse()) {
						try {
							revert(c);
						} catch (err) {
							console.error(`[chat ${chatId}] feedback change not taken back:`, err);
						}
					}
					return { ok: false, error: `${out.error}; nothing was changed` };
				}
				written.push(out.change);
			}
			return { ok: true, value: { changes: written, notStored } };
		},
	};
}
