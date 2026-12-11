import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { PATHS } from "../../config.ts";
import type {
	ChatCourseLink,
	ChatRecord,
	CourseDeletionImpact,
	LessonResult,
	RatingChange,
	CourseDraft,
	CourseMode,
	CourseRecord,
	CourseSkillView,
	CourseStandingView,
	CourseSummary,
	CourseView,
	GraphEdge,
	GraphSkillLayer,
	GraphSkillNode,
	MissedProblemView,
	Skill,
	TodayCourse,
} from "../core/contracts.ts";
import { UNTITLED_CLASS } from "../core/contracts.ts";
import { FOLDER_NAME_MAX, canonicalFolderName, normalizeFolderName, removeFolderChanges, renameFolderChanges } from "../core/course-folders.ts";
import {
	daysUntil,
	examInstant,
	examReviewScore,
	forecast,
	lessonsPerDay,
	lessonsToday,
	mergeModelWeights,
	orderNextUp,
	parseExamDate,
	parseWeightValue,
	priorities,
	sanitizeWeights,
	weightOf,
	type CoursePlan,
	type SkillWeights,
} from "../core/exam-plan.ts";
import { approveDraft, draftProblems, type DraftCheckContext } from "../core/course-draft.ts";
import {
	COURSE_MODE_LABEL,
	finishSummaryOf,
	isTopicWalk,
	walkRestarted,
	walkTopicByMessage,
	lessonFinishesOf,
	lessonNotesOf,
	walkProgressOf,
	courseFirstMessage,
	coursePromptSection,
	courseSessionTitle,
	newCourseContextMessage,
	type CourseSectionGrounding,
	type SessionLecture,
	type SessionSkill,
} from "../core/course-session.ts";
import { chainsForSelection, formatChainLine } from "../core/chains.ts";
import { getGraph } from "../core/graph.ts";
import {
	applySelfReports,
	courseProgressPercent,
	depthShown,
	foldSkills,
	inCourseEvidence,
	isKnown,
	needsReview,
	retrievability,
	partitionSkills,
	pickReviewSkills,
	retestSkills,
	REVIEW_SESSION_SIZE,
	reviewAt,
	skillEventsOf,
	understandingOf,
	type ActiveSelfReport,
	type SkillState,
	type SkillEvent,
	type SkillPartition,
} from "../core/mastery.ts";
import { DEFAULT_LESSON_LANGUAGE, type LessonLanguage } from "../core/language.ts";
import { materialBlock } from "../core/materials.ts";
import type { SkillDepths } from "../core/depth.ts";
import { concludedProblemsOf, missesForSession, openMisses, recentSolvedForSession, type ConcludedProblem, type MissedProblem } from "../core/missed-problems.ts";
import type { PlacementSkillInfo } from "../core/placement-frontier.ts";
import { classSessionPace, normalizePaceNote, type Pace } from "../core/pace.ts";
import { resolveRoleSpec } from "../core/settings-resolution.ts";
import { mergeSkillLines } from "../core/skills.ts";
import { piEngineForSpec } from "../agent/models.ts";
import { draftCourse } from "../agent/subagents/course-planner.ts";
import { weighCourse, type ExamWeigherInput, type WeighedCourse } from "../agent/subagents/exam-weigher.ts";
import { callUsage } from "../agent/subagents/extraction.ts";
import { materialTools } from "../agent/tools/materials.ts";
import { plannerGraphTools } from "../agent/tools/planner-graph.ts";
import { approveCoverage, carryForward, hasCoreEntries, pruneStaleSkills, readCourseCoverage } from "../core/coverage-items.ts";
import type { LessonVocabulary } from "../core/coverage-ledger.ts";
import type { LhMessage } from "../core/native-messages.ts";
import {
	abortCourseTermMapping,
	approvalProposal,
	carriedStamp,
	courseTermMapping,
	coverageGlossary,
	coverageView,
	draftUnassigned,
	leftAtApprovalReason,
	lessonCoverage,
	listedVocabularyFor,
	sessionVocabulary,
	startCourseTermMapping,
	type ConceptIdReader,
} from "./course-coverage.ts";
import { stampNewSession, titleFromPrompt } from "./chats.ts";
import { abortAssessmentFind, allSelfReports, learnerTimeZone, stampAfter, upcomingView } from "./assessments.ts";
import { assessmentCovers, assessmentScope, assessmentWhen, boundAssessments, countdownAssessment, courseAssessments, focusSkills, isTombstone, isUpcoming, LEGACY_ITEM_ID, liveSelfReports, nextAssessment, readAssessmentEntries, sortAssessments, targetDateFor, upsertEntry, type Assessment, type AssessmentEntry } from "../core/assessments.ts";
import { resolveConditions, resolveDepth, type Depth, type ExamConditions, type ResolvedConditions, type ResolvedDepth } from "../core/depth.ts";
import { sanitizeExamConditions, sanitizeSkillDepths, withJobConditions, withJobDepths } from "../core/depth-data.ts";
import { emit } from "../core/events.ts";
import { removeCourseLectureNotes } from "./lecture-notes.ts";
import { assessmentReadiness, classPositionOf, lectureToday, sanitizeClassPosition, standingGaps, startFor, startInOrder, whereYouStand, type LectureView, type StandingInput } from "../core/lectures.ts";
import {
	compactLecturesProgress,
	examModeOf,
	lecturePracticeTopics,
	lectureProgress,
	studyFocus,
	topicStatus,
	walkTopics,
	weightedPracticeOrder,
	weightTier,
	type LecturesProgressView,
	type StudyFocusView,
	type TopicInput,
	type TopicStatus,
	type WeightTier,
} from "../core/lecture-progress.ts";
import { lectureName } from "../core/lecture-prompts.ts";
import { abortLectureLinking, classLectures, lectureFiles, lectureLinking, maybeLinkLectures } from "./lectures.ts";
import { skillSourcesOf } from "../core/depth-prompts.ts";
import { listMaterials, materialsBeingRead, removeMaterial, waitForMaterials } from "./materials.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { classNotesBirth } from "./class-notes.ts";
import { focusedFirst, focusedReviewBatch, focusedSkills, sanitizeSkillFocus, skippedSkills, withoutSkipped } from "../core/skill-focus.ts";

/**
 * Courses — the service seam (fork addition, 2026-10-24; spec:
 * docs/courses.md). Routes (app/api/courses/*) delegate here.
 *
 *   - READS derive everything: skills merge from the ledger, boxes fold
 *     from every course practice session's concluded problems (a skill's
 *     box is global — practice in one course counts in every course that
 *     shares the skill), the route partitions from boxes + requires.
 *   - DRAFTING runs the course planner in the background (one run per
 *     course, through the shared background-LLM permits) and parks its
 *     output on the record for the owner to review.
 *   - APPROVAL is the skills ledger's ONLY writer.
 *   - SESSIONS start from a course with the course link stamped at birth
 *     and a context marker as message[0].
 */

type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

// ─── derived reads ───────────────────────────────────────────────────────────

/** Every skill in the graph (merged; dead proposition links dropped). */
function allSkills(nodeIds: ReadonlySet<string>): Map<string, Skill> {
	return new Map(mergeSkillLines(stores.skillStore.readSkillLines(), nodeIds).map((s) => [s.id, s]));
}

/** A skill's lesson note: the summary its newest finished lesson gave (core/course-session.ts finishSummaryOf). */
interface LessonNote {
	summary: string;
	at: number;
	chatId: string;
}

/** Derived course evidence for one chat file (never holds ChatRecord or messages). */
interface ChatCourseEvidence {
	readonly link: ChatCourseLink;
	readonly events: readonly SkillEvent[];
	readonly note: LessonNote | null;
	/** Lectures first (2026-12-11): each finished skill's note (a lecture walk leaves one per topic; a one-skill lesson,
	 *  `note` on its skills). */
	readonly notes: ReadonlyArray<{ readonly skillIds: readonly string[]; readonly note: LessonNote }>;
	readonly problems: readonly ConcludedProblem[];
	readonly concludeCalls: ReadonlyArray<{ readonly callId: string; readonly at: number }>;
}

interface EvidenceCacheEntry {
	readonly mtimeMs: number;
	readonly size: number;
	readonly ino: number;
	readonly evidence: ChatCourseEvidence | null;
}

interface EvidenceCacheState {
	entries: Map<string, EvidenceCacheEntry>;
	floor: number;
	ceiling: number;
	maxEntries: number;
}

/** Bump whenever `extractChatCourseEvidence` or `ChatCourseEvidence` changes so dev hot reloads never serve stale cached extractions. */
// 2: class redesign phase 1, events carry `depth`
// 3: lectures first, a lecture walk's per-topic finishes and notes
export const COURSE_EVIDENCE_CACHE_VERSION = 3;
export const COURSE_EVIDENCE_CACHE_KEY = Symbol.for(`lh.courseEvidenceCache.v${COURSE_EVIDENCE_CACHE_VERSION}`);
/** Minimum LRU capacity even for small data directories. */
export const COURSE_EVIDENCE_CACHE_FLOOR = 1_000;
/** Hard memory-minded ceiling (~2–5 KB/entry -> ~40–100 MB worst-case). */
export const COURSE_EVIDENCE_CACHE_CEILING = 20_000;
const EVIDENCE_CACHE_HEADROOM = 1.25;

function computeEvidenceCacheLimit(scannedCourseChats: number, floor: number, ceiling: number): number {
	const target = Math.max(floor, Math.ceil(scannedCourseChats * EVIDENCE_CACHE_HEADROOM));
	return Math.min(ceiling, Math.max(1, target));
}

function evictOverflow(state: EvidenceCacheState): void {
	while (state.entries.size > state.maxEntries) {
		const oldest = state.entries.keys().next().value;
		if (oldest === undefined) break;
		state.entries.delete(oldest);
	}
}

/** Process-shared bounded LRU cache across Next.js route bundles (same pattern as draftRuns/weighRuns). */
function evidenceCacheState(): EvidenceCacheState {
	const g = globalThis as Record<symbol, EvidenceCacheState | undefined>;
	g[COURSE_EVIDENCE_CACHE_KEY] ??= {
		entries: new Map(),
		floor: COURSE_EVIDENCE_CACHE_FLOOR,
		ceiling: COURSE_EVIDENCE_CACHE_CEILING,
		maxEntries: COURSE_EVIDENCE_CACHE_FLOOR,
	};
	return g[COURSE_EVIDENCE_CACHE_KEY];
}

/** Test/diagnostic seam: clear the per-chat course evidence cache. */
export function clearCourseEvidenceCache(): void {
	evidenceCacheState().entries.clear();
}

/** Test/diagnostic seam: current number of cached chat evidence entries. */
export function courseEvidenceCacheSize(): number {
	return evidenceCacheState().entries.size;
}

/** Test/diagnostic seam: active effective cache entry limit. */
export function courseEvidenceCacheLimit(): number {
	return evidenceCacheState().maxEntries;
}

/** Test/diagnostic seam: configure floor and ceiling bounds (restoring defaults when omitted). */
export function setCourseEvidenceCacheBounds(bounds?: { floor?: number; ceiling?: number }): void {
	const state = evidenceCacheState();
	const ceiling = Math.max(1, Math.floor(bounds?.ceiling ?? COURSE_EVIDENCE_CACHE_CEILING));
	const floor = Math.min(ceiling, Math.max(1, Math.floor(bounds?.floor ?? COURSE_EVIDENCE_CACHE_FLOOR)));
	state.ceiling = ceiling;
	state.floor = floor;
	state.maxEntries = Math.min(ceiling, Math.max(floor, state.maxEntries));
	evictOverflow(state);
}

/** Test/diagnostic seam: pin the hard ceiling (or restore default floor/ceiling when omitted). */
export function setCourseEvidenceCacheLimit(maxEntries?: number): void {
	const state = evidenceCacheState();
	if (maxEntries === undefined) {
		state.floor = COURSE_EVIDENCE_CACHE_FLOOR;
		state.ceiling = COURSE_EVIDENCE_CACHE_CEILING;
		state.maxEntries = COURSE_EVIDENCE_CACHE_FLOOR;
		evictOverflow(state);
		return;
	}
	const cap = Math.max(1, Math.floor(maxEntries));
	state.ceiling = cap;
	state.floor = Math.min(state.floor, cap);
	state.maxEntries = Math.min(state.maxEntries, cap);
	evictOverflow(state);
}

function chatEvidenceFile(id: string): string | null {
	if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
	return path.join(/* turbopackIgnore: true */ PATHS.chats, `${id}.json`);
}

function extractChatCourseEvidence(chat: ChatRecord | null): ChatCourseEvidence | null {
	const link = chat?.course;
	if (!chat || !link) return null;
	const events = skillEventsOf(chat.messages, link);
	const problems = link.mode === "practice" || link.mode === "review" || link.mode === "check" ? concludedProblemsOf(chat.messages, chat.id) : [];
	const rawNote = link.mode === "learn" ? finishSummaryOf(chat.messages) : null;
	const note = rawNote ? { summary: rawNote.summary, at: rawNote.at, chatId: chat.id } : null;
	const notes = link.mode === "learn" ? lessonNotesOf(chat.messages, link).map((n) => ({ skillIds: n.skillIds, note: { summary: n.summary, at: n.at, chatId: chat.id } })) : [];
	const concludeCalls: Array<{ callId: string; at: number }> = [];
	// an Ask conversation (2026-11-25) concludes nothing, whatever its transcript holds
	if (link.mode !== "learn" && link.mode !== "placement" && link.mode !== "ask") {
		const clean = new Set<string>();
		for (const m of chat.messages) {
			const r = m as { role?: string; toolCallId?: string; isError?: boolean };
			if (r.role === "toolResult" && !r.isError && r.toolCallId) clean.add(r.toolCallId);
		}
		for (const m of chat.messages) {
			if ((m as { role?: string }).role !== "assistant") continue;
			const at = (m as { timestamp: number }).timestamp;
			for (const block of (m as unknown as { content: Array<{ type: string; id?: string; name?: string }> }).content) {
				if (block.type !== "toolCall" || block.name !== "conclude" || !block.id || !clean.has(block.id)) continue;
				concludeCalls.push({ callId: block.id, at });
			}
		}
	}
	return { link, events, note, notes, problems, concludeCalls };
}

/** Read one chat's derived course evidence, reusing the cached extraction while the file's mtime, size, and inode match. */
function chatCourseEvidence(id: string): ChatCourseEvidence | null {
	const file = chatEvidenceFile(id);
	if (!file) return null;
	const state = evidenceCacheState();
	let st: fs.Stats;
	try {
		st = fs.statSync(/* turbopackIgnore: true */ file);
	} catch {
		state.entries.delete(file);
		// Fallback for non-filesystem chat stores in tests without caching.
		return extractChatCourseEvidence(stores.chatStore.getChat(id));
	}
	const hit = state.entries.get(file);
	if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino) {
		state.entries.delete(file);
		state.entries.set(file, hit);
		return hit.evidence;
	}
	const evidence = extractChatCourseEvidence(stores.chatStore.getChat(id));
	state.entries.delete(file);
	state.entries.set(file, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, evidence });
	evictOverflow(state);
	return evidence;
}

/** The course page's list of open misses: newest first, the skills that still exist in the course map, at most 20. */
function missedViews(open: readonly MissedProblem[], ctx: ReadContext): MissedProblemView[] {
	const out: MissedProblemView[] = [];
	for (const m of open) {
		const skills = m.skills.filter((id) => ctx.skills.has(id)).map((id) => ({ id, name: ctx.skills.get(id)!.name }));
		if (skills.length === 0) continue;
		out.push({ id: m.id, at: new Date(m.at).toISOString(), statement: m.statement, how: MISS_HOW[m.outcome] ?? "missed it", skills });
		if (out.length >= 20) break;
	}
	return out;
}

/** How a miss is put to the tutor. */
const MISS_HOW: Partial<Record<string, string>> = { surrendered: "gave up", movedOn: "moved on", taught: "was taught the answer", solvedWithHints: "needed hints" };

/** Every course session's skill evidence, by course, and each skill's lesson note, in one pass over the chats. */
function courseEvidence(): { byCourse: Map<string, SkillEvent[]>; notes: Map<string, LessonNote>; problems: Map<string, ConcludedProblem[]> } {
	const byCourse = new Map<string, SkillEvent[]>();
	const problems = new Map<string, ConcludedProblem[]>();
	const notes = new Map<string, LessonNote>();
	const presentFiles = new Set<string>();
	// an Ask conversation is never evidence: it is not opened, cached or counted
	const courseChats = stores.chatStore.listChats().filter((summary) => Boolean(summary.course) && summary.course?.mode !== "ask");
	const state = evidenceCacheState();
	// Size the LRU cap from the number of course chats in this scan (bounded by [floor, ceiling])
	// so scanning more chats than the floor never thrashes the cache.
	state.maxEntries = computeEvidenceCacheLimit(courseChats.length, state.floor, state.ceiling);
	for (const summary of courseChats) {
		const file = chatEvidenceFile(summary.id);
		if (file) presentFiles.add(file);
		const ev = chatCourseEvidence(summary.id);
		// an Ask conversation is never evidence: it does not even open an (empty) entry for its course
		if (!ev || ev.link.mode === "ask") continue;
		const { link, events, notes: chatNotes, problems: chatProblems } = ev;
		byCourse.set(link.courseId, [...(byCourse.get(link.courseId) ?? []), ...events]);
		if (link.mode === "practice" || link.mode === "review" || link.mode === "check") {
			problems.set(link.courseId, [...(problems.get(link.courseId) ?? []), ...chatProblems]);
		}
		if (link.mode !== "learn") continue;
		for (const { skillIds, note } of chatNotes) {
			for (const skillId of skillIds) {
				const held = notes.get(skillId);
				if (!held || held.at < note.at) notes.set(skillId, { ...note });
			}
		}
	}
	const chatsPrefix = PATHS.chats.endsWith(path.sep) ? PATHS.chats : `${PATHS.chats}${path.sep}`;
	for (const key of [...state.entries.keys()]) {
		if (key.startsWith(chatsPrefix) && !presentFiles.has(key)) {
			// Pruning deleted/non-course files keeps memory tight.
			state.entries.delete(key);
		}
	}
	evictOverflow(state);
	return { byCourse, notes, problems };
}

