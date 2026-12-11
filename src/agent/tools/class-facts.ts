/**
 * The Short question agent's class tools (WP8, 2026-11-25; WP9 the same day; docs/courses.md "Quizzes, exams and what
 * you say you know" and "Lectures and where you stand"). The learner states a fact about the class ("quiz 3 is next
 * Friday, chapters 4 and 5", "we covered chapter 6 today", "the chain rule won't be on the exam") or about themselves
 * ("I don't get the chain rule"), and the agent writes it straight away; each write returns a `change` the transcript
 * shows as a card with Undo (components/class-change-card.tsx). These are the ONLY Ask tools that change anything, and a
 * self-report is the only way an Ask conversation reaches understanding (core/mastery.ts applySelfReports): never graded
 * evidence.
 *
 *   assessments_list              the class's assessments (ids, dates, topics, skills), its skills with ids, and today
 *   assessment_save               add one, or change one by id (or the one matching kind and title); `allSkills` for a
 *                                 cumulative one
 *   assessment_remove             delete one by id
 *   assessments_find_in_syllabus  start the syllabus pass; its proposal waits for approval on the class page
 *   record_self_report            "I know / I'm not sure about / I don't get" these skills
 *   WP9:
 *   lectures_list                 the lecture timeline (ids, numbers, dates, topics, skills, files) and where the class is
 *   lecture_save                  add a lecture, or change one by id or by number (a moved date, its topics, its skills)
 *   lecture_remove                delete one by id
 *   class_position_set            how far the class has got ("we're on lecture 9", "we covered chapter 6"), or back to
 *                                 the lecture dates
 *   skill_weights_set             how much the exams use each skill, 0-3 (set by the learner)
 *   class_update                  one class setting: title, language, pace or folder
 *   class_overview                READ-ONLY: where the learner stands (the class page's card) and each upcoming
 *                                 assessment's readiness ("am I ready for Friday?"); no write, no job (review 1, f. 5)
 *   Class redesign phase 1 (S5, 2026-11-30):
 *   skill_depth_set               how deep the class (or one assessment) needs some skills: recognize, recall, apply or
 *                                 derive; "default" takes the learner's entry off
 *   assessment_conditions_set     how an assessment (or, with no id, every one) is sat: aids, given formulas, minutes, show
 *                                 work, the format mix
 *   WP9 review 1, finding 13:
 *   self_report_retract           take back what the learner said about some skills ("actually I do get X now"),
 *                                 whichever chat said it
 *   lecture_note_update           rename or redate one of the learner's handwritten lecture notes (the page's Edit)
 *
 * Grouping: the four class settings are one tool with a typed `field` (they are one-value edits with the same shape);
 * lectures and the position keep their own tools, as assessments do, because their inputs differ. What Short question
 * may NOT do has no tool at all: deleting the class or its files, approving or re-drafting the skill map, and anything
 * in Settings outside the class (the prompt says where on the page those are).
 *
 * The writes go through a port (server/class-changes.ts classFactsPort) so the agent layer never touches a store. Dates
 * the learner says are resolved here, against today in the learner's time zone (core/assessments.ts readLearnerDate).
 * Ambiguity is refused with a message telling the agent to ask: two items match, no date for a new assessment, a date
 * that cannot be read, words that admit two dates ("next Friday" on a Wednesday: "Friday 27 Nov or Friday 4 Dec?").
 */

import { Type, type Static } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	ASSESSMENT_KINDS,
	dateWithWeekday,
	readLearnerDate,
	sameTitle,
	SELF_REPORT_STANCES,
	todayLine,
	type Assessment,
	type SelfReport,
} from "../../core/assessments.ts";
import type { Tombstone } from "../../core/assessments.ts";
import type { CourseDraft } from "../../core/contracts/course.ts";
import type { AssessmentReadiness, ClassPosition, ClearedPosition, Lecture, LectureView, StandingView } from "../../core/lectures.ts";
import { WEIGHT_TIER_LABELS, type LectureProgress, type LecturesProgressView, type StudyFocusView, type TopicProgress, type TopicStatus } from "../../core/lecture-progress.ts";
import { CLASS_MATERIALS, MATERIAL_LABELS, modeLabel, NOTE_TEXT_MAX, TEACHING_NOTE_MODES, type TeachingNote, type TeachingNoteChange, type TeachingNoteMode } from "../../core/class-notes.ts";
import { DIFFICULTIES } from "../../core/difficulty.ts";
import type { SkillFocusState } from "../../core/skill-focus.ts";
import { daysUntil } from "../../core/exam-plan.ts";
import { DEPTHS, DEPTH_LABELS, type Depth, type ExamConditions, type SkillDepth } from "../../core/depth.ts";
import { conditionsSummary, hasConditionsEdit, parseConditionsEdit, type ConditionsEdit } from "../../core/depth-edit.ts";
import { MINUTES_MAX } from "../../core/depth-data.ts";
import { FEEDBACK_APPLY_TOOL, FEEDBACK_CHANGE_KINDS, FEEDBACK_CHANGES_MAX, FEEDBACK_SETTING_FIELDS, type FeedbackScope, type SessionSettingField } from "../../core/feedback-changes.ts";
import { PACES } from "../../core/pace.ts";

/** "Friday 27 Nov" for the question the agent asks. */
function spokenDate(date: string): string {
	const [y, m, d] = date.split("-").map(Number) as [number, number, number];
	const t = new Date(Date.UTC(y, m - 1, d));
	return `${t.toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" })} ${d} ${t.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" })}`;
}

export const ASSESSMENTS_LIST_TOOL = "assessments_list";
export const ASSESSMENT_SAVE_TOOL = "assessment_save";
export const ASSESSMENT_REMOVE_TOOL = "assessment_remove";
export const ASSESSMENTS_FIND_TOOL = "assessments_find_in_syllabus";
export const SELF_REPORT_TOOL = "record_self_report";
export const LECTURES_LIST_TOOL = "lectures_list";
export const LECTURE_SAVE_TOOL = "lecture_save";
export const LECTURE_REMOVE_TOOL = "lecture_remove";
export const CLASS_POSITION_TOOL = "class_position_set";
export const SKILL_WEIGHTS_TOOL = "skill_weights_set";
export const CLASS_UPDATE_TOOL = "class_update";
export const CLASS_OVERVIEW_TOOL = "class_overview";
export const SELF_REPORT_RETRACT_TOOL = "self_report_retract";
export const LECTURE_NOTE_UPDATE_TOOL = "lecture_note_update";
// WP11: how the class is taught and what is taught
export const CLASS_NOTES_LIST_TOOL = "class_notes_list";
export const CLASS_NOTE_SAVE_TOOL = "class_note_save";
export const CLASS_NOTE_REMOVE_TOOL = "class_note_remove";
export const SKILL_FOCUS_TOOL = "skill_focus_set";
export const SKILL_MAP_REDRAFT_TOOL = "skill_map_redraft";
// Class redesign phase 1 (S5): how deep a skill is needed, and how an assessment is sat
export const SKILL_DEPTH_TOOL = "skill_depth_set";
export const ASSESSMENT_CONDITIONS_TOOL = "assessment_conditions_set";

/** The tools whose result carries a change card (and an Undo). */
export const CLASS_CHANGE_TOOLS: readonly string[] = [ASSESSMENT_SAVE_TOOL, ASSESSMENT_REMOVE_TOOL, SELF_REPORT_TOOL, LECTURE_SAVE_TOOL, LECTURE_REMOVE_TOOL, CLASS_POSITION_TOOL, SKILL_WEIGHTS_TOOL, CLASS_UPDATE_TOOL, SELF_REPORT_RETRACT_TOOL, LECTURE_NOTE_UPDATE_TOOL, CLASS_NOTE_SAVE_TOOL, CLASS_NOTE_REMOVE_TOOL, SKILL_FOCUS_TOOL, SKILL_MAP_REDRAFT_TOOL, SKILL_DEPTH_TOOL, ASSESSMENT_CONDITIONS_TOOL];

/** The class settings Short question may change (one tool, a typed field). WP11: how the class is taught (its material
 *  kind and its practice difficulty) joined the four. */
export const CLASS_FIELDS = ["title", "language", "pace", "folder", "material", "difficulty"] as const;
export type ClassField = (typeof CLASS_FIELDS)[number];

/** A skill's weight entry as stored (null: none, so it counts as 1). */
export type WeightEntry = { w: 0 | 1 | 2 | 3; by: "model" | "learner"; reason?: string } | null;

/** The class position as one stored revision (a cleared one is `{ updatedAt }`), or null when none is stored. */
export type PositionRev = ClassPosition | ClearedPosition | null;

/** A lecture note's fields a rename or redate changes. */
export interface NoteFields {
	title: string;
	titleBy?: "auto" | "learner";
	date: string;
}

