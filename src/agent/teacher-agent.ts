import { Agent } from "@earendil-works/pi-agent-core";
import type { AfterToolCallContext, AgentEvent, AgentMessage, AgentTool, BeforeToolCallContext, PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import { invalidInputResult, questionResult } from "./tool-execute.ts";
import { providerEventObserver } from "./provider-events.ts";
import type { Usage } from "@earendil-works/pi-ai";
import { PATHS } from "../../config.ts";
import { APP_IDENTITY, piEngineFor, type PiEngine, type ResolvedModelSpec } from "./models.ts";
import { effectivePromptSegments } from "./prompt-segments.ts";
import {
	askUserQuestionTool,
	createProberTools,
	createTeacherTools,
	type ProbeDoneContext,
	type ProberToolContext,
	type TeacherToolContext,
} from "./tools.ts";
import { practiceTools, createPracticeGate, type PracticeGate, type PracticeToolContext } from "./tools/practice.ts";
import { pluginProblemTools, isPluginProblemPoseAcknowledgment, type NativePluginProblemContribution } from "./plugin-problem-tools.ts";
import { placementProbeTool, placementRecallTool } from "./tools/course.ts";
import { placementGradeAfterReadSketchHook } from "./placement-grade.ts";
import { FINISH_LESSON_TOOL, FINISH_SESSION_TOOL, WALK_SIBLING_FINISH_REASON, walkProgressOf } from "../core/course-session.ts";
import { finishVocabularyProblem, lessonCoverageAtFinish, vocabularyRefusalText, type LessonVocabulary } from "../core/coverage-ledger.ts";
import { messagesSeenAtFinish } from "../core/learner-seen.ts";
import { hasUnreadPlacementSketch, placementProgressOf, type PlacementProgress, type PlacementSkillInfo } from "../core/placement-frontier.ts";
import { healToolRecord, withArgumentHeal } from "./tools/heal.ts";
import { sendToUserApplies, sendToUserTool } from "./tools/send-to-user.ts";
import { makeNarrationGuard, NARRATION_BLOCK_REASON, narrationGuardApplies, SEND_TO_USER_DELIVERY_RULE } from "./narration-guard.ts";
import { CLAUDE_CODE_PROVIDER } from "./claude-code/constants.ts";
import { CLAUDE_CODE_TOOL_NAMES_RULE, claudeCodeToolNamesRule } from "./claude-code/tool-names-rule.ts";
import { askSystemPrompt } from "./ask-prompt.ts";
import type { TurnSources } from "../core/materials.ts";
import { createReadTool, readTool } from "./tools/read.ts";
import { quizInputObject, quizInputProblems } from "../core/question-core.ts";
import { figureInputProblems } from "../core/figures/index.ts";
import { circuitSolveTool, figureGuideTool } from "./tools/figures.ts";
import { PLACEMENT_READ_SKETCH_ACK, readSketchTool } from "./tools/sketch.ts";
import { READ_SKETCH_TOOL, isDoubtfulReadResult, sketchIdsOf } from "../core/sketch-gate.ts";
import { QUESTION_TOOLS, TOGGLEABLE_TOOLS, type EnabledTools } from "../core/pending.ts";
import type { PluginToolContext } from "../core/plugins.ts";
import { toLlmMessages, nativeInputCause, newCheckNudgeMarker, PRACTICE_PROBLEM_TOOL, sendToUserText, type HintPageResolver, type LhMessage, type SketchImageResolver } from "../core/native-messages.ts";
import { PROSE_GATED_TOOLS, proseGateBlocks, proseGateReason, proseGateRefusedLast } from "../core/prose-gate.ts";
import { leadFloorBlocks, leadFloorReason } from "../core/lead-floor-gate.ts";
import { needsCheckNudge } from "../core/check-nudge.ts";
import { verdictGateProblem, verdictGateReason } from "../core/verdict-gate.ts";
import { VISUAL_GATE_REASON, visualGateBlocks } from "../core/visual-gate.ts";
import { SHOW_FIGURE_TOOL } from "../core/figure-show.ts";
import { createShowFigureTool } from "./tools/show-figure.ts";
import type { ChatGPTRequestCycle } from "./chatgpt-request-cycle.ts";
import { usageWasAdmitted } from "./subscription-request-cycle.ts";
import { PluginQuestionLedger, type NativePluginQuestionContribution } from "./plugin-question-tools.ts";
import { DEFAULT_LESSON_LANGUAGE, withLanguageDirective, type LessonLanguage } from "../core/language.ts";
import { paceSection, type Pace } from "../core/pace.ts";
import { difficultySection, type Difficulty } from "../core/difficulty.ts";
import { practiceGradeHook } from "./practice-grade.ts";
import { lessonGradeHook } from "./lesson-grade.ts";
import { finishGateProblem, finishGateReason, stampFinalDepth } from "../core/final-problem.ts";
import type { Depth } from "../core/depth.ts";
import { sourcesGateProblem, sourcesGateReason } from "../core/sources-gate.ts";
import { giveawayOptionProblem, giveawayOptionReason } from "../core/giveaway-option.ts";
import { makeRefusalBudget, REFUSALS_PER_GATE, REFUSALS_PER_TURN } from "./refusal-budget.ts";

/**
 * The two teaching-side agents (docs/archive/probe-teach-split.md): the PROBER and
 * the TEACHER. Same transcript, different prompts and tool sets; the
 * chat-handler constructs ONE per request off the transcript's seam
 * (probe_done = teacher) — the STATELESS per-turn engine (docs/
 * docs/archive/pi-engine-swap.md §2): the persisted record is the source of truth, the
 * agent is rebuilt from it every POST and discarded at turn end.
 *
 * Engines are injectable so tests can pass a scripted faux engine and drive
 * deterministic lessons (see tests/chat-flow.test.ts).
 *
 * System prompts are COMPOSED per agent: system-prompt.md (the shared base:
 * agent, voice, philosophy, accuracy) + every numeric-prefix fragment in
 * that agent's directory (src/agent/prompts/prober/ or
 * src/agent/prompts/teacher/), in sorted filename order, then the shared/
 * fragments as a trailing appendix (question tools, learner files,
 * formatting) — the 2026-09-27 reorder: the agent's job and method lead,
 * the mechanics trail. Joined with `---` separators.
 *
 * ONLY numeric-prefix files load — the loader enforces the convention, so
 * non-fragment documentation (README.md, …) can live in the directories
 * without ever leaking into the model's prompt.
 */

/** Which agent's prompt directory to compose. Practice (2026-10-04)
 *  composes ONLY its own directory — see prompt-segments.ts. */
/** ask (2026-11-25): the course Ask agent (agent/ask-agent.ts), built through baseAgentOptions. */
export type AgentKind = "prober" | "teacher" | "practice" | "placement" | "ask";

/** Reserve conversation builtins even when role/mechanics/settings gates hide them.
 * New builtin names must join this catalog; actual turn tools are reserved too. */
export const CONVERSATION_TOOL_NAMES = Object.freeze([
	...QUESTION_TOOLS, ...TOGGLEABLE_TOOLS, "probe_done", "read", "ls", "find", "grep",
	"plan_init", "list_sessions", "list_propositions", "problem", "conclude", sendToUserTool.name,
	// The fork's builtins: reserved so no plugin can shadow them (the actual turn's tools are reserved too, this covers the gated-out ones).
	"read_sketch", "figure_guide", "circuit_solve", "probe",
	// show_figure (owner, 2026-11-12 — core/figure-show.ts): rides every teacher, like read_sketch.
	"show_figure",
] as const);

// P2 (2026-09-19): segment discovery + override resolution live in ONE
// canonical place now — src/store/prompt-overrides.ts (listSourceSegments
// mirrors this loader's rules, shared/ included). The agent imports it for
// the static-file seam; the local fragment discovery helpers are retired.

/** Exported for tests: assert what composes into the model's prompt.
 *  Composition order: shared base → shared/ fragments (both agents, the
 *  sources-v1 seam for cross-agent doctrine) → the agent's own fragments.
 *
 *  P2 reconciliation (2026-09-19): composition is DELEGATED to the store
 *  module's effectivePromptSegments — one canonical segment-discovery
 *  rule (its listSourceSegments mirrors this loader's, now including
 *  shared/) — so per-segment OVERRIDES ride the same path: a segment
 *  whose switch is ON and whose override file exists composes the
 *  override text instead of the source. `switches` is the settings
 *  record's agent.prompts map (absent key = off), threaded per turn via
 *  AgentBuildOptions.promptSwitches; a switches-less call composes pure
 *  source (byte-identical to the pre-refactor loader — pinned in
 *  tests/prompt-overrides.test.ts). Overrides are a static-file read
 *  through config paths, not request state — the store import carries no
 *  chat/job machinery. */
export function composeInstructions(kind: AgentKind, switches?: Record<string, boolean>): string {
	const segments = effectivePromptSegments(kind, switches ?? {});
	return segments
		.map((s) => (s.enabled ? s.overrideText! : s.sourceText))
		.map((t) => t.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

// The switch-free source composition, cached per kind (module-load once).
// With promptSwitches provided, baseAgentOptions composes FRESH per turn —
// an override file written while its switch is ON must flip the next
// turn's composition; the cache serves only the switches-less path.
const composedInstructions: Record<AgentKind, string> = {
	prober: composeInstructions("prober"),
	teacher: composeInstructions("teacher"),
	practice: composeInstructions("practice"),
	placement: composeInstructions("placement"),
	ask: composeInstructions("ask"),
};

// Money channel (wave 4): the chat-handler passes a per-turn collector;
// every model call's usage lands in the chat record's turns log
// (ChatStore.appendTurnUsage). The narrow param keeps the seam honest.
export type StepUsageCollector = (usage: Usage) => void;

/** Per-request construction options (the handler wires all of these). */
export interface AgentBuildOptions {
	/** Model + stream function — tests inject a scripted faux engine. */
	engine?: PiEngine;
	callPurpose?: { background: boolean };
	requestCycle?: ChatGPTRequestCycle;
	/** The initial transcript, as pi messages (the record IS agent state). */
	messages?: AgentMessage[];
	/** Money channel: one call per model request. */
	onUsage?: StepUsageCollector;
	onGateRefusal?: (gate: string) => void;
	/** A gate would have refused, but the turn's refusal budget was spent, so the call passed (WP6). */
	onGatePass?: (gate: string) => void;
	/** Append-only reference updates before each already-scheduled internal
	 * model call. Does not schedule an extra call or interrupt live output. */
	contextUpdates?: (messages: readonly AgentMessage[]) => AgentMessage[];
	/** Validate the actual selected context after prepared/queued messages
	 * join, before dispatch. Throws through the SDK's normal failed-response
	 * lifecycle, never through the conversion seam. */
	validateContext?: (messages: readonly AgentMessage[]) => void;
	/** Tests may pass a bare tool registry to drive deterministic flows.
	 *  An explicit registry is NEVER toggle-filtered — the caller owns it. */
	tools?: Record<string, AgentTool<any>>;
	/** Server-owned per-turn resolver. Additive only; explicit tools test overrides
	 * bypass contributions entirely. No conversation identity means no factory call. */
	pluginContributions?: (context: PluginToolContext, reservedToolNames: readonly string[]) => {
		instructions: readonly string[];
		tools: readonly AgentTool<any>[];
		questionTypes?: readonly NativePluginQuestionContribution[];
		problemTypes?: readonly NativePluginProblemContribution[];
	};
	/** The resolved per-user tool toggles (core/pending EnabledTools — the
	 *  2026-09-19 P2 bridge: Platform's chat-handler passes
	 *  effective.agent.tools; the factories drop any tool explicitly false.
	 *  THE DEFINITIVE toggleable set is TOGGLEABLE_TOOLS (job tools only);
	 *  the filtering is generic, but writes validate against the list). */
	toolToggles?: EnabledTools;
	/** Per-segment system-prompt override SWITCHES (the settings record's
	 *  agent.prompts map, absent key = off — same keys the settings routes
	 *  and effectivePromptSegments use). Provided → the prompt composes
	 *  fresh per turn, honoring enabled overrides (switch on + file
	 *  exists); absent → the cached pure-source composition. */
	promptSwitches?: Record<string, boolean>;
	/** The lesson's language (fork addition): its core/language.ts
	 *  conversation directive is appended to the prompt. Absent = English. */
	language?: LessonLanguage;
	/** The session's pace and the learner's time note (fork addition, 2026-11-01 — core/pace.ts). Only the prober and the
	 *  teacher are paced; Thorough with no note adds nothing to the prompt. */
	pace?: { level: Pace; note?: string; /** A course session's exam, "14 Dec 2026, 30 days left" (core/exam-plan.ts examWhen). */ exam?: string };
	/** The session's problem difficulty (fork addition, 2026-11-07 — core/difficulty.ts). Only the practice
	 *  agent is sized by it; absent adds nothing. */
	difficulty?: Difficulty;
	/** The session's frozen `<learner>` block (fork addition, 2026-11-11 — ChatSettings.learnerProfile). Only the teacher
	 *  and the practice agent get it (not the prober, not the placement test); absent or empty adds nothing. */
	learner?: string;
	/** WP11: the session's frozen `<class-notes>` block (ChatSettings.classNotes, core/class-notes.ts): every class session
	 *  but the placement test, and Short question. After the learner block, which it overrides. Absent adds nothing. */
	classNotes?: string;
	/** The lesson's source material (fork addition): its system-prompt
	 *  section (core/materials.ts materialsPromptSection) and the lookup
	 *  tools (tools/materials.ts), added to every conversation agent. */
	materials?: { section: string; tools: AgentTool<any>[]; /** Ask conversations only: the kinds of source it can check. */ sources?: TurnSources };
	/** The Ask agent's tool names this turn (2026-11-25, agent/ask-agent.ts sets it): its prompt mentions a tool only when
	 *  it is offered (agent/ask-prompt.ts). Absent on an Ask prompt = no tools (a selection clarification). */
	askTools?: readonly string[];
	/** WP8 review 1, finding 3: the learner's time zone (the client's) for an Ask prompt's `<today>` line; absent = the
	 *  machine's own. */
	timeZone?: string;
	/** The course section (fork addition — docs/courses.md §4): a course
	 *  session's per-turn rules (core/course-session.ts), appended after
	 *  the material, and its tools (a Learn session's finish_lesson —
	 *  tools/course.ts), added to the registry. */
	course?: { section: string; tools?: AgentTool<any>[] };
	/** Sketch answers (fork addition, 2026-10-26): loads a stored sketch
	 *  page for the model projection (server/sketches.ts sketchImagesFor).
	 *  Absent → sketches reach the model as text stubs. */
	sketchImages?: SketchImageResolver;
	/** The pages a lesson hint was written from (owner, 2026-11-19): shown to the tutor with the hinted answer, until it has read them. */
	hintPages?: HintPageResolver;
	/** Native conversation identity: the existing persisted chat id, reused
	 * across reconstructed prober, teacher, and practice Agents.
	 * Debug: when set AND LH_PROVIDER_EVENTS=1, raw provider stream events
	 *  (pre-normalization) append to data/debug/provider-events/
	 *  <chatId>.jsonl via providerEventObserver — the GLM-truncation /
	 *  DeepSeek-id incident layer. Absent or env-off → no observer. */
	chatId?: string;
}

/**
 * The turn's question-stop rule (docs/archive/pi-engine-swap.md §2; Wave A
 * 2026-09-26, owner Option A): a question tool call (quiz /
 * ask_user_question) that RESOLVED — its synthetic "question posed" result
 * is not an error — ends the run: the learner's answer arrives as the next
 * POST. A call that FAILED authoring validation (error result) must NOT
 * stop the run — the model retries within the same turn, exactly the old
 * InvalidToolInputError semantics.
 *
 * Question results also carry terminate: true (tool-execute's
 * questionResult), so single-question batches stop natively at the pi
 * loop's own batch check; this finishTurn hook (0.87.1 rename of
 * shouldStopAfterTurn) is the
 * belt-and-suspenders HALF for the mixed batch (a question + other calls
 * in one message) that terminate-only semantics would let run on — the
 * learner cannot answer while a turn is in flight (per-chat 409), so a
 * cleanly-posed question MUST always end the turn. Practice's problem pose
 * has the same wait-for-the-learner contract, including mixed output/problem
 * batches; failed poses must still retry. maxTurns is gone
 * (owner ruling 2026-09-25: no maximum-agent-turns net on the teaching
 * turn).
 */
function makeQuestionStopper(kind: AgentKind) {
	return (context: {
		message: { content: Array<{ type: string; id?: string; name?: string }> };
		toolResults: Array<{ toolCallId: string; toolName?: string; isError?: boolean; details?: unknown }>;
	}): boolean => {
		// A read_sketch that left doubts open ends the turn even in a mixed batch
		// (a refused conclude beside it would otherwise let the model carry on
		// and write the paragraph the card is waiting to hold back).
		if (context.toolResults.some(isDoubtfulReadResult)) return true;
		const called = new Set(
			context.message.content
				.filter((c) => c.type === "toolCall" && c.name !== undefined && (
					(QUESTION_TOOLS as readonly string[]).includes(c.name) ||
					(kind === "practice" && c.name === PRACTICE_PROBLEM_TOOL)
				))
				.map((c) => c.id!),
		);
		if (called.size === 0) return false;
		// Stop only when every question/problem pose resolved cleanly.
		for (const result of context.toolResults) {
			if (called.has(result.toolCallId) && result.isError) return false;
		}
		return true;
	};
}

/** How many times one teacher gate may refuse within one learner turn (WP6: one shared budget, agent/refusal-budget.ts). */
export const GATE_REFUSAL_CAP = REFUSALS_PER_GATE;

/** A refusal counter for one learner turn: at most `cap` refusals per gate and `total` in all, then the call passes. */
export function makeGateRefusals(cap = GATE_REFUSAL_CAP, onRefusal?: (gate: string) => void, total = REFUSALS_PER_TURN, onPass?: (gate: string) => void) {
	return makeRefusalBudget(cap, total, { onRefusal, onPass });
}

/** The force-text step (owner, 2026-10-27): after the prose gate refuses a
 *  question, the next request is sent without the gated tools, so only text
 *  can come back; the one after it gets them back. Not on Claude Code, for
 *  now: it cannot change tools inside a live session, so each change would
 *  respawn `claude` and replay the transcript. */
const FORCE_TEXT_OFF_PROVIDERS: readonly string[] = ["claude-code"];

const hasGatedTool = (list: ReadonlyArray<{ name: string }> | undefined): boolean =>
	(list ?? []).some((t) => PROSE_GATED_TOOLS.includes(t.name));

/** The pace section for this agent: only the prober and the teacher are paced (practice and the course
 *  placement test have their own prompts); "" when there is nothing to add. */
function paceFor(kind: AgentKind, pace: AgentBuildOptions["pace"]): string {
	if (!pace || (kind !== "prober" && kind !== "teacher")) return "";
	return paceSection(kind, pace.level, pace.note, pace.exam);
}

/** The difficulty section: only the practice agent is sized by it (the teacher and the prober are not);
 *  "" when there is nothing to add. */
function difficultyFor(kind: AgentKind, difficulty: AgentBuildOptions["difficulty"]): string {
	if (!difficulty || kind !== "practice") return "";
	return difficultySection(difficulty);
}

/** The learner-profile block: the teacher and the practice agent only; "" when there is none. */
function learnerFor(kind: AgentKind, learner: string | undefined): string {
	return kind === "teacher" || kind === "practice" ? (learner ?? "") : "";
}

/** WP11: the class-notes block: every conversation agent but the placement tester; "" when there is none. */
function classNotesFor(kind: AgentKind, classNotes: string | undefined): string {
	return kind === "placement" ? "" : (classNotes ?? "");
}

/** The conversation agent's composed system prompt for one turn — the single
 *  source for the agent itself and for a side call that must read the same
 *  prompt (the clarification call, server/clarify.ts). */
export function agentSystemPrompt(
	kind: AgentKind,
	opts: Pick<AgentBuildOptions, "promptSwitches" | "language" | "materials" | "course" | "pace" | "difficulty" | "learner" | "classNotes" | "askTools" | "timeZone">,
): string {
	// Ask (2026-11-25): its own composition — no shared fragment, no lesson directive, only what this turn offers.
	if (kind === "ask") {
		const tools = opts.askTools ?? [];
		const sources = opts.materials?.sources ?? { pdf: false, other: tools.includes("material_search"), notes: tools.includes("lecture_note_search") };
		return askSystemPrompt({ caps: { tools, sources }, switches: opts.promptSwitches, language: opts.language, materials: opts.materials, course: opts.course, ...(opts.timeZone ? { timeZone: opts.timeZone } : {}), ...(opts.classNotes ? { classNotes: opts.classNotes } : {}) });
	}
	const composed = opts.promptSwitches ? composeInstructions(kind, opts.promptSwitches) : composedInstructions[kind]!;
	return withLanguageDirective(
		[composed, opts.materials?.section, opts.course?.section, paceFor(kind, opts.pace), difficultyFor(kind, opts.difficulty), learnerFor(kind, opts.learner), classNotesFor(kind, opts.classNotes)].filter(Boolean).join("\n\n"),
		opts.language ?? DEFAULT_LESSON_LANGUAGE,
		"conversation",
	);
}

/** The shared conversation-agent construction. Exported for the Ask agent (agent/ask-agent.ts), which composes its own
 *  registry and passes it in, like the factories below. */
export function baseAgentOptions(
	kind: AgentKind,
	opts: AgentBuildOptions,
	tools: AgentTool<any, any>[],
	nodeExists?: (nodeId: string) => boolean,
	practice?: {
		gate: PracticeGate;
		graphNodes: PracticeToolContext["graphNodes"];
		/** The session's skills and difficulty: a plugin-posed problem passes the same admission as a native one. */
		courseSkills?: PracticeToolContext["courseSkills"];
		difficulty?: PracticeToolContext["difficulty"];
	},
	/** The grader's hook (fork): the practice agent's runs after a conclude, a course lesson's teacher's after finish_lesson. */
	afterToolCall?: ReturnType<typeof practiceGradeHook>,
	/** A course Learn session's teacher (owner, 2026-11-13): finish_lesson waits for an answered final problem, and
	 *  plan_init for a look in the course's sources. */
	lessonGates = false,
	/** A course Learn session's vocabulary (WP5, core/coverage-ledger.ts): with its `refuse` on (a setting, off by default)
	 *  finish_lesson is refused once when a listed core term is neither introduced nor deferred; either way a clean finish
	 *  records the lesson's coverage line. Absent: the class has no coverage, nothing is checked. */
	lessonVocabulary?: LessonVocabulary,
	/** A course Learn session's required depth for its skill, read live (CR1 review fix 4): stamped on the final problem
	 *  when it is posed (core/final-problem.ts stampFinalDepth). */
	lessonDepth?: (live: readonly LhMessage[]) => Depth | undefined,
	/** A lecture walk with more than one topic (Neon review of S1, findings 1 and 2): its open topic read LIVE from the
	 *  turn's messages, and each topic's own vocabulary. The finish check, the coverage line and the final problem's depth
	 *  stamp follow the open topic (a topic finished earlier in this turn moves it on); a second finish_lesson in one
	 *  assistant message is refused (one topic per message). Absent: a one-skill lesson, `lessonVocabulary` as is. */
	lessonWalk?: { activeTopic: (live: readonly LhMessage[]) => string | undefined; vocabularyOf: (skillId: string) => LessonVocabulary | undefined },
) {
	// Practice never reaches the role fallback (the handler ALWAYS injects
	// the session's conversation engine — practice rides the same
	// conversation-spec resolution as teaching); the cast keeps AgentKind
	// ("practice" is not a ModelRole) honest about that.
	const engine = opts.engine ?? piEngineFor(kind as "prober" | "teacher");
	const stopper = makeQuestionStopper(kind);
	const forceText = kind === "teacher" && !FORCE_TEXT_OFF_PROVIDERS.includes(engine.model.provider);
	// Upstream's narration guard (v0.5.0) rides beside the fork's prose gate: its delivery rule is
	// appended to the conversation prompt when it applies, its hooks are chained below.
	const narrationGuard = narrationGuardApplies(kind, engine.model, opts.tools !== undefined);
	const narrationHooks = narrationGuard ? makeNarrationGuard() : undefined;
	const composedPrompt = agentSystemPrompt(kind, opts);
	// Appended in order: the narration rule (teacher), then the claude-code tool-name rule (every kind, claude-code only).
	const builtinPrompt = [
		composedPrompt,
		narrationGuard ? SEND_TO_USER_DELIVERY_RULE : undefined,
		engine.model.provider === CLAUDE_CODE_PROVIDER
			? kind === "ask"
				// Ask's examples are its own tools; with none there is nothing to name
				? opts.askTools?.length ? claudeCodeToolNamesRule(opts.askTools.slice(0, 2)) : undefined
				: CLAUDE_CODE_TOOL_NAMES_RULE
			: undefined,
	].filter((part): part is string => part !== undefined).join("\n\n---\n\n");
	// The fork's own builtins join the registry BEFORE it is bound and reserved below, so plugins can neither shadow
	// them nor lose them. read_sketch (Android plan M2) rides EVERY agent, always — practice builds its own (it shares
	// the conclude gate). A caller-owned registry (opts.tools — the tests') is never touched.
	// Ask (2026-11-25) takes no sketch input, so it has nothing to read.
	if (!opts.tools && kind !== "ask" && !tools.some((t) => t.name === READ_SKETCH_TOOL)) {
		tools = [
			...tools,
			...Object.values(
				healToolRecord({
					read_sketch: readSketchTool({
						known: () => sketchIdsOf(opts.messages ?? []),
						...(kind === "placement" ? { ack: PLACEMENT_READ_SKETCH_ACK } : {}),
					}),
				}),
			),
		];
	}
	// show_figure (owner, 2026-11-12 — core/figure-show.ts) rides the teacher, always: a finished visual/demo stays
	// hidden until it is called. It reads the RUN's history (the agent's state), so a figure handed in mid-run is found.
	if (!opts.tools && kind === "teacher" && !tools.some((t) => t.name === SHOW_FIGURE_TOOL)) {
		tools = [...tools, ...Object.values(healToolRecord({ show_figure: createShowFigureTool({ messages: () => agent.state.messages }) }))];
	}
	if (opts.materials) tools = [...tools, ...opts.materials.tools];
	if (opts.course?.tools) tools = [...tools, ...opts.course.tools];
	// Bind native read and preserve the kind/model-aware Claude output gate
	// before resolving additive plugins. Explicit registries remain caller-owned.
	const builtinTools = [
		...tools.map((tool) => tool.name === "read" && tool.execute === readTool.execute
			? { ...tool, execute: createReadTool(engine.model).execute as AgentTool<any>["execute"] }
			: tool),
		...(sendToUserApplies(kind, engine.model, opts.tools !== undefined)
			? [withArgumentHeal(sendToUserTool)]
			: []),
	];
	const contributions = kind !== "placement" && kind !== "ask" && opts.tools === undefined && opts.chatId && opts.pluginContributions
		? opts.pluginContributions({ chatId: opts.chatId, agent: kind }, [...CONVERSATION_TOOL_NAMES, ...builtinTools.map(tool => tool.name)])
		: undefined;
	const questionLedger = contributions?.questionTypes?.length && opts.chatId
		? new PluginQuestionLedger(contributions.questionTypes, opts.chatId, nodeExists) : undefined;
	const problemTools = kind === "practice" && practice && opts.chatId
		? pluginProblemTools(contributions?.problemTypes ?? [], opts.chatId, practice.gate, practice.graphNodes, { courseSkills: practice.courseSkills, difficulty: practice.difficulty }) : [];
	// Never replace the builtin prompt or tools, or mutate an already-running Agent.
	const systemPrompt = contributions?.instructions.length
		? [builtinPrompt, ...contributions.instructions].join("\n\n---\n\n")
		: builtinPrompt;
	const agentTools = contributions ? [...builtinTools, ...contributions.tools, ...(questionLedger?.tools ?? []), ...problemTools] : builtinTools;
	// The force-text step (fork): after the prose gate refuses a question, hide the gated tools for one request, then give
	// the whole registry back (contributions included, so a plugin's tools are never lost to it).
	let nudged = false;
	const forceTextUpdate = (turn: PrepareNextTurnContext) => {
		if (!hasGatedTool(agentTools)) return undefined;
		const hidden = !hasGatedTool(turn.context.tools);
		const refused = proseGateRefusedLast(turn.context.messages);
		if (refused && !hidden) {
			return { context: { ...turn.context, tools: (turn.context.tools ?? []).filter((t) => !PROSE_GATED_TOOLS.includes(t.name)) } };
		}
		if (!refused && hidden) return { context: { ...turn.context, tools: agentTools } };
		return undefined;
	};
	// Debug recorder (owner, 2026-10-04): raw provider events when
	// LH_PROVIDER_EVENTS=1 and the caller handed a chatId; undefined is
	// the normal no-observer path (tests, env-off).
	const providerEvents = opts.chatId ? providerEventObserver(opts.chatId, kind) : undefined;
	const seenInputs = new Set((opts.messages ?? []).map((m) => (m as { id?: string }).id).filter(Boolean));
	const agent = new Agent({
		identity: APP_IDENTITY,
		sessionId: opts.chatId,
		initialState: {
			systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			tools: agentTools,
			messages: opts.messages ?? [],
		},
		streamFn: engine.streamFn,
		...(providerEvents ? { onProviderStreamEvent: providerEvents } : {}),
		// All hooks share the SDK's one beforeToolCall, and none overwrites another. In order: the prose gate (owner,
		// 2026-10-25 — core/prose-gate.ts: the TEACHER's quiz/explain is refused when nothing visible reached the learner
		// since his last graded answer; the refusal is an error result the model retries on, in the same turn), the lead
		// floor (owner, 2026-11-10 — core/lead-floor-gate.ts: a miss needs a real explanation, not a one-line filler) and
		// the visual gate (core/visual-gate.ts: a plan that calls for a picture gets it dispatched before the first teach
		// question); then upstream's narration guard (narration-marked thinking is not delivery); then the plugin
		// question ledger's exact-occurrence binding, which never refuses.
		...(kind === "teacher" || kind === "placement" || questionLedger || narrationHooks ? (() => {
			// One refusal budget for every gate below, the narration guard included (WP6 — agent/refusal-budget.ts): at most
			// REFUSALS_PER_GATE per gate and REFUSALS_PER_TURN in all, then calls pass. Turn-local: the agent is built once per turn.
			const refuse = makeGateRefusals(GATE_REFUSAL_CAP, opts.onGateRefusal, REFUSALS_PER_TURN, opts.onGatePass);
			// WP5 review 2: the vocabulary refusal of one assistant message, shown to every finish_lesson call in it. The
			// allowance of one is per lesson, counted in SETTLED refusals (vocabularyRefusedBefore): two calls in one message
			// are prepared before either result exists, so they are one refusal event and both get it.
			const vocabularyRefusalOf = new WeakMap<object, { block: true; reason: string }>();
			// a walk: the open topic's vocabulary; else the lesson's one
			const vocabularyAt = (live: readonly LhMessage[]): LessonVocabulary | undefined => {
				if (!lessonWalk) return lessonVocabulary;
				const topic = lessonWalk.activeTopic(live);
				return topic !== undefined ? lessonWalk.vocabularyOf(topic) : undefined;
			};
			return {
				beforeToolCall: async (call: BeforeToolCallContext, signal?: AbortSignal) => {
					const { assistantMessage, toolCall, context } = call;
					if (kind === "placement" && (toolCall.name === "probe" || toolCall.name === "recall" || toolCall.name === FINISH_SESSION_TOOL)) {
						const unread = hasUnreadPlacementSketch(context.messages as unknown as LhMessage[]);
						if (unread) {
							opts.onGateRefusal?.("placement-sketch");
							return {
								block: true,
								reason: `A sketch (${unread.sketchId}) is attached to the learner's last answer — call read_sketch on it first before posing the next question or finishing.`,
							};
						}
					}
					if (kind === "teacher") {
						// Neon review of S1, finding 1: a lecture walk finishes ONE topic per assistant message. Sibling finish calls
						// are prepared before either result exists, so a second would pass the gates on the first one's final
						// problem. Not capped (a capped budget would let it through) and, like every topic refusal, no attempt.
						if (lessonGates && lessonWalk && toolCall.name === FINISH_LESSON_TOOL) {
							const at = assistantMessage.content.findIndex((b) => b.type === "toolCall" && b.id === toolCall.id);
							if (assistantMessage.content.slice(0, at < 0 ? 0 : at).some((b) => b.type === "toolCall" && b.name === FINISH_LESSON_TOOL)) {
								return { block: true, reason: WALK_SIBLING_FINISH_REASON };
							}
						}
						const refused =
							refuse("prose", proseGateBlocks(context.messages, assistantMessage, toolCall.id, toolCall.name), proseGateReason(toolCall.name))
							?? refuse("lead-floor", leadFloorBlocks(context.messages, assistantMessage, toolCall.id, toolCall.name), leadFloorReason(toolCall.name))
							?? refuse(
								"visual",
								visualGateBlocks(context.messages, toolCall.name, (context.tools ?? []).map((t) => t.name), assistantMessage, toolCall.id),
								VISUAL_GATE_REASON,
							);
						if (refused) return refused;
						// The give-away option check (WP6 — core/giveaway-option.ts): a correct option far longer than the others.
						const giveaway = giveawayOptionProblem(toolCall.name, call.args);
						const giveawayRefused = giveaway ? refuse("giveaway-option", true, giveawayOptionReason(giveaway)) : undefined;
						if (giveawayRefused) return giveawayRefused;
						// The verdict gate (owner, 2026-11-14 — core/verdict-gate.ts): after a miss the next question stays on the node.
						const verdictProblem = verdictGateProblem(context.messages, assistantMessage, toolCall.name, call.args);
						const verdictRefused = verdictProblem ? refuse("verdict", true, verdictGateReason(verdictProblem)) : undefined;
						if (verdictRefused) return verdictRefused;
						// The finish gate (owner, 2026-11-13 — core/final-problem.ts): a course lesson finishes only after an
						// answered final problem. Same refusal cap as the gates above.
						const finishProblem = lessonGates ? finishGateProblem(context.messages, toolCall.name, toolCall.id) : null;
						const finishRefused = finishProblem ? refuse("finish", true, finishGateReason(finishProblem)) : undefined;
						if (finishRefused) return finishRefused;
						// The vocabulary check (WP5): once per lesson at most, on its own gate and allowance (agent/refusal-budget.ts), so it
						// never spends a refusal of the final-problem requirement. It counts only what had reached the learner when the call
						// was made: this message's prose, not its sibling calls, which have not settled yet (core/learner-seen.ts).
						// A setting, off by default (general.refuseFinishWithUnintroducedTerms, read into lessonVocabulary.refuse).
						const finishVocabulary = lessonGates && toolCall.name === FINISH_LESSON_TOOL ? vocabularyAt(context.messages as unknown as LhMessage[]) : undefined;
						if (lessonGates && finishVocabulary?.refuse === true && toolCall.name === FINISH_LESSON_TOOL) {
							const sibling = vocabularyRefusalOf.get(assistantMessage);
							if (sibling) return sibling;
							let missing: ReturnType<typeof finishVocabularyProblem> = null;
							try {
								const seen = messagesSeenAtFinish(context.messages as unknown as LhMessage[], assistantMessage as unknown as LhMessage);
								missing = finishVocabularyProblem(finishVocabulary, seen, call.args);
							} catch {
								missing = null; // nothing in one chat may break a lesson turn: an unreadable transcript refuses nothing
							}
							const vocabularyRefused = missing ? refuse("vocabulary", true, vocabularyRefusalText(missing)) : undefined;
							if (vocabularyRefused) {
								vocabularyRefusalOf.set(assistantMessage, vocabularyRefused);
								return vocabularyRefused;
							}
						}
						// The sources gate (owner, 2026-11-13 — core/sources-gate.ts): the plan of a course lesson comes after a look
						// in the course's sources.
						const sourcesProblem = lessonGates
							? sourcesGateProblem(context.messages, toolCall.name, call.args, (context.tools ?? []).map((t) => t.name), assistantMessage, toolCall.id)
							: null;
						const sourcesRefused = sourcesProblem ? refuse("sources", true, sourcesGateReason(sourcesProblem)) : undefined;
						if (sourcesRefused) return sourcesRefused;
						// CR1 review fix 4: the final problem carries the depth it is asked at, from the moment it is posed
						if (lessonGates && lessonDepth) {
							try {
								// a walk: the depth of the topic open NOW (one finished earlier in this turn moves it on)
								stampFinalDepth(toolCall, lessonDepth(context.messages as unknown as LhMessage[]));
							} catch {
								/* a depth that cannot be read stamps nothing; the finish falls back to the live depth */
							}
						}
					}
					const guarded = await narrationHooks?.beforeToolCall?.(call, signal);
					// the narration guard spends the same budget (WP6)
					const narrated = guarded?.block ? refuse("narration", true, guarded.reason ?? NARRATION_BLOCK_REASON) : undefined;
					if (narrated) return narrated;
					questionLedger?.validatedCall(call);
					return undefined;
				},
			};
		})() : {}),
		// The narration guard's after-hook only notes a delivery and overrides nothing, so a grader hook beside it (a
		// course lesson's teacher) still decides the result. Also guards finish_session against double closing summaries.
		afterToolCall: async (call: AfterToolCallContext, signal?: AbortSignal) => {
			if (call.toolCall.name === FINISH_SESSION_TOOL && !call.isError) {
				const at = call.assistantMessage.content.findIndex((b) => b.type === "toolCall" && b.id === call.toolCall.id);
				const before = call.assistantMessage.content.slice(0, at < 0 ? call.assistantMessage.content.length : at);
				let proseLen = 0;
				for (const b of before) {
					if (b.type === "text") proseLen += b.text.trim().length;
					const sent = sendToUserText(b);
					if (sent) proseLen += sent.trim().length;
				}
				if (proseLen >= 120) {
					return {
						content: [{ type: "text", text: "Logged: the session is finished. You already gave your closing summary — end your turn with no further text or tool calls." }],
					};
				}
			}
			const noted = await narrationHooks?.afterToolCall?.(call, signal);
			const after = (await afterToolCall?.(call, signal)) ?? noted;
			// WP5: a clean finish records what the lesson covered of its listed terms, fixed as of now (the lesson result reads
			// it back, so later lessons never change it); counted exactly as the vocabulary check counts.
			// (a lecture walk: the vocabulary of the topic this finish names, which is the open one: finish_lesson refuses any other)
			const named = (call.toolCall.arguments as { skillId?: unknown } | undefined)?.skillId;
			const finishedVocabulary = !lessonWalk ? lessonVocabulary : typeof named === "string" ? lessonWalk.vocabularyOf(named) : undefined;
			if (lessonGates && finishedVocabulary && call.toolCall.name === FINISH_LESSON_TOOL && !(after?.isError ?? call.isError)) {
				let coverage: ReturnType<typeof lessonCoverageAtFinish> = null;
				try {
					coverage = lessonCoverageAtFinish(finishedVocabulary, messagesSeenAtFinish(call.context.messages as unknown as LhMessage[], call.assistantMessage as unknown as LhMessage), call.toolCall.arguments);
				} catch {
					coverage = null; // no line rather than a broken finish
				}
				if (coverage) {
					const details = after?.details ?? call.result.details;
					return { ...(after ?? {}), details: { ...(details && typeof details === "object" ? details : {}), coverage } };
				}
			}
			return after;
		},
		// 0.87.1: shouldStopAfterTurn → finishTurn. Same call point (after
		// tool results attach, before turn_end) and `{ action: "end" }` still
		// exits BEFORE the steering poll — the parked-marker stranding our
		// Wave C registerLiveAgent-before-runPiTurn design depends on.
		// undefined preserves normal scheduling (the old boolean false).
		finishTurn: (turn) => {
			// End a teaching turn with a check (owner, 2026-11-18 — core/check-nudge.ts): a text-only stop that replies to a teach answer gets ONE
			// hidden reminder per run, handed to pi as a follow-up, so the run continues at its own stop instead of ending with nothing to answer.
			if (!nudged && kind === "teacher" && hasGatedTool(agentTools) && needsCheckNudge(agent.state.messages, turn.message)) {
				nudged = true;
				agent.followUp(newCheckNudgeMarker() as unknown as AgentMessage);
				return undefined;
			}
			// A plugin question's acknowledgment (or a plugin problem's pose) ends the run, like a native question.
			if (turn.toolResults.some(result => questionLedger?.isAcknowledgment(result) || (kind === "practice" && isPluginProblemPoseAcknowledgment(result))) || stopper(turn)) return { action: "end" };
			// The forced text-only reply is in: one more request, tools back.
			if (
				forceText &&
				hasGatedTool(agentTools) &&
				!hasGatedTool(turn.context.tools) &&
				turn.message.stopReason === "stop" &&
				turn.message.content.some((b) => b.type === "text" && b.text.trim().length > 0) &&
				!turn.message.content.some((b) => b.type === "toolCall")
			)
				return { action: "continue" };
			return undefined;
		},
		// Wave C (2026-09-26, owner correction same day): markers handed to a
		// live run drain from pi's STEERING queue — the lesson loop is one
		// continuous teach→quiz→teach run, so delivery must inject at turn
		// boundaries INSIDE the run, not wait for it to stop (follow-ups).
		// "all" joins every handed marker at one boundary, matching the idle
		// wake's carry-everything semantics (the default "one-at-a-time"
		// would spend one teacher turn per marker).
		steeringMode: "all",
		// Wave B (owner-approved 2026-09-26): the model-facing conversion is
		// THE app seam — markers flatten to their canonical user text
		// (HANDOFF_TEXT / steer text, all single-sourced),
		// UI-only markers (plan-block) drop, the app's id fields strip, and
		// an abort's dangling question call gets its INTERRUPTED result. It
		// must never throw (pi's convertToLlm contract).
		convertToLlm: (messages) => toLlmMessages(messages, { sketchImage: opts.sketchImages, ...(opts.hintPages ? { hintPages: opts.hintPages } : {}) }),
		// Two sources may change the next request, and neither may silence the other (the later of two spreads would):
		// the force-text step (fork) and upstream's side-conversation updates (new exchanges appended before the request).
		...(forceText || opts.contextUpdates ? { prepareNextTurnWithContext: (turn: PrepareNextTurnContext) => {
			const forced = forceText ? forceTextUpdate(turn) : undefined;
			const messages = opts.contextUpdates?.((forced?.context ?? turn.context).messages as AgentMessage[]) ?? [];
			if (!forced && messages.length === 0) return undefined;
			return { ...(forced ?? {}), ...(messages.length ? { messages } : {}) };
		} } : {}),
		prepareRequest: (request) => {
			if (opts.callPurpose) {
				let learner = false, automatic = false;
				const messages = request.context.messages;
				for (const message of messages) {
					const id = (message as { id?: string }).id;
					const cause = nativeInputCause(message, messages.slice(0, messages.indexOf(message)));
					if (cause === "neutral") continue;
					if (id && seenInputs.has(id)) continue;
					if (id) seenInputs.add(id);
					if (cause === "learner" && id) learner = true;
					else automatic = true; // missing/unrecognized identity never grants foreground
				}
				if (automatic) opts.callPurpose.background = true;
				else if (learner) opts.callPurpose.background = false;
			}
			opts.requestCycle?.prepare(request);
			try { opts.validateContext?.(request.context.messages); }
			catch (error) {
				opts.requestCycle?.rejectLocalRequest();
				throw error;
			}
		},
	});
	questionLedger?.bind(agent);
	if (opts.onUsage) {
		agent.subscribe((event: AgentEvent) => {
			if (event.type === "message_end" && event.message.role === "assistant" && "usage" in event.message) {
				// A cancelled call is not a billed step (partial/estimated
				// usage on an aborted message is not money spent).
				if (event.message.stopReason === "aborted" || !usageWasAdmitted(event.message.usage) || (opts.requestCycle && !opts.requestCycle.acceptsUsage(event.message))) return;
				opts.onUsage!(event.message.usage);
			}
		});
	}
	return agent;
}

/**
 * The PROBER (agent A): the quizzing tool (quiz, or explain under free
 * recall — no nodeId either way) + ask + probe_done, lean on
 * probing doctrine. Its whole job is bracketing the learner's edge and
 * concluding with the assessment (probe_done) — which also queues the
 * handoff wake (see tools/probe.ts) and is the transcript seam the
 * handler keys teacher construction on.
 */
export function createProberAgent(ctx: ProberToolContext, opts: AgentBuildOptions = {}) {
	return baseAgentOptions("prober", opts, Object.values(createProberTools(ctx, opts.toolToggles)));
}

/** A lecture walk's live topic reads for the lesson gates (Neon review of S1, findings 1 and 2): the open topic from the
 *  given messages (the lesson's own reader, else the first topic not finished in them) and each topic's vocabulary.
 *  Undefined for a one-skill lesson. */
function lessonWalkOf(lesson: TeacherToolContext["lesson"]): Parameters<typeof baseAgentOptions>[9] {
	const skills = lesson?.walkSkills;
	if (!lesson || !skills || skills.length < 2) return undefined;
	const link = { skillIds: skills.map((s) => s.id), lectureWalk: true };
	return {
		activeTopic: lesson.activeTopic ?? ((live) => walkProgressOf(live, link).next),
		vocabularyOf: (id) => lesson.walkTopics?.[id]?.vocabulary ?? (lesson.vocabulary?.skillId === id ? lesson.vocabulary : undefined),
	};
}

/**
 * The TEACHER (agent B): enters at planning (the probe is already
 * concluded — its assessment is in the transcript), owns plan_init and the
 * full toolset (teach questions with validated nodeId, the map, research,
 * demos).
 */
export function createTeacherAgent(
	// Optional so tests can construct a bare mock-driven agent (no storage
	// wiring): without ctx the tools fall back to the validation-free
	// question set. The handler ALWAYS passes ctx (the composition root).
	ctx?: TeacherToolContext,
	opts: AgentBuildOptions = {},
) {
	const tools = opts.tools ?? (ctx ? createTeacherTools(ctx, opts.toolToggles) : bareQuestionTools());
	// A course lesson (owner, 2026-11-13): the grader rates the final problem when finish_lesson goes through.
	const gradeHook = ctx?.lesson ? lessonGradeHook(ctx.lesson) : undefined;
	return baseAgentOptions("teacher", opts, Object.values(tools), ctx
		? nodeId => ctx.chatStore.getChat(ctx.chatId)?.tree?.nodes.some(node => node.id === nodeId) ?? false
		: undefined, undefined, gradeHook, ctx?.lesson !== undefined, ctx?.lesson?.vocabulary, ctx?.lesson?.depth, lessonWalkOf(ctx?.lesson));
}

/** The bare teach question set (tests, bare agents): quiz with the shared
 *  authoring refinement (quizInputProblems, run in execute — returns an
 *  invalidInputResult isError result the model retries on, pi 1.0
 *  convention) but NO per-session nodeId check (no record to read),
 *  plus ask. */
export function bareQuestionTools(): Record<string, AgentTool<any>> {
	// A typed const (not an inline literal): the specific AgentTool typing
	// gives execute its precise Static input; heterogeneous records take
	// AgentTool<any>, whose loose Static would smudge it to unknown.
	const quiz: AgentTool<typeof quizInputObject> = {
		name: "quiz",
		label: "quiz",
		description: "Ask the learner a graded question.",
		parameters: quizInputObject,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = [...quizInputProblems(input), ...figureInputProblems(input)];
			if (problems.length > 0) return invalidInputResult("quiz", problems);
			return questionResult();
		},
	};
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the bare quiz carried NO prepareArguments at all — not even the
	// options-unwrap; now it gets the full standard heal like every tool.
	return healToolRecord({
		quiz,
		ask_user_question: askUserQuestionTool,
		figure_guide: figureGuideTool,
		circuit_solve: circuitSolveTool,
	});
}

/**
 * The PRACTITIONER (practice sessions, owner design 2026-10-04): built
 * from turn 1 of a kind:"practice" session — no prober→teacher split,
 * no plan tools, no question tools. Its ENTIRE registry is
 * problem + conclude (tools/practice.ts); the doctrine prompt
 * (prompts/practice/) carries the method. A successful problem pose ends
 * the run, natively for a problem-only batch and via the shared stop hook
 * for a mixed batch (including caller-injected legacy output tools).
 * Practice uses ordinary final prose, not the explicit output tool.
 */
export function createPracticeAgent(ctx: PracticeToolContext, opts: AgentBuildOptions = {}) {
	// The practice grader (owner, 2026-11-09): a concluded problem's per-skill grades come from a second model, written into the conclude result.
	const gradeHook = ctx.courseSkills ? practiceGradeHook({ courseSkills: ctx.courseSkills, ...(ctx.difficulty ? { difficulty: ctx.difficulty } : {}), ...(ctx.sessionModel ? { sessionModel: ctx.sessionModel } : {}) }) : undefined;
	// Explicit test registries bypass all builtin construction and contributions.
	if (opts.tools !== undefined) return baseAgentOptions("practice", opts, Object.values(opts.tools), undefined, undefined, gradeHook);
	const gate = createPracticeGate(ctx);
	return baseAgentOptions("practice", opts, Object.values(practiceTools(ctx, gate)), undefined,
		{ gate, graphNodes: ctx.graphNodes, courseSkills: ctx.courseSkills, difficulty: ctx.difficulty }, gradeHook);
}

/**
 * The PLACEMENT TESTER (course placement test, owner 2026-10-25): a
 * conversation session built from turn 1 like practice — no probe→teach
 * split, no plan. Its registry is the skill-tagged multiple-choice probe
 * (tools/course.ts) + ask; its doctrine is prompts/placement/ plus the
 * course section. The answers are the evidence (core/mastery.ts).
 */
export function createPlacementAgent(
	ctx: {
		skills: () => ReadonlyArray<{ id: string; name: string }>;
		placementSkills?: readonly PlacementSkillInfo[];
		sessionModel?: ResolvedModelSpec;
	},
	opts: AgentBuildOptions = {},
) {
	let liveMessages: () => LhMessage[] = () => (opts.messages ?? []) as unknown as LhMessage[];
	const getProgress = (): PlacementProgress | undefined => (ctx.placementSkills ? placementProgressOf(liveMessages(), ctx.placementSkills) : undefined);
	const tools = opts.tools ?? healToolRecord({
		probe: placementProbeTool(ctx.skills, getProgress),
		recall: placementRecallTool(ctx.skills, getProgress),
		ask_user_question: askUserQuestionTool,
		figure_guide: figureGuideTool,
		circuit_solve: circuitSolveTool,
	});
	const gradeHook = ctx.placementSkills
		? placementGradeAfterReadSketchHook({ placementSkills: ctx.placementSkills, sessionModel: ctx.sessionModel })
		: undefined;
	const agent = baseAgentOptions("placement", opts, Object.values(tools), undefined, undefined, gradeHook);
	liveMessages = () => agent.state.messages as unknown as LhMessage[];
	return agent;
}

export type ProberAgent = ReturnType<typeof createProberAgent>;
export type TeacherAgent = ReturnType<typeof createTeacherAgent>;
export type PracticeAgent = ReturnType<typeof createPracticeAgent>;
export type PlacementAgent = ReturnType<typeof createPlacementAgent>;
export type TeachingAgent = ProberAgent | TeacherAgent | PracticeAgent | PlacementAgent;