interface ReadContext {
	graph: ReturnType<typeof getGraph>;
	nodeIds: Set<string>;
	skills: Map<string, Skill>;
	/** A skill's memory state is global: evidence from every course counts. */
	skillStates: Map<string, SkillState>;
	byCourse: Map<string, SkillEvent[]>;
	/** Each skill's newest lesson note. */
	notes: Map<string, LessonNote>;
	/** Per course: its concluded practice, review and check problems (core/missed-problems.ts). */
	problems: Map<string, ConcludedProblem[]>;
	/** WP8: skills the learner said they do not get, not learned yet: first among their peers in Next up. */
	needsWork: Set<string>;
	/** WP8: each skill's self-report in force (core/mastery.ts applySelfReports). */
	selfReports: Map<string, ActiveSelfReport & { chatId?: string; courseId?: string }>;
	now: number;
	/** The learner's time zone (the request's X-LH-Time-Zone; absent: the machine's): every "today" of a class's plan and
	 *  standing is in it (WP9 review 1, finding 10). */
	timeZone?: string;
}

function readContext(): ReadContext {
	const graph = getGraph(stores.graphStore);
	const nodeIds = new Set(graph.nodes.map((n) => n.id));
	const skills = allSkills(nodeIds);
	const { byCourse, notes, problems } = courseEvidence();
	const events = [...byCourse.values()].flat();
	const folded = foldSkills(events, (id) => skills.get(id)?.requires ?? []);
	// WP8: what the learner said in a Short question conversation moves a skill a little; real evidence always wins
	const reports = allSelfReports(stores.courseStore.listCourses());
	const applied = applySelfReports(folded, reports.map((r) => ({ id: r.id, at: Date.parse(r.at), skillIds: r.skillIds, stance: r.stance })), events);
	const byReport = new Map(reports.map((r) => [r.id, r]));
	// review 1, finding 9: each report carries the class that holds it (a shared skill shows it in every class, and only
	// that class can remove it), and its chat only while that chat still exists (no dead "where" link)
	const liveChats = new Set(stores.chatStore.listChats().map((c) => c.id));
	const selfReports = new Map(
		[...applied.active].map(([id, a]) => {
			const r = byReport.get(a.id);
			return [id, { ...a, ...(r ? { courseId: r.courseId } : {}), ...(r?.chatId && liveChats.has(r.chatId) ? { chatId: r.chatId } : {}) }];
		}),
	);
	return { graph, nodeIds, skills, skillStates: applied.states, byCourse, notes, problems, needsWork: applied.needsWork, selfReports, now: Date.now() };
}

function checkContext(ctx = readContext()): DraftCheckContext {
	return { skills: ctx.skills, nodeIds: ctx.nodeIds };
}

type ChatSummaries = ReturnType<typeof stores.chatStore.listChats>;

/** Where a skill's Learn sessions put propositions: a chat → "all" (a one-skill lesson: everything it extracted is about
 *  its skill), or the set of that chat's messages that were about the skill (a lecture walk: core/course-session.ts
 *  walkTopicByMessage; Astra review, finding 3). */
type LearnSources = Map<string, Map<string, "all" | ReadonlySet<string>>>;

/** A skill's propositions: the planner's stored links ∪ every proposition extracted from a Learn session on the skill
 *  (derived, not stored). In a lecture walk only the propositions whose source turn was about THIS topic count; one
 *  whose topic cannot be told stays with the session and is linked to no walk topic. */
function skillPropositionIds(skill: Skill, ctx: ReadContext, learnChats: LearnSources): string[] {
	const ids = new Set(skill.restsOn);
	const chats = learnChats.get(skill.id);
	if (chats && chats.size > 0) {
		for (const node of ctx.graph.nodes) {
			if (node.provenance.some((pt) => ((src) => src === "all" || (src !== undefined && src.has(pt.messageId)))(chats.get(pt.chatId)))) ids.add(node.id);
		}
	}
	return [...ids].filter((id) => ctx.nodeIds.has(id));
}

/** skill id → the Learn sessions started on it (a walk: per topic, the messages about it). */
function learnChatsBySkill(chats: ChatSummaries = stores.chatStore.listChats()): LearnSources {
	const out: LearnSources = new Map();
	const add = (skillId: string, chatId: string, src: "all" | ReadonlySet<string>) => {
		if (!out.has(skillId)) out.set(skillId, new Map());
		out.get(skillId)!.set(chatId, src);
	};
	for (const chat of chats) {
		if (chat.course?.mode !== "learn") continue;
		if (isTopicWalk(chat.course)) {
			const byMessage = walkTopicByMessage(stores.chatStore.getChat(chat.id)?.messages ?? [], chat.course);
			for (const id of chat.course.skillIds) add(id, chat.id, new Set([...byMessage].filter(([, t]) => t === id).map(([m]) => m)));
			continue;
		}
		for (const id of chat.course.skillIds) add(id, chat.id, "all");
	}
	return out;
}

function partitionOf(course: CourseRecord, ctx: ReadContext): SkillPartition {
	const inCourse = inCourseEvidence(ctx.byCourse.get(course.id) ?? [], (id) => ctx.skills.get(id)?.requires ?? []);
	// WP8: a skill the learner reported on in THIS class is this class's (never "from another course")
	for (const r of liveSelfReports(course.selfReports)) for (const id of r.skillIds) if (ctx.selfReports.get(id)?.id === r.id) inCourse.add(id);
	// WP11: a skipped skill leaves every list a session, Next up, Today or a review picks from (core/skill-focus.ts)
	return withoutSkipped(partitionSkills(course.skills, ctx.skills, ctx.skillStates, ctx.now, inCourse, examTargetOf(course, ctx)), skippedSkills(course.skillFocus));
}

/** WP8: each skill's review is timed for the nearest upcoming assessment that covers it (core/assessments.ts targetDateFor;
 *  the old exam date covers every skill, as before). */
function examTargetOf(course: CourseRecord, ctx: ReadContext): (skillId: string) => number | undefined {
	const list = courseAssessments(course);
	return (id) => examInstant(targetDateFor(id, list, ctx.now, ctx.timeZone), ctx.now);
}

export function listCourseSummaries(): CourseSummary[] {
	const courses = stores.courseStore.listCourses().map(healOrphanDraft);
	if (courses.length === 0) return [];
	const ctx = readContext();
	return courses.map((course) => {
		const p = partitionOf(course, ctx);
		return {
			id: course.id,
			title: course.title,
			status: course.status,
			updatedAt: course.updatedAt,
			total: p.order.length,
			known: p.known.length,
			progress: courseProgressPercent(p.order.map((id) => {
				const state = p.states.get(id)?.state;
				return state ? understandingOf(state) : 0;
			})),
			needsReview: p.review.length,
			// WP8: the sidebar's days column counts down to the next assessment
			...((next) => (next ? { examDate: next.date } : {}))(countdownAssessment(courseAssessments(course), ctx.now)),
			...(course.folder ? { folder: course.folder } : {}),
		};
	});
}

/** The knowledge graph's skills layer (owner, 2026-10-25): every skill the
 *  learner holds (learned or known), its prerequisite arrows among the
 *  held skills, an arrow from each proposition it rests on (the course
 *  page's derivation), and one region per course. Undefined when nothing
 *  is held. */
export function graphSkillLayer(): GraphSkillLayer | undefined {
	const ctx = readContext();
	const courses = stores.courseStore.listCourses();
	const coursesOf = new Map<string, Array<{ id: string; title: string }>>();
	for (const course of courses) {
		for (const id of course.skills) coursesOf.set(id, [...(coursesOf.get(id) ?? []), { id: course.id, title: course.title }]);
	}
	const learnChats = learnChatsBySkill();
	const nodes: GraphSkillNode[] = [];
	for (const [id, state] of ctx.skillStates) {
		const skill = ctx.skills.get(id);
		if (!skill) continue;
		nodes.push({
			id,
			name: skill.name,
			statement: skill.statement,
			understanding: understandingOf(state),
			known: isKnown(state),
			needsReview: needsReview(state, ctx.now),
			courses: coursesOf.get(id) ?? [],
			propositions: skillPropositionIds(skill, ctx, learnChats),
		});
	}
	if (nodes.length === 0) return undefined;
	nodes.sort((a, b) => b.understanding - a.understanding || a.name.localeCompare(b.name));
	const held = new Set(nodes.map((n) => n.id));
	const edges: GraphEdge[] = [];
	for (const n of nodes) {
		for (const req of ctx.skills.get(n.id)!.requires) if (held.has(req)) edges.push({ from: req, to: n.id });
		for (const p of n.propositions) edges.push({ from: p, to: n.id });
	}
	const regions = courses
		.map((course) => ({ id: course.id, label: course.title, members: nodes.filter((n) => n.courses[0]?.id === course.id).map((n) => n.id) }))
		.filter((r) => r.members.length > 0);
	return { nodes, edges, regions };
}

/** The exam plan of a course (core/exam-plan.ts): priorities, the ordered Next up, the countdown, the forecast and today's
 *  lessons. `ids` are the course's skills in topological order. */
/** WP9: "Where you stand" (core/lectures.ts whereYouStand): the lecture timeline (stored, plus what the files name), the
 *  class's position, what the learner has learned of it, and the next assessment's readiness. Null before a skill map. */
// ─── depth and exam conditions (class redesign phase 1) ─────────────────────

/** The assessment a session works toward: the nearest upcoming dated one (today and later in `timeZone`, the learner's)
 *  whose MAPPED scope holds one of its skills; with none, an UNDATED one whose mapped scope holds one ("Final exam, date
 *  TBA": its depth overrides and conditions still apply; the first in list order). A past one, and one whose scope is not
 *  mapped, is nobody's target. Undefined when none. */
export function sessionTargetOf(course: CourseRecord, skillIds: readonly string[], now: number, timeZone?: string): Assessment | undefined {
	const covering = courseAssessments(course).filter((a) => skillIds.some((id) => assessmentCovers(a, id)));
	const dated = sortAssessments(covering.filter((a) => isUpcoming(a, now, timeZone)))[0];
	return dated ?? covering.find((a) => a.date === undefined);
}

/** Each skill's required depth for a session (core/depth.ts resolveDepth: a learner's override on the test wins, else the
 *  deeper of the test's override and the class depth), read against the test that covers it: the session's target when
 *  it covers the skill, else (with `at`) the skill's own nearest covering test (sessionTargetOf on the skill), so a
 *  session and the class page's topic status (neededDepthsOf) never disagree. Without `at`, a skill the target does
 *  not cover reads the class depth. */
export function sessionDepthsOf(course: CourseRecord, skillIds: readonly string[], target: Assessment | undefined, at?: { now: number; timeZone?: string }): Map<string, ResolvedDepth> {
	const overlay = { skillDepths: sanitizeSkillDepths(course.skillDepths), material: course.material };
	const testOf = (id: string): Assessment | undefined => (target && assessmentCovers(target, id) ? target : at ? sessionTargetOf(course, [id], at.now, at.timeZone) : undefined);
	return new Map(skillIds.map((id) => [id, resolveDepth(overlay, id, testOf(id))]));
}

/** Lectures first (depth ruling, 2026-12-11): the depth a topic NEEDS = resolveDepth against the nearest upcoming
 *  assessment that covers it (its own sessionTargetOf): the learner's override there wins, else the deeper of it and the
 *  class depth. What the timeline's status ("needs X · shown Y"), the Heaviest gaps, Continue and walks read, and the
 *  same rule a session teaches at (sessionDepthsOf). */
export function neededDepthsOf(course: CourseRecord, skillIds: readonly string[], now: number, timeZone?: string): Map<string, ResolvedDepth> {
	return sessionDepthsOf(course, skillIds, undefined, { now, timeZone });
}

/** A running session's required depth per skill, read NOW (the course record as it is at this moment): what its
 *  finish_lesson and problem results stamp, so a depth changed mid-session tags the evidence asked after it. Empty for
 *  the placement test (it measures at its own depths), Ask, or an unknown chat or class. */
export function liveSessionDepths(chatId: string): Record<string, Depth> {
	const link = stores.chatStore.getChat(chatId)?.course;
	if (!link || link.mode === "placement" || link.mode === "ask") return {};
	const course = stores.courseStore.getCourse(link.courseId);
	if (!course) return {};
	const now = Date.now();
	const timeZone = learnerTimeZone(chatId);
	const depths = sessionDepthsOf(course, link.skillIds, sessionTargetOf(course, link.skillIds, now, timeZone), { now, timeZone });
	return Object.fromEntries([...depths].map(([id, d]) => [id, d.depth]));
}

/** The conditions a session is told, resolved PER FIELD (core/depth.ts resolveConditions, CR1 review fix 7): the
 *  learner's own beats the exams', which beat an estimate, at either level; at one source the target's beats the
 *  class's. Undefined when neither level sets anything (a target's `null` is a clear: only the class's apply). */
export function sessionConditionsOf(course: CourseRecord, target: Assessment | undefined): ResolvedConditions | undefined {
	return resolveConditions(sanitizeExamConditions(course.examConditions), sanitizeExamConditions(target?.conditions));
}

/** The exam line a session's pace reads (CR1 review fix 12): the SAME target its depth and conditions come from, dated
 *  in the learner's time zone. An undated target sets no deadline. With no target at all, the nearest upcoming
 *  assessment whose scope may hold one of the session's skills (one listing it, or one not mapped yet, as the old exam
 *  date is), never an unrelated quiz. */
export function sessionExamLine(course: CourseRecord, skillIds: readonly string[], target: Assessment | undefined, now: number, timeZone?: string): string | undefined {
	if (target) return isUpcoming(target, now, timeZone) ? assessmentWhen(target, now, timeZone) : undefined;
	const mayHold = courseAssessments(course).filter((a) => assessmentScope(a).kind === "unmapped" || skillIds.some((id) => assessmentCovers(a, id)));
	return assessmentWhen(nextAssessment(mayHold, now, timeZone), now, timeZone);
}

/** Each skill's depthShown (core/mastery.ts) over every class's evidence: a skill is shared, and so is what it showed. */
function depthsShownOf(ctx: ReadContext): Map<string, Depth> {
	const bySkill = new Map<string, SkillEvent[]>();
	for (const events of ctx.byCourse.values()) {
		for (const e of events) {
			const list = bySkill.get(e.skillId);
			if (list) list.push(e);
			else bySkill.set(e.skillId, [e]);
		}
	}
	const out = new Map<string, Depth>();
	for (const [id, events] of bySkill) {
		const d = depthShown(events, id);
		if (d) out.set(id, d);
	}
	return out;
}

function standingOf(course: CourseRecord, p: SkillPartition, ctx: ReadContext): CourseStandingView | null {
	if (course.skills.length === 0) return null;
	const lectures = classLectures(course);
	const standing = whereYouStand({
		lectures,
		explicit: sanitizeClassPosition(course.classPosition),
		today: lectureToday(ctx.now, ctx.timeZone),
		skills: p.order.map((id) => ({ id, learned: p.states.get(id)?.learned ?? false, requires: ctx.skills.get(id)?.requires ?? [] })),
		startable: new Set(p.nextUp),
		next: nextAssessment(courseAssessments(course), ctx.now, ctx.timeZone),
	});
	const files: Record<string, string> = {};
	for (const m of stores.materialStore.list(course.id)) files[m.id] = m.name;
	return { ...standing, linking: lectureLinking(course.id), ...(course.lecturesLinkError ? { linkError: course.lecturesLinkError } : {}), files };
}

// ─── lectures first (2026-12-11, core/lecture-progress.ts) ──────────────────

/** A class's lecture timeline with per-topic progress, what to study next, and the per-skill reads sessions use. */
interface LectureFocus {
	lectures: LectureView[];
	progress: LecturesProgressView;
	focus: StudyFocusView;
	/** Each class skill's tier and status (absent: not a skill of the class). */
	tierOf: (id: string) => WeightTier;
	statusOf: (id: string) => TopicStatus | undefined;
	/** In exam mode: the test's scope holds the skill (its own scope, else its lectures'). False in lectures mode. */
	inExamScope: (id: string) => boolean;
	/** The earliest lecture that teaches the skill (its "mapped" lecture), when any. */
	lectureOfSkill: (id: string) => string | undefined;
}