/** One change, as the card shows it and Undo reads it (server/class-changes.ts undoClassChange). */
export type ClassChange =
	| {
			kind: "assessment";
			courseId: string;
			action: "added" | "updated" | "removed";
			before: Assessment | null;
			after: Assessment | null;
			/** The entry written, and its stamp: Undo is offered while the list still holds exactly this. */
			id: string;
			stamp: string;
			skillNames: string[];
	  }
	| { kind: "self-report"; courseId: string; report: SelfReport; skillNames: string[] }
	| {
			kind: "lecture";
			courseId: string;
			action: "added" | "updated" | "removed";
			before: Lecture | null;
			after: Lecture | null;
			id: string;
			stamp: string;
			/** It was read from the class's files before. */
			fromFiles?: true;
			/** The class position it moved too (a removed lecture the position named): Undo restores both. */
			position?: { before: PositionRev; after: PositionRev };
			skillNames: string[];
	  }
	| {
			kind: "position";
			courseId: string;
			before: ClassPosition | null;
			after: ClassPosition | null;
			/** The lecture titles, for the card. */
			label: string | null;
			beforeLabel: string | null;
			/** The revisions: what was stored before, and what this wrote (a clear too). Undo holds while the position is
			 *  still exactly `afterRev` (review 1, finding 4). Absent on a card from before. */
			beforeRev?: PositionRev;
			afterRev?: ClassPosition | ClearedPosition;
	  }
	| { kind: "weights"; courseId: string; before: Record<string, WeightEntry>; after: Record<string, WeightEntry>; names: Record<string, string> }
	/** `session` (S4): feedback given inside a session that changed the class's pace or difficulty changed that session's
	 *  own setting too (Undo puts it back while the session still holds it). */
	| { kind: "setting"; courseId: string; field: ClassField; before: string | null; after: string | null; session?: { chatId: string; before: string | null; after: string | null } }
	| { kind: "self-report-retract"; courseId: string; before: SelfReport[]; after: Array<SelfReport | Tombstone>; skillNames: string[] }
	| { kind: "note"; courseId: string; noteId: string; before: NoteFields; after: NoteFields }
	// WP11
	| TeachingNoteChange
	| { kind: "focus"; courseId: string; before: Record<string, SkillFocusState | null>; after: Record<string, SkillFocusState | null>; names: Record<string, string> }
	/** WP11 review 1, finding 11: a skill-map re-draft started with the learner's words. Undo cancels it while it runs, or
	 *  puts back the proposal that waited before (`previous`; null = none) while its own proposal is still the one waiting. */
	| { kind: "redraft"; courseId: string; requestId: string; instruction: string; previous: CourseDraft | null }
	// Class redesign phase 1 (S5): the learner's depth for some skills (of the class, or of one assessment), and the
	// conditions an assessment (or the whole class) is sat under
	/** `lowered` (S4): skills this lowered below what the class's exams say (owner rule: applied, but said) */
	| { kind: "depth"; courseId: string; assessmentId?: string; assessmentTitle?: string; before: Record<string, SkillDepth | null>; after: Record<string, SkillDepth | null>; names: Record<string, string>; addedToScope?: string[]; scopeWasUnmapped?: true; lowered?: Array<{ skillId: string; exams: Depth; reason?: string }> }
	| { kind: "conditions"; courseId: string; assessmentId?: string; assessmentTitle?: string; before: ExamConditions | null; after: ExamConditions | null }
	// Class redesign phase 1 (S4, feedback changes anything): one session's own pace or problem size ("only this session"),
	// and a line added to the GLOBAL learner profile ("How I learn best"; only when the learner says it holds everywhere)
	| { kind: "session-setting"; courseId: string; chatId: string; field: SessionSettingField | "language"; before: string | null; after: string | null; followsClass?: true }
	| { kind: "profile"; courseId: string; line: string; before: string | null; after: string | null };

/** S4: what one `feedback_apply` call wrote (every change a card row with Undo; "Undo all" while every one holds), and
 *  what it left unstored ("only this session" for something only the class holds). */
export interface FeedbackOutcome {
	changes: ClassChange[];
	notStored: string[];
	/** S4 review 9: what the feedback named that was already so (no card, no Undo) */
	alreadySet?: string[];
}

/** S4: the port `feedback_apply` writes through (server/feedback-apply.ts), bound to one class chat. */
export interface FeedbackPort {
	/** A class session (learn, practice, review, check): it has its own pace and problem size, and a scope choice. */
	inSession: boolean;
	/** `partial`: a write failed and some earlier change of this call could not be taken back (S4 review 4) */
	apply(input: { scope: FeedbackScope; changes: unknown[] }): { ok: true; value: FeedbackOutcome } | { ok: false; error: string; partial?: true };
}

/** What a save may carry (fields present = fields changed). */
export interface ClassFactsSaveInput {
	kind?: string;
	title?: string;
	date?: string | null;
	topics?: string;
	skillIds?: string[];
	/** Covers every skill of the class (a flag, never capped: review 1, finding 12). */
	allSkills?: boolean;
}

export interface LectureSaveInput {
	n?: number | null;
	title?: string;
	date?: string | null;
	topics?: string;
	skillIds?: string[];
}

type Out = { ok: true; change: ClassChange } | { ok: false; error: string };

const STATUS_WORDS: Record<TopicStatus, string> = { got: "got", shaky: "shaky", not_yet: "not yet" };

/** One topic in the overview: its name, then its exam weight when the class has weights. */
const topicWords = (t: Pick<TopicProgress, "name" | "tier" | "skipped">): string => `${t.name}${t.tier !== "unweighed" ? ` (${WEIGHT_TIER_LABELS[t.tier].toLowerCase()})` : ""}${t.skipped ? " (skipped)" : ""}`;

/** The overview's lectures block (lectures first, 2026-12-11): per lecture, its topics by status and its sessions. */
function lecturesBlock(p: LecturesProgressView | undefined): string {
	if (!p || p.lectures.length === 0) return "";
	const line = (l: LectureProgress): string => {
		const head = `- [${l.lectureId}] ${l.title.startsWith(l.label) ? l.title : `${l.label}: ${l.title}`}${l.date ? ` (${l.date})` : ""}${l.classAt ? " [the class is here]" : l.classCovered ? " [covered in class]" : ""}`;
		if (l.topics.length === 0) return `${head}: no topics placed yet${l.topicsText ? ` (syllabus: ${l.topicsText.slice(0, 160)})` : ""}.`;
		const by = (st: TopicStatus) => l.topics.filter((t) => t.status === st && !t.skipped).map(topicWords);
		const parts = (["got", "shaky", "not_yet"] as const).map((st) => (by(st).length > 0 ? `${STATUS_WORDS[st]}: ${by(st).join(", ")}` : "")).filter(Boolean);
		const skipped = l.topics.filter((t) => t.skipped).map((t) => t.name);
		const list = l.sessions ?? [];
		const sessions = list.length > 0 ? ` Sessions: ${list.length} (latest "${list[0]!.title}", ${list[0]!.updatedAt.slice(0, 10)}${list[0]!.finished ? ", finished" : ""}).` : " No session on it yet.";
		return `${head}: ${l.counts.got} of ${l.counts.total} topics got${l.tier !== "unweighed" ? ` · ${WEIGHT_TIER_LABELS[l.tier].toLowerCase()}` : ""}. ${parts.join("; ")}${skipped.length > 0 ? `; skipped: ${skipped.join(", ")}` : ""}.${sessions}`;
	};
	const other = p.other.topics.length > 0 ? `\nIn no lecture yet: ${p.other.topics.map((t) => `${topicWords(t)} [${STATUS_WORDS[t.status]}]`).join(", ")}.` : "";
	return `Lectures (in order):\n${p.lectures.map(line).join("\n")}${other}`;
}

/** The overview's study focus (lectures first, 2026-12-11): the mode, the one Continue, and the Heaviest gaps. */
function focusBlock(f: StudyFocusView | undefined): string {
	if (!f) return "";
	// Astra review, finding 9: "heaviest" only when the class has weights; without them the test's topics come first
	const mode = f.mode === "exam" ? `Study focus: ${f.assessmentTitle ?? "the next test"} is in ${f.daysLeft} day${f.daysLeft === 1 ? "" : "s"}, so the class works on ${f.weighed ? "the heaviest gaps on it" : "the topics on it"} first.` : "Study focus: following the lectures in order.";
	const unmapped = f.unmappedTest ? ` (${f.unmappedTest.title} is in ${f.unmappedTest.daysLeft} days, but what it covers is not mapped to skills yet, so the class still follows the lectures.)` : "";
	// Astra review, finding 8: the class page's one primary action, in the page's own words, from studyFocus only
	const c = f.continue;
	const contWords = c ? (c.text ?? (c.kind === "lecture" ? `Study ${c.label}` : `Learn ${c.name}`)) : "";
	const cont = c ? `The class page's Continue (its one primary action): ${contWords}${c.kind === "lecture" && c.action === "resume" ? " (reopens the walk already started on it)" : ""}.` : "Continue: nothing left to learn.";
	const head = f.weighed ? "Heaviest gaps" : "Gaps (no exam weights yet, so in lecture order)";
	const gaps = f.heaviestGaps.length > 0
		? `${head}:\n${f.heaviestGaps.map((g) => `- ${g.name}${g.tier !== "unweighed" ? ` (${WEIGHT_TIER_LABELS[g.tier].toLowerCase()})` : ""}: ${STATUS_WORDS[g.status]}${g.lectureLabel ? `, ${g.lectureLabel}` : ""}${g.onNextTest ? ", on the next test" : ""}`).join("\n")}`
		: `${head}: none (every examined topic is got).`;
	return [mode + unmapped, cont, gaps, f.weighed ? "" : "The class has no exam weights yet (Read exams on the class page sets them)."].filter(Boolean).join("\n");
}

/** "Where you stand" as the overview tool reads it. */
export interface ClassOverview {
	standing: StandingView | null;
	/** The upcoming dated assessments (at most 3), each with its readiness. */
	upcoming: AssessmentReadiness[];
	names: Record<string, string>;
	/** Something the skill placement reads changed since it last ran (the class page places them again when opened):
	 *  the overview says so instead of starting it (review 1, finding 5). */
	linksStale?: boolean;
	/** Lectures first (2026-12-11, core/lecture-progress.ts): each lecture's topics with where the learner stands, and the
	 *  sessions filed under it; and what to study next with the Heaviest gaps. Absent: no lectures / no skill map. */
	lecturesProgress?: LecturesProgressView;
	studyFocus?: StudyFocusView;
}

export interface ClassFactsPort {
	now(): number;
	/** The learner's time zone (the client's), or undefined for the machine's own. */
	timeZone(): string | undefined;
	hasSkills(): boolean;
	list(): { assessments: Assessment[]; skills: Array<{ id: string; name: string }> };
	save(id: string | undefined, input: ClassFactsSaveInput): Out;
	remove(id: string): Out;
	selfReport(input: { skillIds: string[]; stance: string; note: string }): Out;
	findInSyllabus(): { ok: true } | { ok: false; error: string };
	// WP9 (optional in the type so a WP8-only port still builds the WP8 tools)
	lectures?(): { lectures: LectureView[]; position: StandingView["position"]; files: Record<string, string>; skills: Array<{ id: string; name: string }> };
	saveLecture?(id: string | undefined, input: LectureSaveInput): Out;
	removeLecture?(id: string): Out;
	setPosition?(input: { lectureId?: string; coveredThrough?: string; note?: string } | null): Out;
	setWeights?(edits: Record<string, number | null>): Out;
	update?(field: ClassField, value: string | null): Out;
	overview?(): ClassOverview;
	// review 1, finding 13
	retractSelfReport?(skillIds: string[]): Out;
	notes?(): Array<{ id: string; title: string; date: string }>;
	updateNote?(noteId: string, input: { title?: string; date?: string }): Out;
	// WP11: the class's teaching notes, focus / skip, and a skill-map re-draft with the learner's instruction
	teachingNotes?(): TeachingNote[];
	saveTeachingNote?(id: string | undefined, input: { text?: string; mode?: TeachingNoteMode | null }): Out;
	removeTeachingNote?(id: string): Out;
	setFocus?(edits: Record<string, SkillFocusState | null>): Out;
	redraft?(instruction: string): Out;
	// Class redesign phase 1 (S5): `depth: null` takes the learner's entry off; `edit: null` removes the conditions
	setDepths?(input: { skillIds: string[]; depth: Depth | null; assessmentId?: string; reason?: string }): Out;
	setConditions?(input: { assessmentId?: string; edit: ConditionsEdit | null }): Out;
	// S4: the learner's feedback, mapped to every change it implies, in one call (and the global profile)
	feedback?: FeedbackPort;
}

function text(t: string, details?: unknown): AgentToolResult<unknown> {
	return { content: [{ type: "text", text: t }], details: details ?? null };
}

function refuse(t: string): AgentToolResult<unknown> {
	return { content: [{ type: "text", text: t }], details: { refused: t }, isError: true } as AgentToolResult<unknown>;
}

function line(a: Assessment, names: ReadonlyMap<string, string>): string {
	// class redesign phase 1: no skills and no allSkills is "scope not mapped", never the whole class
	const skills = a.allSkills ? " · skills: every skill on the map" : a.skillIds.length > 0 ? ` · skills: ${a.skillIds.map((id) => `${names.get(id) ?? id} [${id}]`).join(", ")}` : " · scope not mapped";
	const sat = conditionsSummary(a.conditions);
	return `- [${a.id}] ${a.title} (${a.kind}) · ${a.date ? dateWithWeekday(a.date) : "no date"}${a.topics ? ` · topics: ${a.topics}` : ""}${skills}${sat ? ` · sat: ${sat}` : ""}${a.legacy ? " · (the class's exam date)" : ""}`;
}

const CARD = "The learner sees it as a card with Undo; state it in one short sentence.";

function changeLine(change: ClassChange): string {
	switch (change.kind) {
		case "self-report":
			return `Recorded: "${change.report.stance}" for ${change.skillNames.join(", ")}. The learner sees it as a card with Undo.`;
		case "assessment": {
			const a = change.after ?? change.before!;
			const when = a.date ? dateWithWeekday(a.date) : "no date";
			return `${change.action === "added" ? "Added" : change.action === "updated" ? "Updated" : "Removed"}: ${a.title} (${a.kind}), ${when}${a.topics ? `, topics: ${a.topics}` : ""}. ${CARD}`;
		}
		case "lecture": {
			const l = change.after ?? change.before!;
			return `${change.action === "added" ? "Added" : change.action === "updated" ? "Updated" : "Removed"} lecture: ${l.title}, ${l.date ? dateWithWeekday(l.date) : "no date"}${l.topics ? `, topics: ${l.topics}` : ""}${change.skillNames.length > 0 ? `, skills: ${change.skillNames.join(", ")}` : ""}. ${CARD}`;
		}
		case "position":
			return change.after
				? `Set: the class is at ${change.label ?? "(no lecture)"}${change.after.coveredThrough ? `, covered ${change.after.coveredThrough}` : ""}${change.after.note ? ` (${change.after.note})` : ""}. ${CARD}`
				: `Cleared: the class position follows the lecture dates again. ${CARD}`;
		case "weights":
			return `Set exam weights: ${Object.entries(change.after)
				.map(([id, e]) => `${change.names[id] ?? id} ${e ? e.w : "default"}`)
				.join(", ")}. ${CARD}`;
		case "setting":
			return `Changed the class's ${change.field}: ${change.before ?? "(none)"} → ${change.after ?? "(none)"}${change.session ? " (this session's too)" : ""}. ${CARD}`;
		case "session-setting":
			return change.followsClass
				? `The class already had ${change.field} ${change.after ?? "(default)"}; this session now follows it too (was ${change.before ?? "(default)"}). ${CARD}`
				: `Changed this session's ${change.field}: ${change.before ?? "(default)"} → ${change.after ?? "(default)"} (the class keeps its own). ${CARD}`;
		case "profile":
			return `Added to the learner's general profile ("How I learn best", for every class): "${change.line}". ${CARD}`;
		case "self-report-retract":
			return `Taken back what the learner had said about ${change.skillNames.join(", ")} (${change.before.length} report${change.before.length === 1 ? "" : "s"}). ${CARD}`;
		case "note":
			return `Changed the lecture note: "${change.before.title}", ${dateWithWeekday(change.before.date)} → "${change.after.title}", ${dateWithWeekday(change.after.date)}. ${CARD}`;
		case "teaching-note": {
			const n = change.after ?? change.before!;
			const verb = change.action === "added" ? "Saved to the class's teaching notes" : change.action === "updated" ? "Changed the teaching note" : "Removed the teaching note";
			return `${verb}: "${n.text}"${n.mode ? ` (${modeLabel(n.mode)})` : ""}. Later sessions of the class follow it; open ones get it on their next turn. ${CARD}`;
		}
		case "depth": {
			const where = change.assessmentTitle ? ` for ${change.assessmentTitle}` : "";
			const word = (e: SkillDepth | null) => (!e ? "back to what the class says" : e.source === "learner" ? DEPTH_LABELS[e.depth].toLowerCase() : `back to what the exams say (${DEPTH_LABELS[e.depth].toLowerCase()})`);
			// CR1 review fix 10: a depth for an assessment that did not cover the skill put it on that assessment
			const added = change.addedToScope?.length
				? ` Added ${change.addedToScope.map((id) => change.names[id] ?? id).join(", ")} to ${change.assessmentTitle ?? "the assessment"}'s skills${change.scopeWasUnmapped ? " (it listed none before: tell the learner to add its other skills on the class page)" : ""}: tell the learner so.`
				: "";
			// S4, owner rule: lowering below what the exams say is applied, but the learner must hear it
			const lowered = (change.lowered ?? []).map(
				(l) => ` The class's exams ask for ${DEPTH_LABELS[l.exams].toLowerCase()} on ${change.names[l.skillId] ?? l.skillId}${l.reason ? ` (${l.reason})` : ""}: lowered anyway. Tell the learner that in your reply, and that they can say so to put it back.`,
			);
			return `Set the depth${where}: ${Object.entries(change.after)
				.map(([id, e]) => `${change.names[id] ?? id} ${word(e)}`)
				.join(", ")}.${added}${lowered.join("")} ${CARD}`;
		}
		case "conditions": {
			const where = change.assessmentTitle ?? "the class's exams";
			const now = conditionsSummary(change.after);
			return change.after ? `Set how ${where} is sat: ${now || "(nothing set)"}. ${CARD}` : `Cleared the conditions of ${where}. ${CARD}`;
		}
		case "focus":
			return `Set: ${Object.entries(change.after).map(([id, s]) => `${change.names[id] ?? id} ${s === "skip" ? "skipped" : s === "focus" ? "first" : "back to normal"}`).join(", ")}. ${CARD}`;
		case "redraft":
			return `Started re-drafting the skill map with the learner's instruction${change.previous ? " (it replaces the proposal that was waiting)" : ""}. The new map becomes the class's map as soon as it is ready; they can see it, and change it again, under "Skill map" in the class page's side panel. ${CARD} Tell them that in one sentence.`;
	}
}

/** One date the learner said, or a refusal telling the agent to ask. */
function resolveDate(raw: string, port: ClassFactsPort): { date: string } | { refused: AgentToolResult<unknown> } {
	const read = readLearnerDate(raw, port.now(), port.timeZone());
	if (read.kind === "unreadable") return { refused: refuse(`Could not read the date "${raw}". Ask the learner for the date (a weekday, "next Friday" or a calendar date), then save again.`) };
	if (read.kind === "ambiguous") {
		const [a, b] = read.options.map(spokenDate) as [string, string];
		return { refused: refuse(`Ambiguous: "${raw}" could be ${a} or ${b}. Nothing was saved. Ask the learner in one short question: "${a} or ${b}?", then save again with the date as YYYY-MM-DD.`) };
	}
	return { date: read.date };
}

const listInput = Type.Object({});

const DATE_WORDS = "as YYYY-MM-DD or in the learner's words, keeping their \"this\" or \"next\": \"today\", \"tomorrow\", \"Friday\", \"this Friday\", \"next Friday\", \"Friday next week\", \"in 2 weeks\", \"12 March\". Resolved against today in the learner's time zone; refused as ambiguous when the words admit two dates.";