/** The course view's session rows (newest first), with the lecture they are filed under and their skills. `chats`: one
 *  listChats read shared by the whole request (Astra review, finding 12). */
function courseSessionRows(courseId: string, chats: ChatSummaries = stores.chatStore.listChats()): CourseView["sessions"] {
	return chats
		.filter((c) => c.course?.courseId === courseId)
		.map((c) => ({
			id: c.id,
			title: c.title,
			mode: c.course!.mode,
			updatedAt: c.updatedAt,
			// listChats already folded this (sessionFinishOf over the record) while it had the
			// record open — re-reading the chat file here only to ask again cost a full parse.
			...(c.finished ? { finished: true } : {}),
			...(c.course!.lectureId ? { lectureId: c.course!.lectureId } : {}),
			...(c.course!.lectureWalk ? { lectureWalk: true } : {}),
			...(Array.isArray(c.course!.skillIds) && c.course!.skillIds.length > 0 ? { skillIds: [...c.course!.skillIds] } : {}),
		}));
}

/** THE class's lecture focus (core/lecture-progress.ts lectureProgress + studyFocus) from its partition and evidence. */
function lectureFocusOf(course: CourseRecord, p: SkillPartition, ctx: ReadContext, lectures: LectureView[] = classLectures(course), sessions?: CourseView["sessions"]): LectureFocus {
	const weights = sanitizeWeights(course.skillWeights);
	const classHasWeights = weights !== undefined;
	const skipped = skippedSkills(course.skillFocus);
	// builder call 2 as revised: what each topic needs is the deeper of the class's depth and its nearest covering test's
	const classDepths = neededDepthsOf(course, p.order, ctx.now, ctx.timeZone);
	const shown = depthsShownOf(ctx);
	const missed = new Set(openMisses(ctx.problems.get(course.id) ?? []).flatMap((m) => m.skills));
	const last = new Map<string, number>();
	for (const e of ctx.byCourse.get(course.id) ?? []) last.set(e.skillId, Math.max(last.get(e.skillId) ?? 0, e.at));
	const locked = new Set(p.locked);
	const topics: TopicInput[] = p.order
		.filter((id) => ctx.skills.has(id))
		.map((id) => {
			const s = p.states.get(id);
			const stance = ctx.selfReports.get(id)?.stance;
			return {
				id,
				name: ctx.skills.get(id)!.name,
				learned: s?.learned ?? false,
				needsReview: s?.needsReview ?? false,
				...(s?.fading ? { fading: true } : {}),
				...((d) => (d ? { depthShown: d } : {}))(shown.get(id)),
				...(stance ? { selfReport: stance } : {}),
				...(missed.has(id) ? { openMiss: true } : {}),
				...(weights?.[id] ? { weight: weights[id]!.w } : {}),
				...((d) => (d ? { depthNeeded: d.depth } : {}))(classDepths.get(id)),
				...(locked.has(id) ? { locked: true } : {}),
				...(skipped.has(id) ? { skipped: true } : {}),
				...(last.has(id) ? { lastStudied: new Date(last.get(id)!).toISOString() } : {}),
			};
		});
	const position = classPositionOf(lectures, sanitizeClassPosition(course.classPosition), lectureToday(ctx.now, ctx.timeZone));
	const progress = lectureProgress({ lectures, position, topics, classHasWeights, sessions: sessions ?? courseSessionRows(course.id) });
	const next = nextAssessment(courseAssessments(course), ctx.now, ctx.timeZone);
	const daysLeft = next ? daysUntil(next.date, ctx.now, ctx.timeZone) : undefined;
	// builder call 1 as revised: a test with no skills of its own covers its lectures (dated up to it, else those the class
	// has covered), exactly as Where you stand reads it (core/lectures.ts assessmentReadiness, basis "lectures")
	const coveredIds = new Set(progress.lectures.filter((l) => l.classCovered).map((l) => l.lectureId));
	const readiness = next && assessmentScope(next).kind === "unmapped" ? assessmentReadiness(next, lectures, lectures.filter((l) => coveredIds.has(l.id)), (id) => p.states.get(id)?.learned ?? false, p.order) : undefined;
	const lectureScope = readiness?.basis === "lectures" && readiness.needs ? readiness.needs : undefined;
	const exam = examModeOf(next, daysLeft, lectureScope);
	const focus = studyFocus({
		progress,
		...(next ? { next, daysLeft } : {}),
		...(lectureScope ? { lectureScope } : {}),
		classHasWeights,
		skills: p.order.map((id) => ({ id, learned: p.states.get(id)?.learned ?? false, requires: ctx.skills.get(id)?.requires ?? [] })),
		startable: new Set(p.nextUp),
	});
	const byId = new Map(topics.map((t) => [t.id, t]));
	return {
		lectures,
		progress,
		focus,
		tierOf: (id) => weightTier(weights?.[id]?.w, classHasWeights),
		statusOf: (id) => ((t) => (t ? topicStatus(t, t.depthNeeded) : undefined))(byId.get(id)),
		inExamScope: (id) => focus.mode === "exam" && exam !== null && "scope" in exam && (exam.scope === "all" || exam.scope.has(id)),
		lectureOfSkill: (id) => progress.lectures.find((l) => l.topics.some((t) => t.skillId === id))?.lectureId,
	};
}

/** The lecture a session is filed under, as its course section reads it (core/course-session.ts SessionLecture): its
 *  files with names, every topic with status and tier, the walk flag and, in a walk, the topics finished so far.
 *  Undefined when the lecture is gone (removed since the session started). */
function sessionLectureOf(course: CourseRecord, lf: LectureFocus, lectureId: string, walk: boolean, done?: readonly string[]): SessionLecture | undefined {
	const l = lf.progress.lectures.find((x) => x.lectureId === lectureId);
	if (!l) return undefined;
	const names = new Map(stores.materialStore.list(course.id).map((m) => [m.id, m.name]));
	return {
		id: l.lectureId,
		label: l.label,
		title: l.title,
		...(l.date ? { date: l.date } : {}),
		...(l.topicsText ? { topicsText: l.topicsText } : {}),
		files: l.materialIds.filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id)! })),
		topics: l.topics.filter((t) => !t.skipped).map((t) => ({ skillId: t.skillId, name: t.name, status: t.status, ...(t.tier !== "unweighed" ? { tier: t.tier } : {}) })),
		walk,
		...(walk && done ? { done: [...done] } : {}),
	};
}

/** A walk's lecture map when the lecture is gone from the class (Astra review, finding 4): from the persisted session,
 *  its title as the name, its topics in walk order (with the class's live status and tier when the class still has
 *  them), the finished ones, and no files (each topic's own SOURCES still reach the section). */
function goneWalkLecture(record: ChatRecord, link: ChatCourseLink, lf: LectureFocus | undefined, done: readonly string[], nameOf: (id: string) => string): SessionLecture {
	const finished = new Set(done);
	return {
		id: link.lectureId ?? record.id,
		label: record.title,
		title: record.title,
		files: [],
		topics: link.skillIds.map((id) => {
			const tier = lf?.tierOf(id);
			return { skillId: id, name: nameOf(id), status: finished.has(id) ? "got" : (lf?.statusOf(id) ?? "not_yet"), ...(tier && tier !== "unweighed" ? { tier } : {}) };
		}),
		walk: true,
		done: [...done],
		gone: true,
	};
}

/** Next up's steering (core/exam-plan.ts orderNextUp `steer`) from the lecture focus: exam mode = the test's gaps (and the
 *  startable prerequisites they start through) heaviest first, then lecture order; lectures mode = lecture order. A
 *  class with no linked lecture topics and no exam mode keeps the old order (undefined). */
function nextUpSteer(course: CourseRecord, p: SkillPartition, lf: LectureFocus, startInput: Pick<StandingInput, "skills" | "startable">): NonNullable<Parameters<typeof orderNextUp>[2]>["steer"] {
	const learned = (id: string) => p.states.get(id)?.learned ?? false;
	// Neon review of S1, finding 4: a skipped topic steers nothing, and pulls no prerequisite forward
	const skipped = skippedSkills(course.skillFocus);
	const lectureRank = new Map<string, number>();
	lf.progress.lectures.forEach((l, i) => l.topics.forEach((t) => (t.skipped || lectureRank.has(t.skillId) ? undefined : lectureRank.set(t.skillId, i))));
	// a startable prerequisite rides with the earliest gap it opens the way to
	for (const [g, r] of [...lectureRank]) {
		if (learned(g) || skipped.has(g)) continue;
		const s = startFor(g, startInput);
		if (s && s !== g) lectureRank.set(s, Math.min(lectureRank.get(s) ?? Number.MAX_SAFE_INTEGER, r));
	}
	if (lf.focus.mode === "exam") {
		const weights = sanitizeWeights(course.skillWeights);
		const scope = new Set<string>();
		const gapWeight = new Map<string, number>();
		for (const g of p.order) {
			if (learned(g) || skipped.has(g) || !lf.inExamScope(g)) continue;
			const w = weightOf(weights, g);
			for (const s of [g, startFor(g, startInput)]) {
				if (!s) continue;
				scope.add(s);
				gapWeight.set(s, Math.max(gapWeight.get(s) ?? 0, w));
			}
		}
		return { mode: "exam", lectureRank, scope, gapWeight };
	}
	return lf.progress.lectures.some((l) => l.topics.length > 0) ? { mode: "lectures", lectureRank } : undefined;
}

/** `sessions`: the class's session rows the lecture focus files (default: all of them, read now). Today passes only
 *  what its recommendation reads (the unfinished walks), not the class's history. */
function examPlanOf(course: CourseRecord, p: SkillPartition, ctx: ReadContext, sessions?: CourseView["sessions"]): { plan: CoursePlan; nextUp: string[]; notExamined: string[]; priority: Map<string, number>; standing: CourseStandingView | null; lectureFocus: LectureFocus } {
	const weights = sanitizeWeights(course.skillWeights);
	const priority = priorities(p.order, (id) => ctx.skills.get(id)?.requires ?? [], weights);
	// WP8: the next dated assessment's skills come first; a skill the learner said they do not get leads its peers
	const assessments = courseAssessments(course);
	// the countdown's assessment: the next one, or the latest passed one when nothing dated is coming ("passed")
	const next = countdownAssessment(assessments, ctx.now, ctx.timeZone);
	// WP9: the gaps lead: (1) what the next assessment needs (its skills, else its lectures' skills), (2) what the class
	// has covered; then the old order. With no lectures this is exactly WP8's focus and nothing covered.
	const standing = standingOf(course, p, ctx);
	// review 1, finding 11: a locked gap's startable prerequisite rides with its gap, and the card's Start is the first gap
	// of this same order (so it is Today's first lesson, never a skill Next up leaves out)
	const startInput = { skills: p.order.map((id) => ({ id, learned: p.states.get(id)?.learned ?? false, requires: ctx.skills.get(id)?.requires ?? [] })), startable: new Set(p.nextUp) };
	const gaps = standingGaps(standing, startInput);
	const focus = standing?.next?.needs ? gaps.needs : focusSkills(assessments, ctx.now, ctx.timeZone);
	// lectures first (2026-12-11): lecture order, or the test's heaviest gaps first within EXAM_MODE_DAYS of it
	const lectureFocus = lectureFocusOf(course, p, ctx, standing?.lectures ?? classLectures(course), sessions);
	const steer = nextUpSteer(course, p, lectureFocus, startInput);
	const ordered = orderNextUp(p.nextUp, priority, { focus, needsWork: ctx.needsWork, covered: gaps.covered, ...(steer ? { steer } : {}) });
	// WP11: the skills the learner asked to focus on go first
	const focused = focusedSkills(course.skillFocus);
	// (a focused skill the exams never use comes back from "not examined": the learner asked for it)
	const nextUp = focusedFirst([...ordered.nextUp, ...ordered.notExamined.filter((id) => focused.has(id))], focused);
	const notExamined = ordered.notExamined.filter((id) => !focused.has(id));
	if (standing) standing.start = startInOrder(standing, nextUp, startInput);
	// the skills left: the next assessment's own when it maps some, else every examined one
	const skillsLeft = focus.size > 0
		? p.order.filter((id) => focus.has(id) && !(p.states.get(id)?.learned ?? false)).length
		: nextUp.length + p.locked.filter((id) => (priority.get(id) ?? 1) > 0).length;
	const events = ctx.byCourse.get(course.id) ?? [];
	const finishes = events.filter((e) => e.outcome === "finished").map((e) => e.at);
	const firstActivity = events.length > 0 ? Math.min(...events.map((e) => e.at)) : undefined;
	const daysLeft = next ? daysUntil(next.date, ctx.now, ctx.timeZone) : undefined;
	const f = daysLeft === undefined ? undefined : forecast({ skillsLeft, daysLeft, pacePerDay: lessonsPerDay(finishes, ctx.now, firstActivity) });
	const lessons = nextUp.slice(0, lessonsToday(f ? f.neededPerDay : null, nextUp.length));
	// review 1, finding 12: what the fading skills fade before. Each is timed for its own nearest assessment; only when
	// every one of them is timed for the next one does the page name it
	const target = examTargetOf(course, ctx);
	const upcomingNext = next && daysUntil(next.date, ctx.now, ctx.timeZone) >= 0 ? next : undefined;
	const allForNext = upcomingNext !== undefined && p.fading.length > 0 && p.fading.every((id) => target(id) === examInstant(upcomingNext.date, ctx.now));
	const reviewFadingBefore = p.fading.length === 0 ? undefined : allForNext ? (upcomingNext.legacy ? "the exam" : upcomingNext.title) : "upcoming tests";
	const plan: CoursePlan = {
		...(next ? { examDate: next.date, next: { id: next.id, kind: next.kind, title: next.title, date: next.date, topics: next.topics, skillIds: next.skillIds, ...(next.legacy ? { legacy: true as const } : {}) } } : {}),
		...(daysLeft !== undefined ? { daysLeft } : {}),
		skillsLeft,
		...(f ? { forecast: f } : {}),
		reviewDue: p.review.length,
		reviewFading: p.fading.length,
		...(reviewFadingBefore ? { reviewFadingBefore } : {}),
		retestCount: p.order.some((id) => p.states.get(id)?.learned) ? retestSkills(p).length : 0,
		reviewBatch: Math.min(p.review.length, REVIEW_SESSION_SIZE),
		lessons,
	};
	return { plan, nextUp, notExamined, priority, standing, lectureFocus };
}

/** The review pick's ranking for a course with an upcoming exam (core/exam-plan.ts examReviewScore); undefined without one,
 *  which leaves the pick exactly as it was (the lowest understanding first). */
function examReviewScoreOf(course: CourseRecord, p: SkillPartition, ctx: ReadContext): ((id: string) => number) | undefined {
	const target = examTargetOf(course, ctx);
	if (!p.order.some((id) => target(id) !== undefined)) return undefined;
	const priority = priorities(p.order, (id) => ctx.skills.get(id)?.requires ?? [], sanitizeWeights(course.skillWeights));
	return (id) => {
		const state = p.states.get(id)?.state;
		const examAt = target(id);
		return state && examAt !== undefined ? examReviewScore(priority.get(id) ?? 1, course.pastExams, retrievability(state, examAt)) : 0;
	};
}

/** Every unfinished lecture walk among the chat summaries, as a session row of its class (what Continue resumes). */
function resumableWalkRows(chats: ChatSummaries): Array<{ courseId: string; row: CourseView["sessions"][number] }> {
	return chats
		.filter((c) => c.course?.lectureWalk === true && c.course.mode === "learn" && !c.finished)
		.map((c) => ({
			courseId: c.course!.courseId,
			row: { id: c.id, title: c.title, mode: c.course!.mode, updatedAt: c.updatedAt, ...(c.course!.lectureId ? { lectureId: c.course!.lectureId } : {}), lectureWalk: true, ...(Array.isArray(c.course!.skillIds) ? { skillIds: [...c.course!.skillIds] } : {}) },
		}))
		.sort((a, b) => (a.row.updatedAt < b.row.updatedAt ? 1 : a.row.updatedAt > b.row.updatedAt ? -1 : 0));
}

/** Today's form of a class's Continue (core/lecture-progress.ts StudyFocusView.continue): the same words and action. */
function todayFocusOf(f: StudyFocusView): TodayCourse["focus"] {
	const c = f.continue;
	if (!c?.text || !c.action) return undefined;
	if (c.kind === "lecture") return { text: c.text, action: c.action, lectureId: c.lectureId, ...(c.chatId ? { chatId: c.chatId } : {}) };
	return { text: c.text, action: c.action, skillId: c.skillId, ...(c.lectureId ? { lectureId: c.lectureId } : {}), ...(c.tier ? { tier: c.tier } : {}) };
}

/** The sidebar's Today list (GET /api/today, owner 2026-11-13): per active course with something to do, the reviews
 *  that are due and the lessons to take today. Courses with the soonest exam first, then the rest by recent use. */