const saveInput = Type.Object({
	id: Type.Optional(Type.String({ description: "The id of the assessment to change, from assessments_list. Leave out to add one (or to change the one with the same kind and title)." })),
	kind: Type.Optional(Type.String({ enum: [...ASSESSMENT_KINDS], description: "quiz, exam, midterm, final, assignment or other (required to add)" })),
	title: Type.Optional(Type.String({ description: "As the learner names it: \"Quiz 3\", \"Midterm\" (required to add)" })),
	date: Type.Optional(Type.String({ description: `When, ${DATE_WORDS}` })),
	noDate: Type.Optional(Type.Boolean({ description: "true only when the learner said the date is not known yet (adding without a date is refused otherwise)" })),
	clearDate: Type.Optional(Type.Boolean({ description: "true to remove the date of an existing one" })),
	topics: Type.Optional(Type.String({ description: "What it covers, in the learner's words (\"chapters 4 and 5\"). This REPLACES the topics: to add to them (\"also covers chapter 6\"), pass the old topics with the new." })),
	skillIds: Type.Optional(Type.Array(Type.String(), { description: "The class's skill ids (from assessments_list) the topics clearly cover; leave out or [] when unclear. Replaces the list: to add, pass the old ids with the new." })),
	allSkills: Type.Optional(Type.Boolean({ description: "true when the learner says it covers the whole class (\"the final is cumulative\"): every skill on the map" })),
});

const removeInput = Type.Object({ id: Type.String({ description: "The id from assessments_list" }) });

const selfReportInput = Type.Object({
	skillIds: Type.Array(Type.String(), { minItems: 1, description: "The skill ids (from assessments_list) the learner's words are about" }),
	stance: Type.String({ enum: [...SELF_REPORT_STANCES], description: "know: they already know it · shaky: they are not sure about it · dont_know: they do not get it" }),
	note: Type.String({ description: "The learner's words, short" }),
});

const lectureSaveInput = Type.Object({
	id: Type.Optional(Type.String({ description: "The id of the lecture to change, from lectures_list. Leave out to add one, or to change the one with the same number (n)." })),
	n: Type.Optional(Type.Integer({ minimum: 0, maximum: 999, description: "Its number in the class (\"lecture 9\" → 9)" })),
	title: Type.Optional(Type.String({ description: "As the learner names it (\"Lecture 9: Eigenvalues\"); defaults to \"Lecture <n>\"" })),
	date: Type.Optional(Type.String({ description: `When, ${DATE_WORDS}` })),
	clearDate: Type.Optional(Type.Boolean({ description: "true to remove its date" })),
	topics: Type.Optional(Type.String({ description: "What it covers, in the learner's words. Replaces the topics: to add, pass the old with the new." })),
	skillIds: Type.Optional(Type.Array(Type.String(), { description: "The skill ids it teaches (from lectures_list). Replaces the list: to add, pass the old ids with the new." })),
});

const lectureRemoveInput = Type.Object({ id: Type.String({ description: "The id from lectures_list" }) });

const positionInput = Type.Object({
	lectureId: Type.Optional(Type.String({ description: "The lecture the class is at (the last one it has had), from lectures_list" })),
	lectureNumber: Type.Optional(Type.Integer({ minimum: 0, maximum: 999, description: "Or its number (\"we're on lecture 9\" → 9)" })),
	coveredThrough: Type.Optional(Type.String({ description: "What the class has covered, in the learner's words (\"chapter 6\")" })),
	note: Type.Optional(Type.String({ description: "Anything else they said about it (\"a week behind the syllabus\")" })),
	followSchedule: Type.Optional(Type.Boolean({ description: "true to forget what was said and follow the lecture dates again" })),
});

const weightsInput = Type.Object({
	weights: Type.Array(
		Type.Object({
			skillId: Type.String({ description: "A skill id from lectures_list or assessments_list" }),
			weight: Type.Union([Type.Integer({ minimum: 0, maximum: 3 }), Type.Null()], { description: "0 never on the exam · 1 sometimes · 2 often · 3 nearly always; null clears it (back to 1)" }),
		}),
		{ minItems: 1 },
	),
});

const updateInput = Type.Object({
	field: Type.String({ enum: [...CLASS_FIELDS], description: `title, language (en or nb), pace (thorough, efficient or crash), folder (a sidebar folder name), material (what the class is mostly made of: ${CLASS_MATERIALS.map((m) => `${m} = ${MATERIAL_LABELS[m].toLowerCase()}`).join(", ")}) or difficulty (its practice problems: ${DIFFICULTIES.map((d) => d.id).join(", ")})` }),
	value: Type.Union([Type.String(), Type.Null()], { description: "The new value; null only for pace, material or difficulty (back to the default) or folder (out of its folder)" }),
});

const retractInput = Type.Object({
	skillIds: Type.Array(Type.String(), { minItems: 1, description: "The skill ids (from assessments_list) whose earlier self-report the learner takes back" }),
});

const noteUpdateInput = Type.Object({
	noteId: Type.String({ description: "The lecture note's id, from lectures_list" }),
	title: Type.Optional(Type.String({ description: "Its new title, as the learner says it" })),
	date: Type.Optional(Type.String({ description: `Its new date, ${DATE_WORDS}` })),
});

const noteSaveInput = Type.Object({
	id: Type.Optional(Type.String({ description: "The id of the note to change, from class_notes_list. Leave out to add one." })),
	text: Type.Optional(Type.String({ maxLength: NOTE_TEXT_MAX, description: "How the learner wants the class taught, in their words, short (required to add)." })),
	mode: Type.Optional(Type.String({ enum: ["all", ...TEACHING_NOTE_MODES], description: "Which sessions follow it: all (default), learn (lessons only), practice or review." })),
});

const noteRemoveInput = Type.Object({ id: Type.String({ description: "The id from class_notes_list" }) });

const focusInput = Type.Object({
	skillIds: Type.Array(Type.String(), { minItems: 1, description: "The skill ids their words are about" }),
	state: Type.String({ enum: ["focus", "skip", "normal"], description: "focus: first in Next up · skip: left out of every lesson, practice and review pick · normal: undo either" }),
});

const depthInput = Type.Object({
	skillIds: Type.Array(Type.String(), { minItems: 1, description: "The skill ids (from assessments_list or lectures_list) their words are about" }),
	depth: Type.String({
		enum: [...DEPTHS, "default"],
		description:
			"recognize: tell what it is among alternatives · recall: state it from memory · apply: use it on a problem · derive: work out or prove it from scratch · default: take the learner's own setting off (back to what the exams or the default say)",
	}),
	assessmentId: Type.Optional(Type.String({ description: "Only for this assessment (\"only need to recognize X for the quiz\"), the id from assessments_list. Leave out for the class as a whole." })),
	reason: Type.Optional(Type.String({ description: "Their words, short (\"the prof said the quiz is multiple choice\")" })),
});

const conditionsFields = ["aids", "givenFormulas", "minutes", "showWork", "format"] as const;
const conditionsInput = Type.Object({
	assessmentId: Type.Optional(Type.String({ description: "The assessment, from assessments_list. Leave out for how every exam of the class is sat." })),
	aids: Type.Optional(Type.Array(Type.String(), { description: "What is allowed in the room, replacing the list: \"formula sheet\", \"calculator\", \"one page of notes\", \"open book\"" })),
	givenFormulas: Type.Optional(Type.Array(Type.String(), { description: "Formulas printed on the exam (never memorized by the learner), replacing the list" })),
	minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: MINUTES_MAX, description: "How long it is" })),
	showWork: Type.Optional(Type.Boolean({ description: "true when full marks need the working shown" })),
	format: Type.Optional(
		Type.Object(
			{ open: Type.Number({ minimum: 0 }), mc: Type.Number({ minimum: 0 }), other: Type.Optional(Type.Number({ minimum: 0 })) },
			{ description: "The share of each question format, adding up to 1 (or 100 as percentages): open response (free text, worked problems, proofs), multiple choice, anything else" },
		),
	),
	clear: Type.Optional(Type.Array(Type.String({ enum: [...conditionsFields] }), { description: "Fields to take off (\"there is no formula sheet after all\")" })),
	clearAll: Type.Optional(Type.Boolean({ description: "true to remove every condition of the assessment (or of the class)" })),
	reason: Type.Optional(Type.String({ description: "Their words, short" })),
});

const redraftInput = Type.Object({ instruction: Type.String({ description: "What the learner wants taught or changed in the map, in their words" }) });

// ─── S4: feedback changes anything ───────────────────────────────────────────