export function todayCourses(timeZone?: string): TodayCourse[] {
	const courses = stores.courseStore.listCourses().filter((c) => c.status === "active" && c.skills.length > 0);
	if (courses.length === 0) return [];
	const ctx: ReadContext = { ...readContext(), ...(timeZone ? { timeZone } : {}) };
	// Astra review, finding 12: one chat-summary read for every class, and only what the recommendation reads (an
	// unfinished walk is what Continue resumes); the class's history is not filed here
	const walksByCourse = new Map<string, CourseView["sessions"]>();
	for (const row of resumableWalkRows(stores.chatStore.listChats())) {
		const list = walksByCourse.get(row.courseId);
		if (list) list.push(row.row);
		else walksByCourse.set(row.courseId, [row.row]);
	}
	const out: Array<TodayCourse & { updatedAt: string }> = [];
	for (const course of courses) {
		const p = partitionOf(course, ctx);
		const { plan, lectureFocus } = examPlanOf(course, p, ctx, walksByCourse.get(course.id) ?? []);
		// Astra review, findings 2, 8: the class's ONE recommendation (the class page's Continue), then the next new topics
		const focus = todayFocusOf(lectureFocus.focus);
		const lessons = plan.lessons.filter((id) => !(focus?.skillId === id && focus.action !== "practice"));
		if (plan.reviewDue === 0 && lessons.length === 0 && !focus) continue;
		const weights = sanitizeWeights(course.skillWeights);
		out.push({
			courseId: course.id,
			title: course.title,
			...(plan.examDate ? { examDate: plan.examDate } : {}),
			...(plan.daysLeft !== undefined ? { daysLeft: plan.daysLeft } : {}),
			// UI round 8: the countdown names its assessment ("Quiz 3"); the old single exam date stays "the exam"
			...(plan.next && !plan.next.legacy ? { examTitle: plan.next.title } : {}),
			reviewDue: plan.reviewDue,
			reviewBatch: plan.reviewBatch,
			...(focus ? { focus } : {}),
			// Astra review, finding 9: the resolved tier rides along, so an unweighed class's default and a real Light differ
			lessons: lessons.map((id) => ({ skillId: id, name: ctx.skills.get(id)?.name ?? id, weight: weightOf(weights, id), tier: lectureFocus.tierOf(id), ...((l) => (l ? { lectureId: l } : {}))(lectureFocus.lectureOfSkill(id)) })),
			updatedAt: course.updatedAt,
		});
	}
	const upcoming = (c: TodayCourse): boolean => c.daysLeft !== undefined && c.daysLeft >= 0;
	out.sort((a, b) => {
		if (upcoming(a) !== upcoming(b)) return upcoming(a) ? -1 : 1;
		if (upcoming(a) && upcoming(b)) return (a.daysLeft ?? 0) - (b.daysLeft ?? 0);
		return b.updatedAt.localeCompare(a.updatedAt);
	});
	return out.map(({ updatedAt: _updatedAt, ...rest }) => rest);
}

/** How a class is read: `timeZone` the learner's (the page's X-LH-Time-Zone, the chat's), for every "today" (WP9 review
 *  1, finding 10); `readOnly` for Short question's class_overview: no write and no job start, not even the page's own
 *  (placing the skills, settling an interrupted draft): finding 5. */
export interface CourseReadOptions {
	timeZone?: string;
	readOnly?: boolean;
}

export function courseView(courseId: string, opts: CourseReadOptions = {}): CourseView | null {
	// WP9: a lecture or a file added (here or by sync) places the skills again, in the background (before the read, so a
	// run that settles at once shows). The page's read only.
	if (!opts.readOnly) maybeLinkLectures(courseId);
	const found = stores.courseStore.getCourse(courseId);
	if (!found) return null;
	// class redesign phase 1: a class still holding a pending draft activates it on this open
	const opened = opts.readOnly ? found : ((healed) => (healed.draft ? (autoActivateDraft(courseId) ?? healed) : healed))(healOrphanDraft(found));
	// after the activation, so a map activated on this open is read by "Read exams" too; the record read after it, so a
	// run it starts (which clears the last weightsError) shows as it is (CR1 S2 review, finding 8)
	if (!opts.readOnly) maybeWeighCourse(courseId);
	const course = opts.readOnly ? opened : (stores.courseStore.getCourse(courseId) ?? opened);
	const ctx: ReadContext = { ...readContext(), ...(opts.timeZone ? { timeZone: opts.timeZone } : {}) };
	const p = partitionOf(course, ctx);
	// Astra review, finding 12: one chat-summary read for the session rows, the propositions' sessions and the titles
	const chats = stores.chatStore.listChats();
	const learnChats = learnChatsBySkill(chats);
	const titles = new Map(chats.map((c) => [c.id, c.title]));
	const nodes = new Map(ctx.graph.nodes.map((n) => [n.id, n]));
	const sessions = courseSessionRows(courseId, chats);
	const exam = examPlanOf(course, p, ctx, sessions);
	const weights = sanitizeWeights(course.skillWeights);
	// class redesign phase 1: the class layer of each skill's depth (the pill), and what clean answers have shown
	const classDepths = sessionDepthsOf(course, p.order, undefined);
	const shown = depthsShownOf(ctx);
	const skills: CourseSkillView[] = p.order.map((id) => {
		const skill = ctx.skills.get(id)!;
		const s = p.states.get(id)!;
		return {
			id,
			name: skill.name,
			statement: skill.statement,
			requires: skill.requires.filter((r) => ctx.skills.has(r)),
			understanding: s.state ? understandingOf(s.state) : 0,
			learned: s.learned,
			known: s.known,
			needsReview: s.needsReview,
			reviewAt: s.state ? new Date(reviewAt(s.state)).toISOString() : null,
			stability: s.state ? s.state.stability : null,
			lastReview: s.state ? new Date(s.state.lastReview).toISOString() : null,
			missing: s.missing,
			...(ctx.notes.get(id) ? { lessonNote: { summary: ctx.notes.get(id)!.summary, at: new Date(ctx.notes.get(id)!.at).toISOString(), chatId: ctx.notes.get(id)!.chatId } } : {}),
			// WP8: what the learner said about it, while no real evidence has overridden it
			...((r) => (r ? { selfReport: { id: r.id, stance: r.stance, at: new Date(r.at).toISOString(), ...(r.chatId ? { chatId: r.chatId } : {}), ...(r.courseId ? { courseId: r.courseId } : {}) } } : {}))(ctx.selfReports.get(id)),
			weight: weightOf(weights, id),
			// WP11: the learner asked to focus on it, or to skip it
			...((f) => (f ? { focus: f.state } : {}))(sanitizeSkillFocus(course.skillFocus)[id]),
			...((d) => (d ? { depth: d } : {}))(classDepths.get(id)),
			...((d) => (d ? { depthShown: d } : {}))(shown.get(id)),
			...(weights?.[id] ? { weightBy: weights[id]!.by } : {}),
			...(weights?.[id]?.reason ? { weightReason: weights[id]!.reason } : {}),
			priority: exam.priority.get(id) ?? weightOf(weights, id),
			propositions: skillPropositionIds(skill, ctx, learnChats).map((nid) => {
				const node = nodes.get(nid)!;
				const sessions = [...new Set(node.provenance.map((pt) => pt.chatId))]
					.filter((cid) => titles.has(cid))
					.map((cid) => ({ id: cid, title: titles.get(cid)! }));
				return { id: nid, name: node.name, statement: node.statement, sessions };
			}),
		};
	});
	const reused: CourseView["reused"] = {};
	for (const d of course.draft?.skills ?? []) {
		const existing = d.reuse ? ctx.skills.get(d.reuse) : undefined;
		if (existing) reused[existing.id] = { name: existing.name, statement: existing.statement };
	}
	return {
		course,
		skills,
		review: p.review,
		reviewBatch: Math.min(p.review.length, REVIEW_SESSION_SIZE),
		nextUp: exam.nextUp,
		notExamined: exam.notExamined,
		plan: exam.plan,
		learning: p.learning,
		locked: p.locked,
		known: p.known,
		contextCheck: p.contextCheck,
		missed: missedViews(openMisses(ctx.problems.get(courseId) ?? []), ctx),
		sessions,
		reused,
		// vocabulary coverage (WP5): absent when the class has no indexed core term and no mapping
		...((v) => (v ? { coverage: v } : {}))(coverageView(course, courseLanguage(course), courseTermMapping(courseId))),
		// WP8: the Upcoming list (the old exam date included as "Exam")
		upcoming: upcomingView(course, ctx.now, ctx.timeZone),
		// WP9: the lectures, the class's position and where the learner stands
		...(exam.standing ? { standing: exam.standing } : {}),
		// lectures first (2026-12-11): the timeline with per-topic progress and sessions, and what to study next
		// (each lecture's sessions as ids into `sessions`, sent once: Astra review, finding 12)
		...(exam.lectureFocus.progress.lectures.length > 0 ? { lecturesProgress: compactLecturesProgress(exam.lectureFocus.progress) } : {}),
		...(course.skills.length > 0 ? { studyFocus: exam.lectureFocus.focus } : {}),
	};
}

// ─── create / rename / delete ────────────────────────────────────────────────

/** A course's language: its own stamp, else the CURRENT default language (a course made before
 *  languages has none) — unlike a lesson, whose missing stamp means English. */
export function courseLanguage(course: CourseRecord): LessonLanguage {
	return course.language ?? stores.settingsStore.readSettings()?.general?.language ?? DEFAULT_LESSON_LANGUAGE;
}

/** A new course, stamped with the default language (fork addition, 2026-11-02). */
export function createCourse(title: string): CourseRecord {
	const created = stores.courseStore.createCourse(title);
	return stores.courseStore.updateCourse(created.id, { language: courseLanguage(created) }) ?? created;
}

/** Set a course's language: read by its next draft and stamped on the sessions started from it. */
export function setCourseLanguage(courseId: string, language: LessonLanguage): CourseRecord | null {
	return stores.courseStore.updateCourse(courseId, { language });
}

/** The rename's title, checked as the class page's PATCH checks it (shared with Short question's class_update: WP9 review
 *  1, finding 14): a non-empty string, kept whole. */
export function parseTitleField(raw: unknown): { ok: true; title: string } | { ok: false; error: string } {
	return typeof raw === "string" && raw.trim() !== "" ? { ok: true, title: raw } : { ok: false, error: "title must be a non-empty string" };
}

export function renameCourse(courseId: string, title: string): CourseRecord | null {
	return stores.courseStore.updateCourse(courseId, { title: title.trim() || UNTITLED_CLASS });
}

/** Set or clear (undefined) a course's default pace (fork addition, 2026-11-09 — core/pace.ts). Cleared = the global default. */
export function setCoursePace(courseId: string, pace: Pace | undefined): CourseRecord | null {
	return stores.courseStore.updateCourse(courseId, { pace });
}

/** Parse the PATCH body's `folder`: a valid name, or null (or blank text) to take the course out of its folder. */
export function parseFolderField(raw: unknown): { ok: true; folder: string | undefined } | { ok: false; error: string } {
	if (raw === null || (typeof raw === "string" && raw.trim() === "")) return { ok: true, folder: undefined };
	const name = normalizeFolderName(raw);
	return name ? { ok: true, folder: name } : { ok: false, error: `folder must be 1 to ${FOLDER_NAME_MAX} characters, or null` };
}

/** Put a course in a folder, or take it out (undefined). The name takes the spelling an existing folder already has
 *  (core/course-folders.ts), so two devices never make two folders of "2026 Høst" and "2026 høst". */
export function setCourseFolder(courseId: string, folder: string | undefined): CourseRecord | null {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return null;
	const named = folder === undefined ? undefined : canonicalFolderName(folder, stores.courseStore.listCourses().flatMap((c) => (c.folder ? [c.folder] : [])));
	return stores.courseStore.updateCourse(courseId, { folder: named });
}

/** Rename a folder (every course in it moves, merging into a folder of the new name) or remove it (its courses leave it;
 *  none is deleted). Returns how many courses changed. */
export function changeCourseFolders(action: { action: "rename"; from: string; to: string } | { action: "remove"; name: string }): Result<{ changed: number }> {
	const courses = stores.courseStore.listCourses();
	const changes = action.action === "rename" ? renameFolderChanges(courses, action.from, action.to) : removeFolderChanges(courses, action.name);
	if (changes === null) return { ok: false, status: 400, error: `a folder name is 1 to ${FOLDER_NAME_MAX} characters` };
	for (const change of changes) stores.courseStore.updateCourse(change.id, { folder: change.folder });
	return { ok: true, value: { changed: changes.length } };
}

/** Parse the PATCH body's `examDate`: a real calendar date, or null to clear it. */
export function parseExamDateField(raw: unknown): { ok: true; date: string | undefined } | { ok: false; error: string } {
	if (raw === null || raw === "") return { ok: true, date: undefined };
	const date = parseExamDate(raw);
	return date ? { ok: true, date } : { ok: false, error: "examDate must be a date like 2026-12-12, or null" };
}

/** Set or clear a course's exam date (fork addition, 2026-11-13 — core/exam-plan.ts). */
export function setCourseExamDate(courseId: string, examDate: string | undefined): CourseRecord | null {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return null;
	// The old exam date's item (LEGACY_ITEM_ID) is absent or deleted: a fresh tombstone stamp, so a chat card that removed
	// it earlier no longer reads as current once this date is cleared again (WP8 re-check 1, N2).
	const entries = readAssessmentEntries(course.assessments);
	const held = entries.find((e) => e.id === LEGACY_ITEM_ID);
	if (held && !isTombstone(held)) return stores.courseStore.updateCourse(courseId, { examDate });
	const stamp = new Date(Math.max(Date.now(), held ? Date.parse(held.updatedAt) + 1 : 0)).toISOString();
	const assessments = boundAssessments(upsertEntry<AssessmentEntry>(entries, { id: LEGACY_ITEM_ID, deleted: true, updatedAt: stamp }));
	return stores.courseStore.updateCourse(courseId, { examDate, assessments });
}

/** Parse the PATCH body's `weights`: { skillId: 0-3 | null }, null clearing a skill's entry. */
export function parseWeightsField(raw: unknown): { ok: true; weights: Record<string, number | null> } | { ok: false; error: string } {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, error: "weights must be an object of skill id to 0-3 or null" };
	const out: Record<string, number | null> = {};
	for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
		if (value === null) out[id] = null;
		else if (parseWeightValue(value) !== null) out[id] = value as number;
		else return { ok: false, error: `the weight of ${id} must be 0, 1, 2, 3 or null` };
	}
	return { ok: true, weights: out };
}

/** The learner sets (or clears) skills' exam weights by hand; a hand edit survives a re-weigh. Only the course's own skills. */
export function setCourseSkillWeights(courseId: string, edits: Record<string, number | null>): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	const own = new Set(course.skills);
	const stranger = Object.keys(edits).find((id) => !own.has(id));
	if (stranger) return { ok: false, status: 400, error: `${stranger} is not a skill of this course` };
	const next: SkillWeights = { ...(sanitizeWeights(course.skillWeights) ?? {}) };
	for (const [id, value] of Object.entries(edits)) {
		if (value === null) delete next[id];
		else next[id] = { w: parseWeightValue(value)!, by: "learner" };
	}
	const updated = stores.courseStore.updateCourse(courseId, { skillWeights: Object.keys(next).length > 0 ? next : undefined })!;
	return { ok: true, value: updated };
}

/** Set or clear a course's time note (fork addition, 2026-11-01 — core/pace.ts). Blank clears it. */
export function setCourseNote(courseId: string, note: string | undefined): CourseRecord | null {
	return stores.courseStore.updateCourse(courseId, { note: normalizePaceNote(note) });
}

/** Delete a course: its record and its material. Its skills stay in the
 *  graph (shared, with their history); its sessions stay, unlabelled. */
export function deleteCourse(courseId: string): boolean {
	if (!stores.courseStore.getCourse(courseId)) return false;
	draftRuns().get(courseId)?.abort();
	weighRuns().get(courseId)?.abort();
	abortCourseTermMapping(courseId);
	abortAssessmentFind(courseId);
	abortLectureLinking(courseId);
	for (const m of stores.materialStore.list(courseId)) removeMaterial(courseId, m.id);
	stores.materialStore.removeAll(courseId);
	removeCourseLectureNotes(courseId);
	return stores.courseStore.deleteCourse(courseId);
}

// ─── drafting ────────────────────────────────────────────────────────────────

const RUNS_KEY = Symbol.for("lh.courseDraftRuns");
function draftRuns(): Map<string, AbortController> {
	const g = globalThis as Record<symbol, Map<string, AbortController> | undefined>;
	g[RUNS_KEY] ??= new Map();
	return g[RUNS_KEY];
}

/** WP11 review 1, finding 11: which Short question re-draft request a running draft belongs to (course id → request id). */
const DRAFT_REQUESTS_KEY = Symbol.for("lh.course-draft-requests");
function draftRequests(): Map<string, string> {
	const g = globalThis as Record<symbol, Map<string, string> | undefined>;
	g[DRAFT_REQUESTS_KEY] ??= new Map();
	return g[DRAFT_REQUESTS_KEY];
}

/** Where a Short question re-draft request stands: still drafting, its proposal waiting, or neither (approved, replaced,
 *  failed, cancelled). */
export function draftRequestState(courseId: string, requestId: string): "running" | "waiting" | "gone" {
	if (draftRuns().has(courseId) && draftRequests().get(courseId) === requestId) return "running";
	return stores.courseStore.getCourse(courseId)?.draft?.requestId === requestId ? "waiting" : "gone";
}

/** Undo a Short question re-draft (finding 11): a running one is cancelled; a waiting proposal it made is replaced by the
 *  proposal that waited before it (`previous`; none: no proposal). Refused once neither holds. */
export function undoDraftRequest(courseId: string, requestId: string, previous: CourseDraft | null): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "The class was deleted" };
	const state = draftRequestState(courseId, requestId);
	if (state === "gone") return { ok: false, status: 409, error: "The re-draft already finished and its proposal was approved or replaced" };
	if (state === "running") {
		draftRuns().get(courseId)?.abort();
		draftRuns().delete(courseId);
		draftRequests().delete(courseId);
		const out = stores.courseStore.updateCourse(courseId, { status: course.skills.length > 0 ? "active" : course.draft ? "draft" : "new", error: undefined });
		return out ? { ok: true, value: out } : { ok: false, status: 404, error: "The class was deleted" };
	}
	const out = stores.courseStore.updateCourse(courseId, { draft: previous ?? undefined, status: course.skills.length > 0 ? "active" : previous ? "draft" : "new", error: undefined });
	return out ? { ok: true, value: out } : { ok: false, status: 404, error: "The class was deleted" };
}

/** How many courses are being drafted right now (the idle check reads this). */
export function courseDraftCount(): number {
	return draftRuns().size;
}

/** Is a drafting run live for this course? */
export function courseDrafting(courseId: string): boolean {
	return draftRuns().has(courseId);
}

// ─── weighing by exams (owner, 2026-11-13 — agent/subagents/exam-weigher.ts) ─

const WEIGH_KEY = Symbol.for("lh.courseWeighRuns");
function weighRuns(): Map<string, AbortController> {
	const g = globalThis as Record<symbol, Map<string, AbortController> | undefined>;
	g[WEIGH_KEY] ??= new Map();
	return g[WEIGH_KEY];
}

/** How many weighing passes are running (the idle check reads this, so the Android shell does not rest the server mid-pass). */
export function courseWeighCount(): number {
	return weighRuns().size;
}

/** Is a weighing pass live for this course? */
export function courseWeighing(courseId: string): boolean {
	return weighRuns().has(courseId);
}

/** Each live pass's settling (after a stale run's restart is started): the startup catch-up waits on it, one class at a time. */
const WEIGH_SETTLE_KEY = Symbol.for("lh.courseWeighSettles");
function weighSettles(): Map<string, Promise<void>> {
	const g = globalThis as Record<symbol, Map<string, Promise<void>> | undefined>;
	g[WEIGH_SETTLE_KEY] ??= new Map();
	return g[WEIGH_SETTLE_KEY];
}

/** Resolves when no "Read exams" pass runs for the class (at once when none does), a restarted one included. */
export async function whenWeighSettled(courseId: string): Promise<void> {
	while (courseWeighing(courseId)) await (weighSettles().get(courseId) ?? Promise.resolve());
}

/** Upgrading existing classes (server/class-catch-up.ts): while held, an approval starts no background job of its own,
 *  so the catch-up can activate every pending draft first and then start the model work one class at a time. Synchronous
 *  only: nothing else runs while it is held. */
let jobsHeld = 0;
export function withClassJobsHeld<T>(fn: () => T): T {
	jobsHeld++;
	try {
		return fn();
	} finally {
		jobsHeld--;
	}
}

/** Start the "Read exams" pass on demand, even if the last pass used the same files. */
export function startCourseWeighing(courseId: string): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	if (course.skills.length === 0) return { ok: false, status: 400, error: "Approve the skill map first" };
	if (weighRuns().has(courseId)) return { ok: false, status: 409, error: "The skills are already being weighed" };
	if (listMaterials(courseId).length === 0) return { ok: false, status: 400, error: "Add the curriculum first (past exams count most)" };
	return { ok: true, value: launchWeigh(course) };
}

/** Tests inject the engine while using the normal submit loop and course writer. */
let weighEngine = piEngineForSpec;
export function setWeighEngineForTests(factory: typeof piEngineForSpec | null): void {
	weighEngine = factory ?? piEngineForSpec;
}

function weighInput(course: CourseRecord, materials: ReturnType<typeof listMaterials>) {
	const known = new Map(mergeSkillLines(stores.skillStore.readSkillLines()).map((skill) => [skill.id, skill]));
	const skills = [...new Set(course.skills)].sort().flatMap((id) => {
		const skill = known.get(id);
		return skill ? [{ id, name: skill.name, statement: skill.statement }] : [];
	});
	const knownAssessments = courseAssessments(course);
	const assessments = knownAssessments.filter((a) => !a.legacy).map(({ id, title, kind, date, topics, skillIds, allSkills, cite }) => ({
		id, title, kind, date, topics, skillIds: [...skillIds].sort(), allSkills, cite,
	})).sort((a, b) => a.id.localeCompare(b.id));
	const files = [...materials].sort((a, b) => a.id.localeCompare(b.id));
	const input: Omit<ExamWeigherInput, "materialsSection"> = {
		title: course.title,
		skills, assessments, language: courseLanguage(course), material: course.material,
	};
	// The legacy exam date is not read by the pass (no assessment entry: its sessions use the class-wide result), so it
	// is not in the key: changing it starts no re-read (CR1 S2 review, finding 5).
	// Exclude device paths, assessment revisions and learner/model overlays, which are outputs of this pass.
	const key = createHash("sha256").update(JSON.stringify({
		skills, assessments, language: input.language, material: input.material,
		files: files.map(({ id, name, kind, url, bytes, status, profile, pages, profileFromDigest, indexingCalls }) => ({
			id, name, kind, url, bytes, status, profile, pages, profileFromDigest, indexingCalls,
		})),
	})).digest("hex");
	return { input, key, files };
}

/** The key the automatic "Read exams" run compares with `CourseRecord.weightsKey` (null: unknown class). The screenshot
 *  kit stamps it, as it does the lecture link key, so opening a page starts no model call. */
export function weighKeyOf(courseId: string): string | null {
	const course = stores.courseStore.getCourse(courseId);
	return course ? weighInput(course, listMaterials(courseId)).key : null;
}

/** Check after activation, after materials settle, or when the class page picks up changes from sync. */
export function maybeWeighCourse(courseId: string): void {
	const course = stores.courseStore.getCourse(courseId);
	if (!course || course.status !== "active" || course.skills.length === 0 || courseWeighing(courseId)) return;
	if (!resolveRoleSpec("coursePlanner", stores.settingsStore.readSettings())) return;
	const materials = listMaterials(courseId);
	if (materials.length === 0 || materialsBeingRead(courseId, materials)) return;
	const canReadSource = materials.some((m) => {
		if ((m.kind === "pdf" || m.kind === "image") && fs.existsSync(stores.materialStore.auxPath(courseId, m.id, "content.md"))) return true;
		return m.kind !== "image" && !m.originalElsewhere;
	});
	if (!canReadSource) return;
	const snapshot = weighInput(course, materials);
	if (snapshot.input.skills.length > 0 && snapshot.key !== course.weightsKey) launchWeigh(course, snapshot);
}

function launchWeigh(course: CourseRecord, snapshot?: ReturnType<typeof weighInput>): CourseRecord {
	const courseId = course.id;
	const controller = new AbortController();
	weighRuns().set(courseId, controller);
	const updated = stores.courseStore.updateCourse(courseId, { weightsError: undefined })!;
	const settle = runWeigh(courseId, controller, snapshot)
		.finally(() => weighRuns().delete(courseId))
		.then((stale) => {
			if (stale) {
				// an automatic run goes back through the gates; the learner's own "Read exams" is retried as asked, past the
				// gates that hold automatic runs (a synced class whose originals live elsewhere: CR1 S2 review, finding 3)
				if (snapshot) maybeWeighCourse(courseId);
				else {
					const fresh = stores.courseStore.getCourse(courseId);
					if (fresh && fresh.skills.length > 0 && !courseWeighing(courseId) && listMaterials(courseId).length > 0) launchWeigh(fresh);
				}
			}
			// a run that settles without a write (stale and not restarted, aborted) still tells the page it stopped, so it
			// is not left on "Reading the exams…"
			if (!courseWeighing(courseId)) emit("courses-changed", {});
		})
		.catch((error: unknown) => console.error(`[course ${courseId}] could not settle the exam read:`, error))
		.finally(() => {
			if (weighSettles().get(courseId) === settle) weighSettles().delete(courseId);
		});
	weighSettles().set(courseId, settle);
	return updated;
}

type WeighedDepthEntry = WeighedCourse["assessments"][number]["skillDepths"][number];

/** A weigher result written over a held depth map through core/depth-data.ts withJobDepths (never over a learner entry;
 *  kept under it, for "Let the exams decide").
 *  The run replaces the previous jobs' entries: a job entry it no longer gives (a sparse assessment override it dropped,
 *  a skill no longer on the map) goes; learner entries stay. */
function mergeWeighedDepths(held: SkillDepths | undefined, depths: readonly WeighedDepthEntry[], skillIds: readonly string[], updatedAt: string): SkillDepths | undefined {
	const allowed = new Set(skillIds);
	// the learner's entries stay, each without the previous run's result under it (this run's replaces it: CR1 review fix 8)
	let next: SkillDepths = Object.fromEntries(
		Object.entries(sanitizeSkillDepths(held))
			.filter(([, d]) => d.source === "learner")
			.map(([id, { exams: _previous, ...own }]) => [id, own]),
	);
	for (const source of ["exams", "estimated"] as const) {
		const incoming = Object.fromEntries(depths.filter((d) => d.source === source && allowed.has(d.skill)).map(({ skill, depth, reason }) => [skill, { depth, reason }]));
		next = withJobDepths(next, incoming, source, updatedAt);
	}
	return Object.keys(next).length > 0 ? next : undefined;
}

/** A weigher's conditions written through core/depth-data.ts withJobConditions (a learner's stay). */
function weighedConditions(held: unknown, { source, ...conditions }: WeighedCourse["conditions"], updatedAt: string): ExamConditions | undefined {
	return withJobConditions(held, conditions, source, updatedAt);
}

/** Returns true when the input changed while this run was reading it. */
async function runWeigh(courseId: string, controller: AbortController, snapshot?: ReturnType<typeof weighInput>): Promise<boolean> {
	const automatic = snapshot !== undefined;
	const inputChanged = (course: CourseRecord) => {
		const materials = listMaterials(courseId);
		return (automatic && materialsBeingRead(courseId, materials)) || weighInput(course, materials).key !== snapshot?.key;
	};
	try {
		if (!snapshot) await waitForMaterials(courseId);
		const course = stores.courseStore.getCourse(courseId);
		if (!course || controller.signal.aborted) return false;
		const spec = resolveRoleSpec("coursePlanner", stores.settingsStore.readSettings());
		if (!spec) {
			stores.courseStore.updateCourse(courseId, { weightsError: "No model is configured for the class planner (Settings → Agent: the strong slot or a Class planner override)" });
			return false;
		}
		snapshot ??= weighInput(course, listMaterials(courseId));
		const materialsSection = `<curriculum>\n${snapshot.files.map((m) => materialBlock(m, stores.materialStore.filePath(courseId, m))).join("\n\n")}\n</curriculum>`;
		const result = await weighCourse({ ...snapshot.input, materialsSection }, {
			engine: weighEngine(spec),
			signal: controller.signal,
			tools: materialTools({ chatId: courseId, store: stores.materialStore }),
			onStep: () => {},
			courseId,
		});
		const fresh = stores.courseStore.getCourse(courseId);
		if (!fresh || controller.signal.aborted) return false;
		if (inputChanged(fresh)) return true;

		// class-level stamps after the held ones, as an assessment's are (a clock behind a synced job entry: finding 6)
		const updatedAt = stampAfter([sanitizeExamConditions(fresh.examConditions)?.updatedAt, ...Object.values(sanitizeSkillDepths(fresh.skillDepths)).map((d) => d.updatedAt)]
			.reduce<string | undefined>((latest, at) => (at && (!latest || at > latest) ? at : latest), undefined));
		const profiles = new Map(result.assessments.map((a) => [a.id, a]));
		const assessments = Array.isArray(fresh.assessments) ? fresh.assessments.map((a) => {
			if (!a || isTombstone(a)) return a;
			const profile = profiles.get(a.id);
			if (!profile) return a;
			const stamp = stampAfter(a.updatedAt);
			// overrides only inside the assessment's mapped scope; an unmapped one gets none (finding 2)
			const inScope = a.allSkills ? fresh.skills : fresh.skills.filter((skill) => a.skillIds.includes(skill));
			// an override map the run empties is written as an explicit clear ({}), so it syncs past an older build's copy
			// that lacks the field (core/sync-merge.ts mergeAssessmentDepths)
			const skillDepths = mergeWeighedDepths(a.skillDepths, profile.skillDepths, inScope, stamp) ?? (a.skillDepths && Object.keys(a.skillDepths).length > 0 ? {} : a.skillDepths);
			// the learner's explicit clear (`conditions: null`) is theirs: no run brings conditions back over it (finding 4)
			const conditions = a.conditions === null ? null : weighedConditions(a.conditions, profile.conditions, stamp);
			if ((a.conditions === null || a.conditions?.source === "learner" || isDeepStrictEqual(conditions, a.conditions)) && isDeepStrictEqual(skillDepths, a.skillDepths)) return a;
			const { skillDepths: _held, conditions: _heldConditions, ...rest } = a;
			return { ...rest, ...(skillDepths !== undefined ? { skillDepths } : {}), ...(conditions !== undefined ? { conditions } : {}), updatedAt: stamp };
		}) : undefined;
		stores.courseStore.updateCourse(courseId, {
			skillWeights: mergeModelWeights(sanitizeWeights(fresh.skillWeights), result.weights, fresh.skills),
			skillDepths: mergeWeighedDepths(fresh.skillDepths, result.weights.map(({ skill, depth }) => ({ skill, ...depth })), fresh.skills, updatedAt),
			examConditions: weighedConditions(fresh.examConditions, result.conditions, updatedAt),
			...(assessments ? { assessments } : {}),
			weightsSummary: result.summary,
			weightsAt: updatedAt,
			pastExams: result.pastExams,
			weightsKey: snapshot.key,
			weightsError: undefined,
		});
		return false;
	} catch (err) {
		const fresh = stores.courseStore.getCourse(courseId);
		if (!fresh || controller.signal.aborted) return false;
		if (snapshot && inputChanged(fresh)) return true;
		stores.courseStore.updateCourse(courseId, {
			...(snapshot ? { weightsKey: snapshot.key } : {}),
			weightsError: err instanceof Error ? err.message : String(err),
		});
		return false;
	}
}

/** A course left "drafting" by a run that no longer exists (the process
 *  restarted or crashed mid-draft — the status is on disk, the run only in
 *  memory) would spin forever with its Draft button disabled. Settle it
 *  the way a failed draft settles, and say what happened. */
export function healOrphanDraft(course: CourseRecord): CourseRecord {
	if (course.status !== "drafting" || draftRuns().has(course.id)) return course;
	return (
		stores.courseStore.updateCourse(course.id, {
			status: course.skills.length > 0 ? "active" : course.draft ? "draft" : "error",
			error: "Drafting was interrupted (the app restarted) — draft again.",
		}) ?? course
	);
}

/** Start drafting (or re-drafting with the owner's feedback). Returns at
 *  once; the run parks its draft on the record and announces it. */
/** `opts.request` (WP11): the learner's words from Short question ("I want to learn Fourier series too"). With a draft
 *  waiting it is a change request on that draft; without one, the planner re-plans the approved map with it. The result is
 *  the usual proposal under "Skill map", waiting for approval. */
export function startCourseDraft(courseId: string, feedback?: string, opts: { request?: string; requestId?: string } = {}): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	if (draftRuns().has(courseId)) return { ok: false, status: 409, error: "The skill map is already being drafted" };
	if (listMaterials(courseId).length === 0) return { ok: false, status: 400, error: "Add the curriculum first (PDFs, notes or links)" };
	const fb = feedback?.trim() || undefined;
	// class redesign phase 1: a draft activates as it lands, so "Edit map" feedback usually finds no draft to change: it
	// re-plans the active map with the learner's words instead (WP11's request path)
	const request = (opts.request ?? (fb && !course.draft ? fb : undefined))?.trim().slice(0, 1000) || undefined;
	const changeRequest = (course.draft ? fb : undefined) || (request && course.draft ? request : undefined);
	const controller = new AbortController();
	draftRuns().set(courseId, controller);
	if (opts.requestId) draftRequests().set(courseId, opts.requestId);
	else draftRequests().delete(courseId);
	const updated = stores.courseStore.updateCourse(courseId, { status: "drafting", error: undefined })!;
	void runDraft(courseId, changeRequest || undefined, controller, changeRequest ? undefined : request, opts.requestId)
		.catch((error: unknown) => {
			console.error(`[course ${courseId}] could not settle the draft:`, error);
			return false;
		})
		.then((landed) => {
			// a cancelled run's slot may already hold a newer run
			if (draftRuns().get(courseId) === controller) {
				draftRuns().delete(courseId);
				draftRequests().delete(courseId);
			}
			// class redesign phase 1: the map activates as soon as a NEW draft lands. A failed or stopped run leaves the
			// draft it was asked to replace pending, with its error showing (autoActivateDraft skips a draft with an error);
			// a newer run still drafting: it waits for that one
			if (landed) autoActivateDraft(courseId);
		});
	return { ok: true, value: updated };
}