const feedbackChange = Type.Object({
	kind: Type.String({
		enum: [...FEEDBACK_CHANGE_KINDS],
		description:
			"setting: pace, difficulty, material or language · depth: how deep some skills are needed · focus: skills first / skipped / normal · conditions: how an assessment is sat · note: a teaching note in their words (what fits no setting) · note_edit / note_remove: an existing note · profile: their GENERAL profile, for every class",
	}),
	field: Type.Optional(Type.String({ enum: [...FEEDBACK_SETTING_FIELDS], description: `setting: pace (${PACES.map((p) => p.id).join(", ")}), difficulty = practice problem size (${DIFFICULTIES.map((d) => d.id).join(", ")}), material (${CLASS_MATERIALS.join(", ")}), language (en, nb)` })),
	value: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "setting: the new value; null = back to the default" })),
	skills: Type.Optional(Type.Array(Type.String(), { description: "depth, focus: the skills, by id or by name as the class names them" })),
	depth: Type.Optional(Type.String({ enum: [...DEPTHS, "default"], description: "depth: recognize, recall, apply, derive; default takes the learner's own setting off" })),
	state: Type.Optional(Type.String({ enum: ["focus", "skip", "normal"], description: "focus: first in Next up · skip: left out until un-skipped · normal: undo either" })),
	assessment: Type.Optional(Type.String({ description: "depth, conditions: one quiz or exam (its id or title) instead of the whole class" })),
	text: Type.Optional(Type.String({ maxLength: NOTE_TEXT_MAX, description: "note, note_edit: the note in the learner's words, short and specific · profile: one line for their general profile" })),
	note: Type.Optional(Type.String({ description: "note_edit, note_remove: the existing note, by its text as quoted to you (or its id)" })),
	mode: Type.Optional(Type.String({ enum: ["all", ...TEACHING_NOTE_MODES], description: "note, note_edit: which sessions follow it: all (default), learn, practice or review" })),
	aids: Type.Optional(Type.Array(Type.String(), { description: "conditions: what is allowed in the room, replacing the list" })),
	givenFormulas: Type.Optional(Type.Array(Type.String(), { description: "conditions: formulas printed on the exam, replacing the list" })),
	minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: MINUTES_MAX, description: "conditions: how long it is" })),
	showWork: Type.Optional(Type.Boolean({ description: "conditions: full marks need the working shown" })),
	format: Type.Optional(Type.Object({ open: Type.Number({ minimum: 0 }), mc: Type.Number({ minimum: 0 }), other: Type.Optional(Type.Number({ minimum: 0 })) }, { description: "conditions: the share of open response vs multiple choice (vs other), adding up to 1" })),
	clear: Type.Optional(Type.Array(Type.String({ enum: [...conditionsFields] }), { description: "conditions: fields to take off" })),
	clearAll: Type.Optional(Type.Boolean({ description: "conditions: remove every condition" })),
	reason: Type.Optional(Type.String({ description: "depth, conditions: their words, short" })),
});

const feedbackChanges = Type.Array(feedbackChange, { minItems: 1, maxItems: FEEDBACK_CHANGES_MAX, description: "Every change the feedback implies, in one call" });
const feedbackInput = Type.Object({
	scope: Type.Optional(Type.String({ enum: ["class", "session"], description: "class (default): the class keeps it · session: only this session (its pace and problem size change; nothing else is stored, you just teach that way)" })),
	changes: feedbackChanges,
});
/** S4 review 7: Short question has no session, so its schema has no scope to get wrong. */
const feedbackInputAsk = Type.Object({ changes: feedbackChanges });

const FEEDBACK_VOCABULARY =
	"Map their words to the class's settings where one fits, and keep what fits no setting as a teaching note in their words: " +
	"pace (\"too slow\", \"go faster\", \"too much repetition\": efficient or crash; \"too fast\": thorough) · difficulty, the size of practice problems (\"shorter problems\", \"exam-sized ones\") · " +
	"depth of named skills, for the class or one assessment (\"I only need to recognize these for the quiz\": recognize; \"I need to be able to derive this\": derive) · " +
	"focus / skip (\"skip the proofs, they're not on our exam\") · conditions, how an exam is sat · material (\"this class is mostly memorizing\") · language · " +
	"note for style (\"no analogies\", \"more practice, fewer explanations\"); note_edit / note_remove to change or drop a note they take back. " +
	"profile only when they say it holds for ALL their classes (\"always\", \"in every class\", \"in general\"); it never overrides a class setting. " +
	"Over-teach rather than under-teach: when it is unclear whether they want less depth (\"this is too much\"), change the pace or the style first; lower a depth only when they explicitly say they don't need it that deeply, or that the exam itself only asks for less (\"the quiz only asks to recognize these\"). Exam pressure alone (\"my midterm is tomorrow\", \"I'm short on time\") changes the pace or the style, never the depth.";

/** One change as the feedback reply names it. */
function feedbackLine(change: ClassChange): string {
	const line = changeLine(change).replace(` ${CARD}`, "");
	return line.endsWith(" Tell them that in one sentence.") ? line.slice(0, -" Tell them that in one sentence.".length) : line;
}

/** S4: `feedback_apply`, the one tool for feedback on how the class is taught or what it teaches (a session's Feedback
 *  box, feedback typed in a session, Short question). Its guidance is its description only, so a session's system prompt
 *  is unchanged. Every write is a change card with Undo; several are one card ("Applied 3 changes · Undo all"). */
export function feedbackApplyTool(port: FeedbackPort): AgentTool<typeof feedbackInput> {
	const where = port.inSession
		? "Use it for the learner's feedback on how THIS CLASS is taught or what it teaches: their Feedback (a bracketed note says so and gives the scope), or feedback they type here (\"this is way too detailed\", \"go faster\", \"I need to be able to derive this\"). Never for a one-off answer, a question about the material, or a fact. "
		: "Use it for the learner's feedback on how this class is taught or what it teaches (and, only when they say it holds for every class, on how they learn in general). Facts about the class (dates, lectures, what an exam covers) keep their own tools, and so does a direct depth edit on its own (\"set X to recall\", \"the quiz only asks to recognize X\": skill_depth_set). ";
	const after = port.inSession
		? " Then reply in ONE short line that starts \"Got it:\" and names what changed, and go on, taught that way."
		: " Then say in one short sentence what you changed (the card under it has Undo).";
	return {
		name: FEEDBACK_APPLY_TOOL,
		label: FEEDBACK_APPLY_TOOL,
		description: `Apply the learner's feedback in ONE call with every change it implies. ${where}${FEEDBACK_VOCABULARY} Skills by id or name; assessments by id or title.${port.inSession ? " scope: class (the default) unless they chose only this session." : ""}${after}`,
		// S4 review 7: Short question's schema has no scope (it has no session)
		parameters: (port.inSession ? feedbackInput : feedbackInputAsk) as typeof feedbackInput,
		execute: async (_id, input: Static<typeof feedbackInput>) => {
			const scope: FeedbackScope = port.inSession && input.scope === "session" ? "session" : "class";
			const out = port.apply({ scope, changes: input.changes });
			if (!out.ok) {
				// S4 review 4: a failed write whose earlier changes could not all be taken back is said as it is
				if (out.partial) return refuse(`Not all of it went through: ${out.error}. Tell the learner plainly what is still changed; do not call again for those.`);
				return refuse(`Nothing changed: ${out.error}. Fix the call and try again.`);
			}
			const { changes, notStored, alreadySet = [] } = out.value;
			const lines: string[] = [];
			if (changes.length > 0) lines.push(`Applied ${changes.length} change${changes.length === 1 ? "" : "s"}:`, ...changes.map((c) => `- ${feedbackLine(c)}`));
			// S4 review 9: what was already so makes no card
			if (alreadySet.length > 0) lines.push(`Already so (nothing to change): ${alreadySet.join("; ")}.`);
			if (notStored.length > 0) lines.push(`Not stored (only this session): ${notStored.join("; ")}. Teach that way for the rest of this session; the class keeps its settings.`);
			lines.push(changes.length > 0 ? `The learner sees ${changes.length === 1 ? "it as a card" : "them as one card"} with Undo.${after}` : after.trim());
			return text(lines.join("\n"), { changes, ...(notStored.length > 0 ? { notStored } : {}), ...(alreadySet.length > 0 ? { alreadySet } : {}) });
		},
	};
}

function lectureLine(l: LectureView, names: ReadonlyMap<string, string>, files: Readonly<Record<string, string>>, position: StandingView["position"]): string {
	const skills = l.skillIds.length > 0 ? ` · skills: ${l.skillIds.map((id) => `${names.get(id) ?? id} [${id}]`).join(", ")}` : " · skills: none placed";
	const fileNames = l.materialIds.map((m) => files[m]).filter(Boolean);
	return `- [${l.id}] ${l.title}${l.n !== undefined ? ` (n ${l.n})` : ""} · ${l.date ? dateWithWeekday(l.date) : "no date"}${l.topics ? ` · topics: ${l.topics}` : ""}${skills}${fileNames.length > 0 ? ` · files: ${fileNames.join(", ")}` : ""}${l.derived ? " · (read from the file names)" : ""}${position?.lectureId === l.id ? " · ← the class is here" : ""}`;
}

function positionLine(position: StandingView["position"]): string {
	if (!position) return "The class position: unknown (no lecture dated on or before today, no lecture with a file, and the learner has not said).";
	const how = position.how === "explicit" ? `the learner said so${position.at ? ` on ${position.at.slice(0, 10)}` : ""}` : position.how === "dated" ? "from the lecture dates" : "the highest-numbered lecture with a file";
	return `The class is at ${position.label ?? "(no lecture)"}${position.date ? `, ${dateWithWeekday(position.date)}` : ""}${position.coveredThrough ? `, covered ${position.coveredThrough}` : ""}${position.note ? ` (${position.note})` : ""} — ${how}.`;
}

function readinessLine(r: AssessmentReadiness, names: Readonly<Record<string, string>>, lectureTitle: (id: string) => string, now: number): string {
	const days = daysUntil(r.date, now);
	const head = `${r.title} (${r.kind}) · ${dateWithWeekday(r.date)} · ${days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`}`;
	if (!r.needs) return `${head} · what it needs is not known (it lists no skills and no lecture before it has skills placed).`;
	const missing = r.missing.map((m) => `${names[m.skillId] ?? m.skillId}${m.lectureIds.length > 0 ? ` (${m.lectureIds.map(lectureTitle).join(", ")})` : ""}`);
	return `${head} · needs ${r.needs.length} skill${r.needs.length === 1 ? "" : "s"}${r.basis === "lectures" ? " (those of the lectures before it)" : ""}: ${r.learned.length} learned${r.learned.length > 0 ? ` (${r.learned.map((id) => names[id] ?? id).join(", ")})` : ""}, ${r.missing.length} not yet${missing.length > 0 ? `: ${missing.join(", ")}` : ""}.`;
}

/** The Ask agent's class tools over a port. `record_self_report` only when the class has an approved skill map; the WP9
 *  tools when the port offers them (skill weights only with a map). */
export function classFactsTools(port: ClassFactsPort): Record<string, AgentTool<any>> {
	const list: AgentTool<typeof listInput> = {
		name: ASSESSMENTS_LIST_TOOL,
		label: ASSESSMENTS_LIST_TOOL,
		description:
			"List the class's quizzes, exams and assignments (ids, dates, topics, mapped skills), the class's skills with their ids, and today's date. Call it before changing or removing one, and to find skill ids.",
		parameters: listInput,
		execute: async () => {
			const { assessments, skills } = port.list();
			const names = new Map(skills.map((s) => [s.id, s.name]));
			const today = todayLine(port.now(), port.timeZone());
			return text(
				[
					`Today: ${today.weekday} ${today.date}.`,
					assessments.length > 0 ? `Assessments:\n${assessments.map((a) => line(a, names)).join("\n")}` : "Assessments: none yet.",
					skills.length > 0 ? `Skills (id :: name):\n${skills.map((s) => `- ${s.id} :: ${s.name}`).join("\n")}` : "The class has no approved skill map yet: no skill ids.",
				].join("\n\n"),
			);
		},
	};

	const save: AgentTool<typeof saveInput> = {
		name: ASSESSMENT_SAVE_TOOL,
		label: ASSESSMENT_SAVE_TOOL,
		description:
			"Add a quiz, exam or assignment the learner told you about, or change one (by id, or the one with the same kind and title): a moved date, what it covers, its skills, or that it covers everything (allSkills). Write it as soon as they state it; do not ask them to confirm. " +
			"It is refused when the fact is ambiguous (two match, no date for a new one, a date that cannot be read): then ask the learner, in one short question.",
		parameters: saveInput,
		execute: async (_id, input: Static<typeof saveInput>) => {
			let date: string | null | undefined;
			if (input.clearDate) date = null;
			else if (input.date !== undefined && input.date.trim() !== "") {
				const read = resolveDate(input.date, port);
				if ("refused" in read) return read.refused;
				date = read.date;
			}
			let id = input.id;
			const { assessments, skills } = port.list();
			if (id !== undefined && !assessments.some((a) => a.id === id)) return refuse(`No assessment has the id "${id}". Call assessments_list for the ids.`);
			if (id === undefined) {
				if (!input.kind || !input.title?.trim()) return refuse("To add an assessment give its kind and title (and its date). To change one, give its id from assessments_list.");
				// a title with no letters or numbers matches nothing (review 1, finding 11)
				const same = assessments.filter((a) => a.kind === input.kind && sameTitle(a.title, input.title!));
				if (same.length > 1) {
					return refuse(`Ambiguous: ${same.length} assessments match "${input.title}" (${same.map((a) => `[${a.id}] ${a.title}, ${a.date ?? "no date"}`).join("; ")}). Nothing was saved. Ask the learner which one they mean.`);
				}
				if (same.length === 1) id = same[0]!.id;
				else if (date === undefined && !input.noDate) {
					return refuse(`No date for "${input.title}". Nothing was saved. Ask the learner when it is (or, if they said it is not known yet, save again with noDate: true).`);
				}
			}
			if (input.allSkills && skills.length === 0) return refuse("The class has no approved skill map yet, so there are no skills to cover. Save it without allSkills.");
			const fields = {
				...(input.kind ? { kind: input.kind } : {}),
				...(input.title?.trim() ? { title: input.title } : {}),
				...(date !== undefined ? { date } : {}),
				...(input.topics !== undefined ? { topics: input.topics } : {}),
				// cumulative: a flag, not a list (review 1, finding 12)
				...(input.allSkills ? { allSkills: true } : input.skillIds !== undefined ? { skillIds: input.skillIds } : {}),
			};
			const out = port.save(id, fields);
			if (!out.ok) return refuse(`Not saved: ${out.error}.`);
			return text(changeLine(out.change), { change: out.change });
		},
	};

	const remove: AgentTool<typeof removeInput> = {
		name: ASSESSMENT_REMOVE_TOOL,
		label: ASSESSMENT_REMOVE_TOOL,
		description: "Delete a quiz, exam or assignment the learner says is cancelled or wrong, by its id from assessments_list. When two could be meant, ask first.",
		parameters: removeInput,
		execute: async (_id, input: Static<typeof removeInput>) => {
			const out = port.remove(input.id);
			if (!out.ok) return refuse(`Not removed: ${out.error}. Call assessments_list for the ids.`);
			return text(changeLine(out.change), { change: out.change });
		},
	};

	const find: AgentTool<typeof listInput> = {
		name: ASSESSMENTS_FIND_TOOL,
		label: ASSESSMENTS_FIND_TOOL,
		description:
			"Start reading the class's syllabus for its quizzes, exams and lecture schedule, when the learner asks for it (\"check the syllabus for exam dates\"). It runs in the background; what it finds waits for the learner's approval under Upcoming on the class page. Tell them that.",
		parameters: listInput,
		execute: async () => {
			const out = port.findInSyllabus();
			if (!out.ok) return refuse(`Not started: ${out.error}.`);
			return text("Started. What it finds will be listed under Upcoming on the class page, for the learner to approve, drop or edit; nothing is added before that. Tell the learner where to look, in one sentence.", { started: true });
		},
	};

	const selfReport: AgentTool<typeof selfReportInput> = {
		name: SELF_REPORT_TOOL,
		label: SELF_REPORT_TOOL,
		description:
			"Record what the learner says about their own grasp of some of the class's skills: \"I already know X\" (know), \"I'm not sure about Y\" (shaky), \"I don't get Z\" (dont_know). Only skills on the class's map (ids from assessments_list), mapped from their words; only when they say it, never as a question. " +
			"It moves their plan a little (know: a short check soon; dont_know: it comes first; shaky: an earlier review); real practice results always win.",
		parameters: selfReportInput,
		execute: async (_id, input: Static<typeof selfReportInput>) => {
			const out = port.selfReport({ skillIds: input.skillIds, stance: input.stance, note: input.note });
			if (!out.ok) return refuse(`Not recorded: ${out.error}. Call assessments_list for the skill ids.`);
			return text(changeLine(out.change), { change: out.change });
		},
	};

	const tools: Record<string, AgentTool<any>> = {
		[ASSESSMENTS_LIST_TOOL]: list,
		[ASSESSMENT_SAVE_TOOL]: save,
		[ASSESSMENT_REMOVE_TOOL]: remove,
		[ASSESSMENTS_FIND_TOOL]: find,
		...(port.hasSkills() ? { [SELF_REPORT_TOOL]: selfReport } : {}),
	};

	// ─── WP9 ───────────────────────────────────────────────────────────────
	const { lectures, saveLecture, removeLecture, setPosition, setWeights, update, overview } = port;
	if (lectures && saveLecture && removeLecture && setPosition) {
		tools[LECTURES_LIST_TOOL] = {
			name: LECTURES_LIST_TOOL,
			label: LECTURES_LIST_TOOL,
			description:
				"List the class's lectures in order (ids, numbers, dates, topics, the skills each teaches, its files), where the class is now, the class's skills with ids, and today. Call it before changing a lecture or the class position.",
			parameters: listInput,
			execute: async () => {
				const l = lectures();
				const names = new Map(l.skills.map((s) => [s.id, s.name]));
				const today = todayLine(port.now(), port.timeZone());
				return text(
					[
						`Today: ${today.weekday} ${today.date}.`,
						positionLine(l.position),
						l.lectures.length > 0 ? `Lectures:\n${l.lectures.map((x) => lectureLine(x, names, l.files, l.position)).join("\n")}` : "Lectures: none yet.",
						...((notes) => (notes.length > 0 ? [`The learner's handwritten lecture notes (id · title · date):\n${notes.map((n) => `- [${n.id}] ${n.title} · ${dateWithWeekday(n.date)}`).join("\n")}`] : []))(port.notes?.() ?? []),
						l.skills.length > 0 ? `Skills (id :: name):\n${l.skills.map((s) => `- ${s.id} :: ${s.name}`).join("\n")}` : "The class has no approved skill map yet: no skill ids.",
					].join("\n\n"),
				);
			},
		} satisfies AgentTool<typeof listInput>;

		tools[LECTURE_SAVE_TOOL] = {
			name: LECTURE_SAVE_TOOL,
			label: LECTURE_SAVE_TOOL,
			description:
				"Add a lecture the learner tells you about, or change one (by id, or the one with the same number): \"lecture 9 got moved to Thursday\", \"lecture 4 was on eigenvalues\", which skills a lecture teaches. Write it at once, without asking to confirm. Refused when the date cannot be read or admits two dates: then ask, in one short question.",
			parameters: lectureSaveInput,
			execute: async (_id, input: Static<typeof lectureSaveInput>) => {
				let date: string | null | undefined;
				if (input.clearDate) date = null;
				else if (input.date !== undefined && input.date.trim() !== "") {
					const read = resolveDate(input.date, port);
					if ("refused" in read) return read.refused;
					date = read.date;
				}
				const all = lectures().lectures;
				let id = input.id;
				if (id !== undefined && !all.some((l) => l.id === id)) return refuse(`No lecture has the id "${id}". Call lectures_list for the ids.`);
				if (id === undefined && input.n !== undefined) {
					const same = all.filter((l) => l.n === input.n);
					if (same.length > 1) return refuse(`Ambiguous: ${same.length} lectures have number ${input.n} (${same.map((l) => `[${l.id}] ${l.title}`).join("; ")}). Nothing was saved. Ask the learner which one they mean.`);
					if (same.length === 1) id = same[0]!.id;
				}
				if (id === undefined && input.n === undefined && !input.title?.trim()) return refuse("To add a lecture give its number or title. To change one, give its id from lectures_list.");
				const fields: LectureSaveInput = {
					...(input.n !== undefined ? { n: input.n } : {}),
					...(input.title?.trim() ? { title: input.title } : {}),
					...(date !== undefined ? { date } : {}),
					...(input.topics !== undefined ? { topics: input.topics } : {}),
					...(input.skillIds !== undefined ? { skillIds: input.skillIds } : {}),
				};
				const out = saveLecture(id, fields);
				if (!out.ok) return refuse(`Not saved: ${out.error}.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof lectureSaveInput>;

		tools[LECTURE_REMOVE_TOOL] = {
			name: LECTURE_REMOVE_TOOL,
			label: LECTURE_REMOVE_TOOL,
			description: "Delete a lecture the learner says is cancelled or wrong, by its id from lectures_list (one read from the file names too: it stays removed). When two could be meant, ask first.",
			parameters: lectureRemoveInput,
			execute: async (_id, input: Static<typeof lectureRemoveInput>) => {
				const out = removeLecture(input.id);
				if (!out.ok) return refuse(`Not removed: ${out.error}. Call lectures_list for the ids.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof lectureRemoveInput>;

		tools[CLASS_POSITION_TOOL] = {
			name: CLASS_POSITION_TOOL,
			label: CLASS_POSITION_TOOL,
			description:
				"Record how far the CLASS has got (not the learner) when the learner says it: \"we're on lecture 9\" (lectureNumber), \"we covered chapter 6 today\" (coveredThrough, plus the lecture whose topics clearly hold it), \"the class is a week behind the syllabus\" (the lecture the dates put a week earlier, and a note). followSchedule goes back to the lecture dates. Write it at once.",
			parameters: positionInput,
			execute: async (_id, input: Static<typeof positionInput>) => {
				if (input.followSchedule) {
					const out = setPosition(null);
					if (!out.ok) return refuse(`Not changed: ${out.error}.`);
					return text(changeLine(out.change), { change: out.change });
				}
				let lectureId = input.lectureId;
				const all = lectures().lectures;
				if (lectureId !== undefined && !all.some((l) => l.id === lectureId)) return refuse(`No lecture has the id "${lectureId}". Call lectures_list for the ids.`);
				if (lectureId === undefined && input.lectureNumber !== undefined) {
					const same = all.filter((l) => l.n === input.lectureNumber);
					if (same.length === 0) return refuse(`No lecture has number ${input.lectureNumber}. Add it first with lecture_save (n ${input.lectureNumber}), or give what the class covered as coveredThrough.`);
					if (same.length > 1) return refuse(`Ambiguous: ${same.length} lectures have number ${input.lectureNumber}. Ask the learner which one they mean.`);
					lectureId = same[0]!.id;
				}
				if (!lectureId && !input.coveredThrough?.trim() && !input.note?.trim()) return refuse("Give the lecture (lectureId or lectureNumber), what the class covered (coveredThrough), or a note.");
				const out = setPosition({ ...(lectureId ? { lectureId } : {}), ...(input.coveredThrough ? { coveredThrough: input.coveredThrough } : {}), ...(input.note ? { note: input.note } : {}) });
				if (!out.ok) return refuse(`Not saved: ${out.error}.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof positionInput>;
	}

	if (setWeights && port.hasSkills()) {
		tools[SKILL_WEIGHTS_TOOL] = {
			name: SKILL_WEIGHTS_TOOL,
			label: SKILL_WEIGHTS_TOOL,
			description:
				"Set how much the class's exams use some skills, when the learner says so: \"the chain rule won't be on the exam\" (0), \"the final is mostly integration\" (3 for the integration skills). 0 never · 1 sometimes · 2 often · 3 nearly always; null clears one. Only the skills their words are about. It marks them as set by the learner (a later \"Weigh by exams\" keeps them).",
			parameters: weightsInput,
			execute: async (_id, input: Static<typeof weightsInput>) => {
				const edits: Record<string, number | null> = {};
				for (const w of input.weights) edits[w.skillId] = w.weight;
				const out = setWeights(edits);
				if (!out.ok) return refuse(`Not saved: ${out.error}. Call lectures_list or assessments_list for the skill ids.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof weightsInput>;
	}

	if (update) {
		tools[CLASS_UPDATE_TOOL] = {
			name: CLASS_UPDATE_TOOL,
			label: CLASS_UPDATE_TOOL,
			description:
				"Change one class setting when the learner asks: its title, its language (en or nb: what the next skill-map draft and new sessions are written in), its default pace (thorough, efficient or crash), its sidebar folder, what the class is mostly made of (material: reasoning, memorization or mixed: \"this class is mostly memorizing names\"), or its practice difficulty (short, medium, long or exam). One field per call.",
			parameters: updateInput,
			execute: async (_id, input: Static<typeof updateInput>) => {
				if (!(CLASS_FIELDS as readonly string[]).includes(input.field)) return refuse(`Not changed: "${input.field}" is not a class setting Short question can change (${CLASS_FIELDS.join(", ")}).`);
				const out = update(input.field as ClassField, input.value);
				if (!out.ok) return refuse(`Not changed: ${out.error}.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof updateInput>;
	}

	if (overview) {
		tools[CLASS_OVERVIEW_TOOL] = {
			name: CLASS_OVERVIEW_TOOL,
			label: CLASS_OVERVIEW_TOOL,
			description:
				"Read where the learner stands (the class page's \"Where you stand\"): where the class is, what the learner has learned of it, whether they are behind, each upcoming assessment's readiness, " +
				"every lecture's topics (got / shaky / not yet, with exam weight) and the sessions on it, and what to study next with the heaviest gaps. Read-only. " +
				"Use it for \"what should I know by now?\", \"am I ready for Friday?\", \"what have I covered in lecture 4?\" and \"what should I study for the midterm?\".",
			parameters: listInput,
			execute: async () => {
				const o = overview();
				const today = todayLine(port.now(), port.timeZone());
				const s = o.standing;
				if (!s) return text(`Today: ${today.weekday} ${today.date}.\n\nThe class has no approved skill map yet, so there is nothing to stand on: the learner drafts and approves it on the class page first.`);
				const titleOf = (id: string) => s.lectures.find((l) => l.id === id)?.title ?? id;
				const names = o.names;
				return text(
					[
						`Today: ${today.weekday} ${today.date}.`,
						positionLine(s.position),
						s.learnedThrough ? `The learner has learned what ${s.learnedThrough.label} cover${/^Lectures|–/.test(s.learnedThrough.label) ? "" : "s"}.` : s.lectures.some((l) => l.skillIds.length > 0) ? `The learner has not yet learned everything the first lecture with placed skills covers.` : "No skill is placed in a lecture yet, so what the learner has learned cannot be read against the lectures.",
						s.verdict === "behind"
							? `Behind: ${s.behind.length} skill${s.behind.length === 1 ? "" : "s"} from lectures the class has covered ${s.behind.length === 1 ? "is" : "are"} not learned: ${s.behind.map((id) => names[id] ?? id).join(", ")}.`
							: s.verdict === "on_track"
								? "On track: every skill placed in the lectures the class has covered is learned."
								: "On track or behind: unknown (the class position is unknown).",
						o.upcoming.length > 0 ? `Upcoming:\n${o.upcoming.map((r) => `- ${readinessLine(r, names, titleOf, port.now())}`).join("\n")}` : "Upcoming: no dated quiz or exam.",
						// Astra review, finding 8: with a study focus the page's action is its Continue (below); the gap stays a readiness fact
						s.start
							? o.studyFocus
								? `For readiness, the most urgent not-learned skill: ${names[s.start.gapId] ?? s.start.gapId}${s.start.skillId !== s.start.gapId ? ` (it builds on ${names[s.start.skillId] ?? s.start.skillId})` : ""}.`
								: `The most urgent gap: ${names[s.start.gapId] ?? s.start.gapId}${s.start.skillId !== s.start.gapId ? ` (start with ${names[s.start.skillId] ?? s.start.skillId}, which it builds on)` : ""}; the class page's Start begins it.`
							: "",
						s.unplaced > 0 ? `${s.unplaced} skill${s.unplaced === 1 ? " is" : "s are"} not placed in any lecture.` : "",
						lecturesBlock(o.lecturesProgress),
						focusBlock(o.studyFocus),
						o.linksStale ? "The skills' placement in the lectures is out of date (lectures, files or skills changed since it ran): the class page places them again when it is opened, so the lecture numbers above may be stale." : "",
					]
						.filter(Boolean)
						.join("\n\n"),
				);
			},
		} satisfies AgentTool<typeof listInput>;
	}

	// ─── review 1, finding 13 ──────────────────────────────────────────────
	const { retractSelfReport, notes, updateNote } = port;
	if (retractSelfReport && port.hasSkills()) {
		tools[SELF_REPORT_RETRACT_TOOL] = {
			name: SELF_REPORT_RETRACT_TOOL,
			label: SELF_REPORT_RETRACT_TOOL,
			description:
				"Take back what the learner said earlier about their grasp of some skills, in this chat or any other (\"actually I do get the chain rule now\", \"forget what I said about Laplace\"): their earlier self-report on those skills is removed. When they also say how well they know it now, record that with record_self_report after this.",
			parameters: retractInput,
			execute: async (_id, input: Static<typeof retractInput>) => {
				const out = retractSelfReport(input.skillIds);
				if (!out.ok) return refuse(`Nothing taken back: ${out.error}.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof retractInput>;
	}
	if (notes && updateNote && notes().length > 0) {
		tools[LECTURE_NOTE_UPDATE_TOOL] = {
			name: LECTURE_NOTE_UPDATE_TOOL,
			label: LECTURE_NOTE_UPDATE_TOOL,
			description:
				"Rename or redate one of the learner's handwritten lecture notes when they ask (\"call Tuesday's note 'Eigenvalues'\", \"that note was from Monday\"). Ids, titles and dates are in lectures_list. When two notes could be meant, ask which.",
			parameters: noteUpdateInput,
			execute: async (_id, input: Static<typeof noteUpdateInput>) => {
				const all = notes();
				if (!all.some((n) => n.id === input.noteId)) return refuse(`No lecture note has the id "${input.noteId}". The notes: ${all.map((n) => `[${n.id}] ${n.title} (${n.date})`).join("; ")}.`);
				let date: string | undefined;
				if (input.date !== undefined && input.date.trim() !== "") {
					const read = resolveDate(input.date, port);
					if ("refused" in read) return read.refused;
					date = read.date;
				}
				if (!input.title?.trim() && date === undefined) return refuse("Give the note's new title or its new date.");
				const out = updateNote(input.noteId, { ...(input.title?.trim() ? { title: input.title } : {}), ...(date ? { date } : {}) });
				if (!out.ok) return refuse(`Not changed: ${out.error}.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof noteUpdateInput>;
	}

	// ─── WP11: how the class is taught, and what is taught ─────────────────
	const { teachingNotes, saveTeachingNote, removeTeachingNote, setFocus, redraft } = port;
	if (teachingNotes && saveTeachingNote && removeTeachingNote) {
		tools[CLASS_NOTES_LIST_TOOL] = {
			name: CLASS_NOTES_LIST_TOOL,
			label: CLASS_NOTES_LIST_TOOL,
			description: "List the class's teaching notes (how the learner wants this class taught) with their ids. Call it before changing or removing one.",
			parameters: listInput,
			execute: async () => {
				const all = teachingNotes();
				return text(all.length > 0 ? `Teaching notes:\n${all.map((n) => `- [${n.id}] ${JSON.stringify(n.text)}${n.mode ? ` (${modeLabel(n.mode)})` : ""} · from ${n.source}`).join("\n")}` : "The class has no teaching notes yet.");
			},
		} satisfies AgentTool<typeof listInput>;
		tools[CLASS_NOTE_SAVE_TOOL] = {
			name: CLASS_NOTE_SAVE_TOOL,
			label: CLASS_NOTE_SAVE_TOOL,
			description:
				"Save how the learner wants THIS class taught, as one of its teaching notes (\"no analogies in this class\", \"give me the answer when I say I don't know\", \"more worked examples in lessons\"), or change one by id. Every later session of the class follows it over the learner's general profile; open sessions get it on their next turn. Write it in the learner's own words, short and specific. Not for one-off questions or facts about the class.",
			parameters: noteSaveInput,
			execute: async (_id, input: Static<typeof noteSaveInput>) => {
				if (input.id !== undefined && !teachingNotes().some((n) => n.id === input.id)) return refuse(`No teaching note has the id "${input.id}". Call class_notes_list for the ids.`);
				if (input.id === undefined && !input.text?.trim()) return refuse("Give the note's text.");
				const mode = input.mode === undefined ? undefined : input.mode === "all" ? null : (input.mode as TeachingNoteMode);
				const out = saveTeachingNote(input.id, { ...(input.text !== undefined ? { text: input.text } : {}), ...(mode !== undefined ? { mode } : {}) });
				if (!out.ok) return refuse(`Not saved: ${out.error}.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof noteSaveInput>;
		tools[CLASS_NOTE_REMOVE_TOOL] = {
			name: CLASS_NOTE_REMOVE_TOOL,
			label: CLASS_NOTE_REMOVE_TOOL,
			description: "Remove one of the class's teaching notes the learner takes back (\"forget the note about analogies\"), by its id from class_notes_list.",
			parameters: noteRemoveInput,
			execute: async (_id, input: Static<typeof noteRemoveInput>) => {
				const out = removeTeachingNote(input.id);
				if (!out.ok) return refuse(`Not removed: ${out.error}. Call class_notes_list for the ids.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof noteRemoveInput>;
	}
	if (setFocus && port.hasSkills()) {
		tools[SKILL_FOCUS_TOOL] = {
			name: SKILL_FOCUS_TOOL,
			label: SKILL_FOCUS_TOOL,
			description:
				"Change WHAT this class teaches, per skill, when the learner says so: focus (it comes first in Next up: \"start with integration\"), skip (never in Next up, lessons, practice or reviews of this class until un-skipped: \"skip the proofs, they're not on our exam\"), or normal (undo either). Skill ids from assessments_list or lectures_list. Skipping never marks a skill as known; what builds on it stays locked.",
			parameters: focusInput,
			execute: async (_id, input: Static<typeof focusInput>) => {
				const edits: Record<string, SkillFocusState | null> = {};
				for (const id of input.skillIds) edits[id] = input.state === "normal" ? null : (input.state as SkillFocusState);
				const out = setFocus(edits);
				if (!out.ok) return refuse(`Not changed: ${out.error}. Call assessments_list for the skill ids.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof focusInput>;
	}
	// ─── class redesign phase 1 (S5): how deep, and under what conditions ───
	const { setDepths, setConditions } = port;
	if (setDepths && port.hasSkills()) {
		tools[SKILL_DEPTH_TOOL] = {
			name: SKILL_DEPTH_TOOL,
			label: SKILL_DEPTH_TOOL,
			description:
				"Change how deep this class needs some skills, when the learner says so: recognize (\"I only need to recognize it\"), recall (state it from memory), apply (use it on problems) or derive (work it out or prove it: \"we must derive this one\"). For the class as a whole, or only for one assessment (\"only recognition for the quiz\": pass its assessmentId). Lessons, practice and checks go as deep as this says. depth \"default\" takes the learner's own setting off. Skill ids from assessments_list or lectures_list. Several skills with the same depth at once; a different depth is another call.",
			parameters: depthInput,
			execute: async (_id, input: Static<typeof depthInput>) => {
				const depth = input.depth === "default" ? null : (input.depth as Depth);
				const out = setDepths({ skillIds: input.skillIds, depth, ...(input.assessmentId ? { assessmentId: input.assessmentId } : {}), ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}) });
				if (!out.ok) return refuse(`Not changed: ${out.error}. Call assessments_list for the skill and assessment ids.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof depthInput>;
	}
	if (setConditions) {
		tools[ASSESSMENT_CONDITIONS_TOOL] = {
			name: ASSESSMENT_CONDITIONS_TOOL,
			label: ASSESSMENT_CONDITIONS_TOOL,
			description:
				"Change how a quiz or exam is sat, when the learner says so (\"the final is open response with a formula sheet\", \"the quiz is 30 minutes, multiple choice\", \"we get the formulas on the exam\"): what is allowed, the formulas given, the minutes, whether working must be shown, and the format mix (open response vs multiple choice). Practice and checks for it are asked in that format, and formulas given on the exam are never asked from memory. One assessment (assessmentId from assessments_list), or every exam of the class when you leave it out. Only the fields they said; the rest stay.",
			parameters: conditionsInput,
			execute: async (_id, input: Static<typeof conditionsInput>) => {
				if (input.clearAll === true) {
					const out = setConditions({ ...(input.assessmentId ? { assessmentId: input.assessmentId } : {}), edit: null });
					if (!out.ok) return refuse(`Not changed: ${out.error}. Call assessments_list for the assessment ids.`);
					return text(changeLine(out.change), { change: out.change });
				}
				const parsed = parseConditionsEdit({
					...(input.aids ? { aids: input.aids } : {}),
					...(input.givenFormulas ? { givenFormulas: input.givenFormulas } : {}),
					...(input.minutes !== undefined ? { minutes: input.minutes } : {}),
					...(input.showWork !== undefined ? { showWork: input.showWork } : {}),
					...(input.format ? { format: input.format } : {}),
					...Object.fromEntries((input.clear ?? []).filter((f) => (conditionsFields as readonly string[]).includes(f)).map((f) => [f, null])),
					...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
				});
				if (!parsed.ok) return refuse(`Not changed: ${parsed.error}.`);
				if (!hasConditionsEdit(parsed.edit)) return refuse("Say what changes: aids, given formulas, minutes, show work or the format mix.");
				const out = setConditions({ ...(input.assessmentId ? { assessmentId: input.assessmentId } : {}), edit: parsed.edit });
				if (!out.ok) return refuse(`Not changed: ${out.error}. Call assessments_list for the assessment ids.`);
				return text(changeLine(out.change), { change: out.change });
			},
		} satisfies AgentTool<typeof conditionsInput>;
	}
	if (redraft) {
		tools[SKILL_MAP_REDRAFT_TOOL] = {
			name: SKILL_MAP_REDRAFT_TOOL,
			label: SKILL_MAP_REDRAFT_TOOL,
			description:
				"When the learner wants a topic taught that the class's skill map does not have (\"I want to learn Fourier series too\"), or wants the map changed in another way they describe, start a re-draft of the skill map with their instruction. It runs in the background; the new map becomes the class's map as soon as it is ready (terms it leaves unassigned show on the class page under \"Skill map\"). Tell them that in one sentence. For a skill the map already has, use skill_focus_set instead.",
			parameters: redraftInput,
			execute: async (_id, input: Static<typeof redraftInput>) => {
				if (!input.instruction.trim()) return refuse("Give the learner's instruction: what they want taught.");
				const out = redraft(input.instruction.trim());
				if (!out.ok) return refuse(`Not started: ${out.error}.`);
				return text(changeLine(out.change), { started: true, change: out.change });
			},
		} satisfies AgentTool<typeof redraftInput>;
	}
	// S4: feedback on how the class is taught, mapped to every change it implies (and the global profile)
	if (port.feedback) tools[FEEDBACK_APPLY_TOOL] = feedbackApplyTool(port.feedback);

	return tools;
}