/** Drafts auto-activation could not approve, by course and draft (`createdAt`): tried once per process, so a draft that
 *  no longer fits the graph is left for the learner (its proposal and "ask for changes") instead of retried on every
 *  read. */
const AUTO_TRIED_KEY = Symbol.for("lh.courseAutoActivateTried");
function autoTried(): Set<string> {
	const g = globalThis as Record<symbol, Set<string> | undefined>;
	g[AUTO_TRIED_KEY] ??= new Set();
	return g[AUTO_TRIED_KEY];
}

/**
 * Class redesign phase 1: the skill map activates on its own. A pending draft (one that just landed, or one an existing
 * class still holds from before: activated on its next open) is approved with its unassigned core terms left unresolved
 * (approveCourse). Nothing happens while a draft runs. A draft approval refuses (it no longer fits the graph, or its
 * mapping cannot be read) stays pending, as before, and is not retried for the same draft. Returns the record after it.
 */
export function autoActivateDraft(courseId: string): CourseRecord | null {
	const course = stores.courseStore.getCourse(courseId);
	if (!course || !course.draft || draftRuns().has(courseId) || course.status === "drafting") return course;
	// a re-draft that failed or was interrupted left this draft with its error: the learner asked to replace it, so it is
	// theirs to retry or approve, never activated behind the error (a draft that lands clears the error)
	if (course.error) return course;
	const key = `${courseId}:${typeof course.draft.createdAt === "string" ? course.draft.createdAt : ""}`;
	if (autoTried().has(key)) return course;
	const approved = approveCourse(courseId);
	if (approved.ok) return approved.value;
	autoTried().add(key);
	console.error(`[course ${courseId}] the skill map draft could not be activated: ${approved.error}`);
	return stores.courseStore.getCourse(courseId);
}

/** Resolves true only when a NEW draft landed on the record (what auto-activation waits for). */
async function runDraft(courseId: string, feedback: string | undefined, controller: AbortController, request?: string, requestId?: string): Promise<boolean> {
	const startedAt = Date.now();
	const steps: ReturnType<typeof callUsage>[] = [];
	let model = "unknown";
	const settle = (patch: Partial<CourseRecord>) => {
		const current = stores.courseStore.getCourse(courseId);
		if (!current) return; // deleted mid-run
		const usage = steps.length > 0
			? [...(current.drafts ?? []), { startedAt, at: new Date().toISOString(), durationMs: Date.now() - startedAt, planner: { model, steps } }]
			: current.drafts;
		stores.courseStore.updateCourse(courseId, { ...patch, ...(usage ? { drafts: usage } : {}) });
	};
	try {
		await waitForMaterials(courseId);
		const course = stores.courseStore.getCourse(courseId);
		if (!course || controller.signal.aborted) return false;
		const spec = resolveRoleSpec("coursePlanner", stores.settingsStore.readSettings());
		if (!spec) {
			settle({ status: course.skills.length > 0 ? "active" : course.draft ? "draft" : "error", error: "No model is configured for the class planner (Settings → Agent: the strong slot or a Class planner override)" });
			return false;
		}
		const materials = listMaterials(courseId);
		const materialsSection = `<curriculum>\n${materials
			.map((m) => materialBlock(m, stores.materialStore.filePath(courseId, m)))
			.join("\n\n")}\n</curriculum>`;
		const ctx = readContext();
		const approved = course.skills
			.map((id) => ctx.skills.get(id))
			.filter((s): s is Skill => s !== undefined)
			.map((s) => ({ id: s.id, name: s.name, statement: s.statement }));
		const tools: Record<string, AgentTool<any>> = {
			...materialTools({ chatId: courseId, store: stores.materialStore }),
			...plannerGraphTools({ chatStore: stores.chatStore, graphStore: stores.graphStore }),
		};
		// The planner's model requests pass the process-wide worker-request admission (agent/worker-request-admission.ts),
		// the one background-LLM pool: no wrapper of its own.
		const result = await draftCourse(
			{
				title: course.title,
				materials: materials.map((m) => ({ id: m.id, name: m.name })),
				materialsSection,
				...(feedback && course.draft ? { previous: { draft: course.draft, feedback } } : {}),
				// WP11: the learner's request from Short question, on a class with no draft waiting
				...(request ? { request } : {}),
				...(approved.length > 0 ? { approved } : {}),
				language: courseLanguage(course),
				// the class glossary (WP5): the planner maps its core terms when it has any
				glossary: coverageGlossary(courseId),
			},
			{
				engine: piEngineForSpec(spec),
				signal: controller.signal,
				checkContext: () => checkContext(),
				tools,
				courseId,
				onStep: (usage, m) => {
					model = m;
					steps.push(callUsage(usage));
				},
			},
		);
		// WP5: a re-draft keeps the class's earlier vocabulary decisions (carried into the proposal the student reviews)
		const glossaryNow = coverageGlossary(courseId);
		const before = readCourseCoverage(stores.courseStore.getCourse(courseId)?.coverage);
		const coverage =
			before && (result.coverage || hasCoreEntries(glossaryNow))
				? {
						dropped: result.coverage?.dropped ?? [],
						incomplete: result.coverage?.incomplete ?? (glossaryNow?.incomplete ?? []).map((m) => m.name),
						shown: result.coverage?.shown ?? { full: 0, names: 0, omitted: 0 },
						...carryForward(before, result.coverage, result.skills, glossaryNow),
						// the carry is advice for the page: approval carries again if the approved map changes (review 2, finding 7)
						...carriedStamp(before),
					}
				: result.coverage;
		const draft: CourseDraft = {
			createdAt: new Date().toISOString(),
			summary: result.summary,
			...(feedback || request ? { feedback: feedback ?? request } : {}),
			...(requestId ? { requestId } : {}),
			skills: result.skills,
			...(coverage ? { coverage } : {}),
		};
		// WP11 review 1, finding 11: a run cancelled by its card's Undo never lands its proposal
		if (controller.signal.aborted) return false;
		const fresh = stores.courseStore.getCourse(courseId);
		if (!fresh) return false; // deleted mid-run
		settle({ status: fresh.skills.length > 0 ? "active" : "draft", draft, error: undefined });
		return true;
	} catch (err) {
		if (controller.signal.aborted) return false;
		const current = stores.courseStore.getCourse(courseId);
		settle({
			status: (current?.skills.length ?? 0) > 0 ? "active" : current?.draft ? "draft" : "error",
			error: err instanceof Error ? err.message : String(err),
		});
		return false;
	}
}

// ─── approval (the skills ledger's ONLY writer) ──────────────────────────────

/** A draft of the shape approval reads: an object whose skills each have a key, a name, a statement and their lists. */
function readableDraft(draft: unknown): draft is CourseDraft {
	if (!draft || typeof draft !== "object" || Array.isArray(draft)) return false;
	const skills = (draft as { skills?: unknown }).skills;
	return (
		Array.isArray(skills) &&
		skills.every((s) => {
			const r = s as Record<string, unknown> | null;
			return !!r && typeof r === "object" && typeof r.key === "string" && typeof r.name === "string" && typeof r.statement === "string" && Array.isArray(r.requires) && Array.isArray(r.restsOn) && (r.reuse === undefined || typeof r.reuse === "string");
		})
	);
}

/** Approve the pending draft. When the class glossary has core terms NOW (WP5), the ones the draft neither assigns nor
 *  excludes stay UNRESOLVED (class redesign phase 1: no longer a 409 gate): they show as unassigned on the class page,
 *  for the learner to assign or exclude, and are never made exclusions the learner did not make. `leaveUnassigned` (the
 *  student's explicit "leave N terms unassigned") still makes each one excluded with the reason "left out at approval".
 *  The class's earlier decisions are carried forward (core/coverage-items.ts carryForward) and the ones that could not be
 *  kept are listed on the page. A class whose glossary has no core term approves as before, its stored mapping (if any)
 *  only cleared of skills no longer in the map. The server approves every draft as it lands (autoActivateDraft). */
export function approveCourse(courseId: string, opts: { leaveUnassigned?: boolean } = {}): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	if (draftRuns().has(courseId)) return { ok: false, status: 409, error: "The skill map is still being drafted" };
	if (!course.draft) return { ok: false, status: 409, error: "There is no draft to approve" };
	// a synced or hand-edited draft of the wrong shape is refused, never a thrown request (WP5 review 3)
	if (!readableDraft(course.draft)) return { ok: false, status: 422, error: "The draft cannot be read — ask for changes to re-draft it" };
	const ctx = checkContext();
	const problems = draftProblems(course.draft.skills, ctx);
	if (problems.length > 0) {
		return { ok: false, status: 422, error: `The draft no longer fits the graph — ask for changes to re-draft it: ${problems.join("; ")}` };
	}
	// the vocabulary part never throws out of approval (WP5 review 3): a proposal that cannot be read refuses it, BEFORE
	// anything is written
	try {
		draftUnassigned(course);
	} catch {
		return { ok: false, status: 409, error: "The draft's vocabulary mapping could not be read — ask for changes to re-draft it" };
	}
	const now = new Date().toISOString();
	const mint = () => `sk_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
	const { lines, skillIds, idOf } = approveDraft(course.draft, ctx, mint, now);
	let coverage = readCourseCoverage(course.coverage);
	const glossary = coverageGlossary(courseId);
	if (hasCoreEntries(glossary)) {
		let proposal: ReturnType<typeof approvalProposal>;
		try {
			proposal = approvalProposal(course, glossary);
		} catch {
			return { ok: false, status: 409, error: "The draft's vocabulary mapping could not be read — ask for changes to re-draft it" };
		}
		const approved = approveCoverage(proposal, (key) => idOf[key], glossary, opts.leaveUnassigned ? leftAtApprovalReason(courseLanguage(course)) : null, now, { keepUnresolved: true });
		if (!approved.ok) return { ok: false, status: 409, error: `Core terms are unassigned: ${approved.unassigned.map((e) => e.term).join(", ")}` };
		coverage = approved.coverage;
	}
	// no stale skill id stays in a stored mapping after an approval
	if (coverage) {
		const pruned = pruneStaleSkills(coverage, new Set(skillIds));
		const displaced = [...(coverage.displaced ?? []), ...pruned.displaced];
		coverage = { ...coverage, ...pruned.mapping, updatedAt: now, ...(displaced.length > 0 ? { displaced } : {}) };
	}
	stores.skillStore.appendSkillLines(lines);
	// WP9: each skill's cite outlives the draft, for the "link skills to lectures" step
	const skillCites: Record<string, string> = {};
	for (const d of course.draft.skills) {
		const id = idOf[d.key];
		if (id && typeof d.cite === "string" && d.cite.trim()) skillCites[id] = d.cite.trim().slice(0, 200);
	}
	const updated = stores.courseStore.updateCourse(courseId, { skills: skillIds, draft: undefined, status: "active", error: undefined, skillCites: Object.keys(skillCites).length > 0 ? skillCites : undefined, ...(coverage ? { coverage } : {}) })!;
	// WP9: place the new map's skills in the lectures (in the background; it never blocks anything). The startup catch-up
	// holds both and starts them itself, one class at a time.
	if (jobsHeld === 0) {
		maybeLinkLectures(courseId);
		maybeWeighCourse(courseId);
	}
	return { ok: true, value: updated };
}

/** "Map the class's terms" (WP5): the planner's mapping-only pass on the approved map, or on the pending draft
 *  (`target`), in the class's language. It only adds assignments for terms with no decision; its exclusions and links
 *  become suggestions. Returns at once (server/course-coverage.ts). */
export function startCourseTermMap(courseId: string, target: "approved" | "draft" = "approved"): Result<CourseRecord> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	if (draftRuns().has(courseId)) return { ok: false, status: 409, error: "The skill map is being drafted" };
	return startCourseTermMapping(courseId, courseLanguage(course), target);
}

// ─── sessions from a course ──────────────────────────────────────────────────

function sessionSkill(id: string, ctx: ReadContext): SessionSkill {
	const skill = ctx.skills.get(id)!;
	const state = ctx.skillStates.get(id);
	return {
		id,
		name: skill.name,
		statement: skill.statement,
		understanding: state ? understandingOf(state) : 0,
		learned: state !== undefined,
		known: state !== undefined && isKnown(state),
		needsReview: state !== undefined && needsReview(state, ctx.now),
		...(ctx.notes.get(id) ? { note: ctx.notes.get(id)!.summary } : {}),
	};
}

/** What each concluded problem of a course practice, review or check session did to its skills' understanding
 *  (owner, 2026-11-13): the memory model folded over every course's evidence before the problem and with it. Null for
 *  any other session. */
export function ratingChanges(chatId: string): RatingChange[] | null {
	const ev = chatCourseEvidence(chatId);
	const link = ev?.link;
	if (!ev || !link || link.mode === "learn" || link.mode === "placement" || link.mode === "ask") return null;
	const ctx = readContext();
	const requiresOf = (id: string) => ctx.skills.get(id)?.requires ?? [];
	const all = [...ctx.byCourse.values()].flat();
	const own = ev.events;
	const out: RatingChange[] = [];
	for (const { callId, at } of ev.concludeCalls) {
		const ids = [...new Set(own.filter((e) => e.at === at).map((e) => e.skillId))];
		if (ids.length === 0) continue;
		const before = foldSkills(all.filter((e) => e.at < at), requiresOf);
		const after = foldSkills(all.filter((e) => e.at <= at), requiresOf);
		out.push({
			callId,
			skills: ids.map((id) => {
				const b = before.get(id);
				const a = after.get(id);
				return {
					id,
					name: ctx.skills.get(id)?.name ?? id,
					before: b ? understandingOf(b) : 0,
					after: a ? understandingOf(a) : 0,
					reviewAt: a ? new Date(reviewAt(a)).toISOString() : null,
				};
			}),
		});
	}
	return out;
}

/** The card under a finished lesson (GET /api/chats/[id]/lesson-result, owner 2026-11-13): the skill, its new
 *  understanding and review date, the teacher's summary, and the next skill in the course's order. Null when the chat is
 *  not a course Learn session. */
export function lessonResult(
	chatId: string,
	/** Neon review of S1, finding 5: which finish the card is about (a lecture walk has one per topic): the finish call's id,
	 *  else the newest finish of `skillId`. Absent: the newest finish (a one-skill lesson has only one). A walk finish that
	 *  matches neither: null (the card shows nothing rather than another topic's result). */
	opts: { skillId?: string; callId?: string } = {},
): LessonResult | null {
	const ev = chatCourseEvidence(chatId);
	const link = ev?.link;
	if (!ev || !link || link.mode !== "learn") return null;
	const course = stores.courseStore.getCourse(link.courseId);
	// lectures first (2026-12-11): a lecture walk's card is about its most recently finished topic, and its next is the
	// walk's next topic
	const walk = isTopicWalk(link);
	const messages = walk || course?.coverage ? (stores.chatStore.getChat(chatId)?.messages ?? []) : [];
	const finishes = walk ? lessonFinishesOf(messages, link) : [];
	const asked = opts.callId !== undefined || opts.skillId !== undefined;
	const lastTopic = !walk
		? undefined
		: opts.callId !== undefined
			? finishes.find((f) => f.callId === opts.callId)
			: opts.skillId !== undefined
				? finishes.filter((f) => f.skillIds.includes(opts.skillId!)).at(-1)
				: finishes.at(-1);
	if (walk && asked && !lastTopic) return null;
	const skillId = (opts.skillId !== undefined && lastTopic?.skillIds.includes(opts.skillId) ? opts.skillId : lastTopic?.skillIds[0]) ?? link.skillIds[0];
	if (!course || !skillId) return null;
	const ctx = readContext();
	const skill = ctx.skills.get(skillId);
	if (!skill) return null;
	const state = ctx.skillStates.get(skillId);
	const p = partitionOf(course, ctx);
	const { nextUp } = examPlanOf(course, p, ctx);
	const next = (walk ? walkProgressOf(messages, link).next : undefined) ?? nextUp.find((id) => id !== skillId);
	const summary = walk ? (ev.notes.find((n) => n.skillIds.includes(skillId))?.note.summary ?? null) : (ev.note?.summary ?? null);
	return {
		courseId: course.id,
		skill: { id: skillId, name: skill.name },
		understanding: state ? understandingOf(state) : 0,
		learned: state !== undefined,
		reviewAt: state ? new Date(reviewAt(state)).toISOString() : null,
		summary,
		next: next ? { id: next, name: ctx.skills.get(next)?.name ?? next } : null,
		// what the lesson covered of the skill's core terms (WP5)
		// (read from the clean finish's record; only a class with a vocabulary mapping has one, so others never read the chat)
		...((c) => (c ? { coverage: c } : {}))(course.coverage ? lessonCoverage(messages, courseLanguage(course), lastTopic?.callId) : undefined),
	};
}

/** A random order of `ids` (Fisher-Yates); a copy, never the input. */
export function shuffled<T>(ids: readonly T[], random: () => number = Math.random): T[] {
	const out = [...ids];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		[out[i], out[j]] = [out[j]!, out[i]!];
	}
	return out;
}

/** A lecture walk's vocabulary listing: every topic's own listing, together (the keys are the class's items, so each
 *  turn's current topic reads its own back out of them). Undefined when the class has no vocabulary mapping. */
function walkListedVocabulary(course: CourseRecord, ids: readonly string[]): string[] | undefined {
	const lists = ids.map((id) => listedVocabularyFor(course, id)).filter((l): l is string[] => l !== undefined);
	return lists.length > 0 ? [...new Set(lists.flat())] : undefined;
}

/** Create a session from a course (docs/courses.md §4). The client sends
 *  `prompt` as the first learner message. */
export function createCourseSession(
	courseId: string,
	mode: CourseMode,
	skillId?: string,
	/** The Learn dialog's pick (fork addition, 2026-11-09): this session's pace. Else the course's, else the global default. */
	pace?: Pace,
	/** A chosen set to practice (2026-11-14): any skill of the class. Class redesign phase 1: a locked skill too (what it
	 *  builds on is advice, not a lock). */
	skillIds?: readonly string[],
	/** A placement RETEST (2026-11-16): only skills not learned yet or learned and due or fading before the exam. */
	retest = false,
	/** The learner's time zone (the request's X-LH-Time-Zone): which assessment is still upcoming today (class redesign
	 *  phase 1, the session's target). Absent: the machine's. */
	timeZone?: string,
	/** Lectures first (2026-12-11): `lectureId` files the session under a live lecture of the class (any mode but the
	 *  placement test and Ask); with no skill, Practice is "Practice this lecture" (its learned topics) and Review its due
	 *  topics. `lectureWalk` (Learn only, with `lectureId`): "Study this lecture", one session over every topic not got yet,
	 *  in lecture order. `random`: the practice order's shuffle (tests seed it). */
	opts: { lectureId?: string; lectureWalk?: boolean; random?: () => number } = {},
): Result<{ id: string; title: string; prompt: string }> {
	const course = stores.courseStore.getCourse(courseId);
	if (!course) return { ok: false, status: 404, error: "Unknown course" };
	if (opts.lectureWalk && mode !== "learn") return { ok: false, status: 400, error: "lectureWalk is only for Learn" };
	if (opts.lectureWalk && opts.lectureId === undefined) return { ok: false, status: 400, error: "lectureWalk needs a lectureId" };
	if (opts.lectureId !== undefined && (mode === "placement" || mode === "ask")) return { ok: false, status: 400, error: `A ${mode === "ask" ? "Short question" : "placement test"} is not filed under a lecture` };
	// Ask (2026-11-25) needs no skill map: right after an upload the learner can ask about the PDF.
	if (mode === "ask") return createAskSession(course, skillId, skillIds, retest);
	if (course.skills.length === 0) return { ok: false, status: 409, error: "Approve the class's skill map first" };
	// Neon review of S1, finding 7: the learner's day (what is due or fading, which test is next), as the class page reads it
	const ctx: ReadContext = { ...readContext(), ...(timeZone ? { timeZone } : {}) };
	const p = partitionOf(course, ctx);
	if (skillId !== undefined && !p.order.includes(skillId)) return { ok: false, status: 400, error: "That skill is not in this class" };
	if (retest && mode !== "placement") return { ok: false, status: 400, error: "retest is only for the placement test" };
	// WP11 review 1, finding 4: a skipped skill starts no lesson, practice or check until it is un-skipped (a cached page or
	// a chosen set cannot get round the skip)
	const skipped = skippedSkills(course.skillFocus);
	const skippedNames = (ids: readonly string[]) => ids.map((id) => ctx.skills.get(id)?.name ?? id).join(", ");
	if (skillId !== undefined && skipped.has(skillId)) return { ok: false, status: 409, error: `${skippedNames([skillId])} is skipped in this class. Un-skip it first (on the class page or in Short question).` };
	let chosen: string[] | undefined;
	if (skillIds !== undefined) {
		if (mode !== "practice") return { ok: false, status: 400, error: "skillIds is only for practice" };
		chosen = [...new Set(skillIds)];
		if (chosen.length === 0) return { ok: false, status: 400, error: "Choose at least one skill to practice" };
		if (chosen.some((id) => !p.order.includes(id))) return { ok: false, status: 400, error: "A chosen skill is not in this class" };
		const chosenSkipped = chosen.filter((id) => skipped.has(id));
		if (chosenSkipped.length > 0) return { ok: false, status: 409, error: `Skipped in this class: ${skippedNames(chosenSkipped)}. Un-skip ${chosenSkipped.length === 1 ? "it" : "them"} first, or leave ${chosenSkipped.length === 1 ? "it" : "them"} out.` };
		// class redesign phase 1: a locked skill may be practiced or checked (its prerequisites are advice, not a lock)
	}
	// WP11 review 1, finding 10: the skills the learner asked to focus on come first in Practice all and in a review batch
	const focused = focusedSkills(course.skillFocus);
	// lectures first (2026-12-11): the lecture the session is filed under, and the tiers that bias a practice order
	const lf = opts.lectureId !== undefined || mode === "practice" || mode === "review" ? lectureFocusOf(course, p, ctx) : undefined;
	const lecture = opts.lectureId !== undefined ? lf?.progress.lectures.find((l) => l.lectureId === opts.lectureId) : undefined;
	if (opts.lectureId !== undefined && !lecture) return { ok: false, status: 400, error: "That lecture is not in this class" };
	const lectureLabel = lecture ? lectureName(lecture) : undefined;
	const lectureTopics = new Set(lecture?.topics.map((t) => t.skillId) ?? []);
	const notInLecture = (list: readonly string[]) => (lecture ? list.filter((id) => !lectureTopics.has(id)) : []);
	if (lecture && skillId !== undefined && notInLecture([skillId]).length > 0) return { ok: false, status: 400, error: `${skippedNames([skillId])} is not a topic of ${lectureLabel}` };
	if (lecture && chosen !== undefined && notInLecture(chosen).length > 0) return { ok: false, status: 400, error: `Not topics of ${lectureLabel}: ${skippedNames(notInLecture(chosen))}` };
	// heavier topics first and most often in a mixed order; shaky ones lead their tier (core/lecture-progress.ts)
	const weighted = (list: readonly string[]) => (lf ? weightedPracticeOrder(list, lf.tierOf, lf.statusOf, opts.random) : shuffled(list, opts.random));
	let ids: string[];
	switch (mode) {
		case "learn":
			if (opts.lectureWalk && lecture) {
				// "Study this lecture": every topic not got yet, in lecture order; skipped ones out, locked ones in (advice only)
				if (skillId !== undefined) return { ok: false, status: 400, error: "A lecture walk takes no skill: it walks the lecture's topics" };
				if (lecture.topics.length === 0) return { ok: false, status: 409, error: `${lectureLabel} has no topics linked yet` };
				// Neon review of S1, finding 8: every topic skipped is not "done"
				if (lecture.topics.every((t) => t.skipped)) return { ok: false, status: 409, error: `Every topic in ${lecture.label} is skipped: un-skip one to study it` };
				ids = walkTopics(lecture);
				if (ids.length === 0) return { ok: false, status: 409, error: `Everything in ${lecture.label} is done: practice or review it instead` };
				break;
			}
			if (skillId === undefined) return { ok: false, status: 400, error: "Learn needs a skill" };
			ids = [skillId];
			break;
		case "practice":
			// "Practice all" practices what is learned but not known yet
			// "Practice all" mixes its order (owner, 2026-11-13): practice that interleaves skills holds better than a block
			// a chosen set (any learned or next-up skill) is mixed the same way
			// lectures first: "Practice this lecture" = the lecture's learned or shaky topics, weighted the same way
			if (lecture && chosen === undefined && skillId === undefined) {
				ids = focusedFirst(weighted(lecturePracticeTopics(lecture)), focused);
				if (ids.length === 0) return { ok: false, status: 409, error: `Nothing in ${lecture.label} is learned yet: study it first` };
				break;
			}
			ids = chosen !== undefined ? shuffled(chosen, opts.random) : skillId !== undefined ? [skillId] : focusedFirst(weighted(p.learning), focused);
			if (ids.length === 0) return { ok: false, status: 409, error: "Nothing to practice yet — finish a lesson first" };
			break;
		case "review":
			// one session's worth: the weakest, the stalest, a morale skill;
			// the rest stay due for the next session
			// lectures first: a lecture's review takes its due topics only
			if (lecture) {
				ids = focusedFirst(weighted(p.review.filter((id) => lectureTopics.has(id))), focused).slice(0, REVIEW_SESSION_SIZE);
				if (ids.length === 0) return { ok: false, status: 409, error: `Nothing in ${lecture.label} needs review right now` };
				break;
			}
			ids = focusedFirst(weighted(focusedReviewBatch(pickReviewSkills(p, undefined, examReviewScoreOf(course, p, ctx)), p.review, focused)), focused);
			if (ids.length === 0) return { ok: false, status: 409, error: "Nothing needs review right now" };
			break;
		case "placement":
			if (retest) {
				// a retest asks only about what is not learned or needs review (owner, 2026-11-16)
				if (!p.order.some((id) => p.states.get(id)?.learned)) return { ok: false, status: 409, error: "Nothing to retest yet — take the placement test or finish a lesson first" };
				ids = retestSkills(p);
				if (ids.length === 0) return { ok: false, status: 409, error: "Nothing to retest — every skill is held well" };
				break;
			}
			// skills already had from another course get their own context
			// check — the placement test does not spend questions on them
			ids = p.order.filter((id) => !p.contextCheck.includes(id));
			if (ids.length === 0) return { ok: false, status: 409, error: "Every skill is already known from another class — use the context checks" };
			break;
		case "check":
			if (skillId === undefined) return { ok: false, status: 400, error: "A context check needs a skill" };
			// CR1 review fix 9: a short check on a skill never learned (a locked one included) is allowed, as Practice is;
			// the skip guard above still holds
			ids = [skillId];
			break;
	}
	const idSet = new Set(ids);
	const placementWeights = mode === "placement" ? sanitizeWeights(course.skillWeights) : undefined;
	const placementPriorities = placementWeights ? priorities(ids, (id) => ctx.skills.get(id)?.requires ?? [], placementWeights) : undefined;
	// class redesign phase 1: each skill's required depth for the session's target (the placement test measures, at its
	// own depths), and the target's conditions
	const target = mode === "placement" ? undefined : sessionTargetOf(course, ids, ctx.now, timeZone);
	const depths = mode === "placement" ? new Map<string, ResolvedDepth>() : sessionDepthsOf(course, ids, target, { now: ctx.now, ...(timeZone ? { timeZone } : {}) });
	const conditions = mode === "placement" ? undefined : sessionConditionsOf(course, target);
	const skills = ids.map((id) => {
		const depth = depths.get(id);
		const base = { ...sessionSkill(id, ctx), ...(depth ? { depth } : {}), ...(mode === "check" && p.contextCheck.includes(id) ? { fromOtherClass: true } : {}) };
		if (mode !== "placement") return base;
		const requires = (ctx.skills.get(id)?.requires ?? []).filter((r) => idSet.has(r));
		return {
			...base,
			...(requires.length > 0 ? { requires } : {}),
			...(placementPriorities ? { priority: placementPriorities.get(id) } : {}),
		};
	});
	// (a lecture walk: what its topics build on outside the walk)
	const background =
		mode === "learn" ? [...new Set(ids.flatMap((id) => ctx.skills.get(id)?.requires ?? []))].filter((r) => ctx.skills.has(r) && !idSet.has(r)).map((r) => sessionSkill(r, ctx)) : [];
	const learnChats = learnChatsBySkill();
	const propIds = [...new Set(ids.flatMap((id) => skillPropositionIds(ctx.skills.get(id)!, ctx, learnChats)))].slice(0, 64);
	const byId = new Map(ctx.graph.nodes.map((n) => [n.id, n]));
	const picked = propIds.map((id) => byId.get(id)!).filter(Boolean);
	const chains = chainsForSelection(picked, ctx.graph.chains).map((c) => formatChainLine(c, Object.fromEntries(byId)));
	// WP5: the vocabulary items this session is listed (and, for Learn, owes) are fixed now and stored with it
	// (a lecture walk owes each topic's own, listed together: each turn reads the current topic's out of them)
	const walk = mode === "learn" && opts.lectureWalk === true;
	const vocabSkill = mode === "learn" || (mode === "practice" && ids.length === 1) ? ids[0] : undefined;
	const listed = walk ? walkListedVocabulary(course, ids) : vocabSkill ? listedVocabularyFor(course, vocabSkill) : undefined;
	const frozenDepths = Object.fromEntries([...depths].map(([id, d]) => [id, d.depth]));
	const link: ChatCourseLink = {
		courseId,
		mode,
		skillIds: ids,
		...(retest ? { retest: true } : {}),
		...(listed ? { vocabulary: listed } : {}),
		...(depths.size > 0 ? { depths: frozenDepths } : {}),
		...(lecture ? { lectureId: lecture.lectureId } : {}),
		...(walk ? { lectureWalk: true } : {}),
	};
	// "Lecture 5: Diagonalization" for a walk; a lecture's own practice or review says which lecture
	const title = walk && lectureLabel
		? lectureLabel
		: lectureLabel && skillId === undefined && chosen === undefined && (mode === "practice" || mode === "review")
			? `${COURSE_MODE_LABEL[mode]}: ${lectureLabel}`
			: courseSessionTitle(mode, course.title, skills, retest);
	// Learn and the placement test are conversation sessions (the teacher;
	// the placement tester); practice and review are practice sessions.
	const chat = stores.chatStore.createChat(title, mode === "learn" || mode === "placement" ? undefined : "practice", link);
	// pace: the dialog's pick, else the course's own, else a global default the learner explicitly saved (the stored
	// record, not the factory value), else the class default (class redesign phase 1: efficient)
	const sessionPace = classSessionPace(pace, course.pace, stores.settingsStore.readSettings()?.general?.pace);
	// WP11: the class's own practice difficulty (absent: the global default), and its teaching notes, frozen at birth
	const sessionDifficulty = mode === "practice" || mode === "review" || mode === "check" ? course.difficulty : undefined;
	const classNotes = classNotesBirth(course, mode);
	stampNewSession(chat.id, { language: courseLanguage(course), ...(sessionPace ? { pace: sessionPace } : {}), ...(sessionDifficulty ? { difficulty: sessionDifficulty } : {}), learnerProfile: mode !== "placement", ...(classNotes ? { classNotes } : {}) });
	stores.chatStore.saveMessages(chat.id, [
		newCourseContextMessage({
			courseTitle: course.title,
			mode,
			skills,
			background,
			propositions: picked.map((n) => ({ id: n.id, name: n.name, statement: n.statement })),
			chains,
			// the card keeps the resolved conditions themselves (not where each field came from)
			...(conditions ? { conditions: (({ fieldSources: _sources, ...card }) => card)(conditions) } : {}),
			...(walk ? { walk: true } : {}),
		}),
	]);
	// a course's activity order follows its sessions
	stores.courseStore.updateCourse(courseId, {});
	return { ok: true, value: { id: chat.id, title: chat.title, prompt: courseFirstMessage(mode, course.title, skills, courseLanguage(course), retest, walk ? lectureLabel : undefined) } };
}

/** An Ask conversation on the course (2026-11-25, agent/ask-agent.ts): an ordinary chat linked to the course with no
 *  skills and NO messages: no context marker and no generated first message, so it opens on an empty composer. */
function createAskSession(course: CourseRecord, skillId?: string, skillIds?: readonly string[], retest = false): Result<{ id: string; title: string; prompt: string }> {
	if (skillId !== undefined || skillIds !== undefined || retest) return { ok: false, status: 400, error: "An Ask conversation takes no skills" };
	const link: ChatCourseLink = { courseId: course.id, mode: "ask", skillIds: [] };
	const chat = stores.chatStore.createChat(courseSessionTitle("ask", course.title, []), undefined, link);
	// the course's language; no learner profile (the Ask agent reads none)
	// WP11: it reads the class's teaching notes (it is where they are edited), frozen at birth like every class session
	const classNotes = classNotesBirth(course, "ask");
	stampNewSession(chat.id, { language: courseLanguage(course), learnerProfile: false, ...(classNotes ? { classNotes } : {}) });
	// The course record is NOT touched (review 1 finding 3): its updatedAt orders Today and the course list, and an Ask
	// conversation is not studying. createChat already announces the new chat.
	return { ok: true, value: { id: chat.id, title: chat.title, prompt: courseFirstMessage("ask", course.title, [], courseLanguage(course)) } };
}

/** An Ask conversation's title (2026-11-25): "Questions: <course>" until the learner asks something, then their first
 *  question, trimmed, so several conversations can be told apart. Only while the default title stands and no question
 *  has been asked yet (a title the learner chose is kept). Called by the chat handler once the input is saved. */
export function titleAskConversation(chatId: string, priorMessages: readonly { role?: string }[], text: string): void {
	const record = stores.chatStore.getChat(chatId);
	if (record?.course?.mode !== "ask") return;
	if (priorMessages.some((m) => m.role === "user")) return;
	// Only the untouched default, "Questions: <course>", is replaced. An exact match, not a prefix: the learner may have
	// named it "Questions: Week 3" themselves. (A course renamed since leaves the old default standing; that is the
	// safe side.)
	const course = stores.courseStore.getCourse(record.course.courseId);
	if (!course || record.title !== courseSessionTitle("ask", course.title, [])) return;
	const title = titleFromPrompt(text);
	if (title) stores.chatStore.renameChat(chatId, title);
}

/** What deleting these sessions takes from the courses (merge review finding 1): skill progress is derived from the
 *  course sessions' transcripts through the same three channels as courseEvidence (skill events, a learn session's
 *  lesson note, concluded practice/review/check problems), so a session that recorded any of them takes that progress
 *  with it in either delete mode. Unknown ids and sessions without a course are ignored. */
export function courseDeletionImpact(chatIds: readonly string[]): CourseDeletionImpact {
	const byCourse = new Map<string, number>();
	const skills = new Set<string>();
	let sessions = 0;
	for (const id of new Set(chatIds)) {
		const ev = chatCourseEvidence(id);
		if (!ev) continue;
		const { link, events, note, notes, problems } = ev;
		if (events.length === 0 && !note && notes.length === 0 && problems.length === 0) continue;
		sessions++;
		byCourse.set(link.courseId, (byCourse.get(link.courseId) ?? 0) + 1);
		for (const e of events) skills.add(e.skillId);
		if (note) for (const s of link.skillIds) skills.add(s);
		for (const n of notes) for (const s of n.skillIds) skills.add(s);
		for (const p of problems) for (const s of p.skills) skills.add(s);
	}
	const courses = [...byCourse].map(([courseId, count]) => ({ id: courseId, title: stores.courseStore.getCourse(courseId)?.title ?? null, sessions: count }));
	return { sessions, courses, skills: skills.size };
}

/** A review or practice course session's course and skills (id + name + the class's required depth + whether it has a
 *  review state), for the tutor's
 *  "Learn <skill>" buttons on a concluded problem (a recall or recognize skill is offered practice later instead, class
 *  redesign phase 1). Null for any other session, or when the chat is unknown. */
export function courseSessionSkillNames(chatId: string): { courseId: string; skills: Array<{ id: string; name: string; depth?: Depth; reviewed?: true }> } | null {
	const link = chatCourseEvidence(chatId)?.link;
	if (!link || (link.mode !== "review" && link.mode !== "practice")) return null;
	const graph = getGraph(stores.graphStore);
	const nodeIds = new Set(graph.nodes.map((n) => n.id));
	const all = allSkills(nodeIds);
	const course = stores.courseStore.getCourse(link.courseId);
	// the same required depth the session's course section names (its target assessment's, else the class's)
	const at = { now: Date.now(), timeZone: learnerTimeZone(chatId) };
	const depths = course ? sessionDepthsOf(course, link.skillIds, sessionTargetOf(course, link.skillIds, at.now, at.timeZone), at) : undefined;
	// CR1 review fix 13: `reviewed` when the skill has a review state (a memory state), so the card promises Review only then
	// (a first-ever miss creates none)
	const states = readContext().skillStates;
	const skills = link.skillIds
		.filter((id) => all.has(id))
		.map((id) => ({ id, name: all.get(id)!.name, ...(depths?.get(id) ? { depth: depths.get(id)!.depth } : {}), ...(states.has(id) ? { reviewed: true as const } : {}) }));
	return { courseId: link.courseId, skills };
}

/** Is the vocabulary finish refusal on (Settings → General → Lessons; off by default, and off when the settings cannot
 *  be read)? */
function refuseFinishSetting(): boolean {
	try {
		return effectiveSettings().general.refuseFinishWithUnintroducedTerms === true;
	} catch {
		return false;
	}
}

/** A course session's per-turn pieces: the prompt section, its mode, and
 *  (practice modes, the placement test) the skills its question/problem
 *  tool may tag. Undefined for other sessions, or when the course is gone. */
export function courseForTurn(
	chatId: string,
): {
	section: string;
	mode: CourseMode;
	exam?: string;
	skills?: () => ReadonlyArray<{ id: string; name: string }>;
	placementSkills?: readonly PlacementSkillInfo[];
	lessonSkill?: { id: string; name: string };
	openerSkills?: Array<{ id: string; name: string }>;
	/** WP5: a Learn session's vocabulary finish check (absent without coverage). */
	vocabulary?: LessonVocabulary;
	/** WP5: reads a question's tags against the class's items (core/coverage-ledger.ts resolveConceptId); a tag it does
	 *  not know is counted as unknown in the turn timeline. */
	conceptIds?: ConceptIdReader;
	/** Class redesign phase 1: the session's required depth per skill, read live when called (liveSessionDepths): what
	 *  finish_lesson and `problem` stamp on their results. Absent for the placement test. */
	depths?: () => Record<string, Depth>;
	/** Lectures first (2026-12-11): a lecture walk's topics in walk order (finish_lesson's `skillId`; the grader grades the
	 *  topic a finish names). Absent for every other session. */
	walkSkills?: Array<{ id: string; name: string }>;
	/** A lecture walk's open topic given the turn's live messages, together with what the stored record already finished
	 *  (Neon review of S1, finding 2): the final problem's depth stamp, the finish check and the openers follow it. */
	walkActive?: (live: readonly LhMessage[]) => string | undefined;
	/** A lecture walk's per-topic reads: each topic's learned prerequisites (recall openers) and vocabulary finish check. */
	walkTopics?: Record<string, { openerSkills?: Array<{ id: string; name: string }>; vocabulary?: LessonVocabulary }>;
	/** Lectures first: the data the course section was built from (each skill's tier and status, the lecture, exam mode),
	 *  for tests and diagnostics. Absent for Ask. */
	sectionData?: { skills: SessionSkill[]; grounding: CourseSectionGrounding };
} | undefined {
	const record = stores.chatStore.getChat(chatId);
	const link = record?.course;
	if (!link) return undefined;
	const course = stores.courseStore.getCourse(link.courseId);
	// Ask (2026-11-25): the course's name only. No skills, no evidence read, no exam line (nothing here is paced).
	if (link.mode === "ask") return { section: coursePromptSection("ask", course?.title ?? "(deleted course)", []), mode: "ask" };
	const ctx = readContext();
	const idSet = new Set(link.skillIds);
	const weights = link.mode === "placement" ? sanitizeWeights(course?.skillWeights) : undefined;
	const placementPriorities = link.mode === "placement" ? priorities(link.skillIds, (id) => ctx.skills.get(id)?.requires ?? [], weights) : undefined;
	// class redesign phase 1: each skill's required depth and the target's conditions, read fresh every turn (a depth the
	// learner changes reaches the running session, as the exam line does); the placement test measures at its own depths
	const target = course && link.mode !== "placement" ? sessionTargetOf(course, link.skillIds, ctx.now, learnerTimeZone(chatId)) : undefined;
	const depths = course && link.mode !== "placement" ? sessionDepthsOf(course, link.skillIds, target, { now: ctx.now, timeZone: learnerTimeZone(chatId) }) : new Map<string, ResolvedDepth>();
	const conditions = course && link.mode !== "placement" ? sessionConditionsOf(course, target) : undefined;
	// the course section's one source of truth for the conditions: the target's own, else the class's, else (absent)
	// DEFAULT_FORMAT, which the section names as the default
	// lectures first (2026-12-11): each skill's tier and status, the lecture the session is filed under, and exam mode
	const lf = course && course.skills.length > 0 ? lectureFocusOf(course, partitionOf(course, { ...ctx, timeZone: learnerTimeZone(chatId) }), { ...ctx, timeZone: learnerTimeZone(chatId) }) : undefined;
	const walk = link.mode === "learn" && isTopicWalk(link);
	const walkProgress = link.mode === "learn" && link.lectureWalk ? walkProgressOf(record?.messages ?? [], link) : undefined;
	const liveLecture = course && lf && link.lectureId ? sessionLectureOf(course, lf, link.lectureId, link.lectureWalk === true, walkProgress?.done) : undefined;
	// Astra review, finding 4: a walk whose lecture left the schedule keeps its protocol, rebuilt from the session itself
	const lectureNow = liveLecture ?? (link.mode === "learn" && link.lectureWalk && walkProgress ? goneWalkLecture(record!, link, lf, walkProgress.done, (id) => ctx.skills.get(id)?.name ?? id) : undefined);
	// Astra review, finding 6: the resume recap only when the learner comes back to the walk after a break
	const sessionLecture = lectureNow && lectureNow.walk && (lectureNow.done?.length ?? 0) > 0 && walkRestarted(record?.messages ?? []) ? { ...lectureNow, restarted: true } : lectureNow;
	// Neon review of S1, finding 6: exam mode reaches a session only when it preps for THAT test: its target is the exam-mode
	// test, or (no target, e.g. a test known only through its lectures) one of its skills is in that test's scope. A session
	// whose target is another test is never told "<that test> in N days".
	const examModeHere = lf?.focus.mode === "exam" && lf.focus.daysLeft !== undefined && (target ? target.id === lf.focus.assessmentId : link.skillIds.some((id) => lf.inExamScope(id)));
	const grounding = {
		...(conditions ? { conditions } : {}),
		...(target ? { target: target.title } : {}),
		...(sessionLecture ? { lecture: sessionLecture } : {}),
		...(examModeHere ? { examModeDaysLeft: lf!.focus.daysLeft! } : {}),
		// the same next dated test studyFocus switched on (its title, not the session's target)
		...(examModeHere && lf!.focus.assessmentTitle ? { examModeTitle: lf!.focus.assessmentTitle } : {}),
	};
	// CR1 review fix 9: a check's cross-class wording only when the skill comes from another class
	const otherClass = link.mode === "check" && course ? new Set(partitionOf(course, ctx).contextCheck) : undefined;
	const skills = link.skillIds.filter((id) => ctx.skills.has(id)).map((id) => {
		const depth = depths.get(id);
		const tier = lf?.tierOf(id);
		const status = lf?.statusOf(id);
		const base = {
			...sessionSkill(id, ctx),
			...(depth ? { depth } : {}),
			...(otherClass?.has(id) ? { fromOtherClass: true } : {}),
			...(tier && tier !== "unweighed" ? { tier } : {}),
			...(status ? { status } : {}),
		};
		if (link.mode !== "placement") return base;
		const requires = (ctx.skills.get(id)?.requires ?? []).filter((r) => idSet.has(r));
		return {
			...base,
			...(requires.length > 0 ? { requires } : {}),
			...(weights && placementPriorities ? { priority: placementPriorities.get(id) } : {}),
		};
	});
	// open misses on this session's skills: practice and review retest each as a variant (owner, 2026-11-16)
	const courseProblems = link.mode === "practice" || link.mode === "review" ? (ctx.problems.get(link.courseId) ?? []) : [];
	const missed = link.mode === "practice" || link.mode === "review" ? missesForSession(openMisses(courseProblems), link.skillIds) : [];
	const recentSolved = link.mode === "practice" || link.mode === "review" ? recentSolvedForSession(courseProblems, link.skillIds) : [];
	const nameOf = (id: string) => ctx.skills.get(id)?.name ?? id;
	// WP5: a Learn session, or a Practice session on one skill, is told the vocabulary its skill owes
	// lectures first: a lecture walk's current topic (its first not finished) is the lesson's skill this turn
	const current = walk ? (skills.find((s) => s.id === walkProgress?.next) ?? skills.at(-1)) : skills[0];
	const vocabSkill = (link.mode === "learn" || (link.mode === "practice" && skills.length === 1)) ? current : undefined;
	// the finish refusal is a setting, off by default, read as the turn's agent is built: a change applies from the next turn
	const refuseFinish = link.mode === "learn" && vocabSkill !== undefined && refuseFinishSetting();
	const vocabulary = course && vocabSkill ? sessionVocabulary(course, chatId, { id: vocabSkill.id, name: vocabSkill.name }, link.mode, link.vocabulary, { refuseFinish }) : undefined;
	const lessonVocabulary = vocabulary?.lesson && walk && vocabSkill ? { ...vocabulary.lesson, skillId: vocabSkill.id } : vocabulary?.lesson;
	const coverageParts = vocabulary ? { ...(lessonVocabulary ? { vocabulary: lessonVocabulary } : {}), conceptIds: vocabulary.known } : {};
	// class redesign phase 1: where the class's files teach each skill (the section has the session read them first)
	const sources = course && link.mode !== "placement" ? skillSourcesOf(course, lectureFiles(course.id), link.skillIds) : undefined;
	const grounded = sources ? skills.map((s) => (sources.has(s.id) ? { ...s, sources: sources.get(s.id)! } : s)) : skills;
	const section = coursePromptSection(
		link.mode,
		course?.title ?? "(deleted course)",
		grounded,
		link.retest === true,
		missed.map((m) => ({
			statement: m.statement,
			skillNames: m.skills.filter((s) => link.skillIds.includes(s)).map(nameOf),
			how: MISS_HOW[m.outcome] ?? "missed it",
			date: new Date(m.at).toISOString().slice(0, 10),
		})),
		recentSolved.map((s) => ({
			statement: s.statement,
			skillNames: s.skills.filter((id) => link.skillIds.includes(id)).map(nameOf),
			date: new Date(s.at).toISOString().slice(0, 10),
		})),
		vocabulary?.section,
		grounding,
	);
	// The exam date becomes the teacher's exam line ("12 Dec 2026, 30 days left"), read fresh every turn so a changed
	// date, and each passing day, reach the sessions already running. The course's stored time note is no longer read.
	// WP8: the NEXT assessment (the old exam date reads exactly as before)
	// CR1 review fix 12: the same target (and time zone) the depth and conditions above come from; the placement test,
	// which has no target, the class's next assessment
	const exam = !course
		? undefined
		: link.mode === "placement"
			? assessmentWhen(nextAssessment(courseAssessments(course), ctx.now, learnerTimeZone(chatId)), ctx.now, learnerTimeZone(chatId))
			: sessionExamLine(course, link.skillIds, target, ctx.now, learnerTimeZone(chatId));
	// a lesson's one skill: the final problem is graded for it (core/final-problem.ts)
	// (a lecture walk: its current topic)
	const lessonSkill = current ? { id: current.id, name: current.name } : undefined;
	// the learned prerequisites of the lesson's skill: what its recall opener may test (core/final-problem.ts)
	const openersOf = (id: string) => (ctx.skills.get(id)?.requires ?? []).filter((r) => ctx.skillStates.has(r) && ctx.skills.has(r)).map((r) => ({ id: r, name: ctx.skills.get(r)!.name }));
	const openerSkills = link.mode === "learn" && current ? openersOf(current.id) : [];
	const liveDepths = () => liveSessionDepths(chatId);
	const sectionData = { skills: grounded, grounding };
	const walkSkills = walk ? skills.map((s) => ({ id: s.id, name: s.name })) : undefined;
	// Neon review of S1, finding 2: a walk's topic can change mid-turn (a finish moves it on), so the lesson reads it live:
	// the first walk topic finished neither in the stored record nor in the turn's messages, and each topic's own reads
	const walkIds = walkSkills?.map((s) => s.id) ?? [];
	const storedDone = new Set(walkProgress?.done ?? []);
	const walkActive = walk
		? (live: readonly LhMessage[]) => {
				const liveDone = new Set(walkProgressOf(live, { skillIds: walkIds, lectureWalk: true }).done);
				return walkIds.find((id) => !storedDone.has(id) && !liveDone.has(id)) ?? current?.id;
			}
		: undefined;
	const walkTopics = walk && walkSkills
		? Object.fromEntries(
				walkSkills.map((s) => {
					const openers = openersOf(s.id);
					const v = s.id === vocabSkill?.id ? vocabulary : course ? sessionVocabulary(course, chatId, s, link.mode, link.vocabulary, { refuseFinish }) : undefined;
					return [s.id, { ...(openers.length > 0 ? { openerSkills: openers } : {}), ...(v?.lesson ? { vocabulary: { ...v.lesson, skillId: s.id } } : {}) }];
				}),
			)
		: undefined;
	if (link.mode === "learn") return { section, mode: link.mode, ...(exam ? { exam } : {}), ...(lessonSkill ? { lessonSkill } : {}), ...(openerSkills.length > 0 ? { openerSkills } : {}), ...coverageParts, depths: liveDepths, ...(walkSkills ? { walkSkills } : {}), ...(walkActive ? { walkActive } : {}), ...(walkTopics ? { walkTopics } : {}), sectionData };
	const tags = skills.map((s) => ({ id: s.id, name: s.name }));
	if (link.mode === "placement") {
		const placementSkills: PlacementSkillInfo[] = skills.map((s) => ({
			id: s.id,
			name: s.name,
			requires: s.requires ?? [],
			priority: placementPriorities?.get(s.id) ?? 1,
		}));
		return { section, mode: link.mode, ...(exam ? { exam } : {}), skills: () => tags, placementSkills, sectionData };
	}
	return { section, mode: link.mode, ...(exam ? { exam } : {}), skills: () => tags, ...coverageParts, depths: liveDepths, sectionData };
}
