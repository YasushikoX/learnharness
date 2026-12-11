/**
 * Class redesign phase 1 (council/class-logic/PLAN.md, spec §3): what a class session is told about DEPTH, the exam's
 * CONDITIONS and FORMAT, and the class's own SOURCES for each skill. PURE, browser-safe. The course section
 * (core/course-session.ts) renders these blocks; the per-depth text lives here so the teacher's and the practice agent's
 * base prompts stay readable.
 *
 * Owner rules (Jake, 2026-11-30): when unsure, over-teach rather than under-teach (an estimated depth or a struggling
 * learner leans deeper); ask like the profs do (the format follows the class's real exams); everything comes from the
 * class's files (sessions read the cited pages before they teach or ask).
 *
 * Every input is optional: no depth, no conditions and no sources still render a sensible section.
 */

import { DEFAULT_FORMAT, DEPTH_LABELS, type Depth, type DepthSource, type ExamConditions, type FormatMix, type ResolvedDepth } from "./depth.ts";
import { sanitizeFormatMix } from "./depth-data.ts";
import { courseLectures, type FileForLectures } from "./lectures.ts";

// ─── source pointers ─────────────────────────────────────────────────────────

/** Where the class's files teach one skill: the skill map's cite (WP9 `skillCites`, "Lecture 3 slides p. 4-7") and the
 *  lectures it is placed in, with their files (ids for `material_read`, names for the reader). */
export interface SkillSources {
	cite?: string;
	lectures?: Array<{ title: string; materials: Array<{ id: string; name: string }> }>;
}

/** The most lectures, and files per lecture, one skill's pointer lists (the prompt stays short; the tools find the rest). */
export const SOURCE_LECTURES_MAX = 3;
export const SOURCE_FILES_MAX = 4;

/** Each skill's source pointers in a class, from its stored cites and lectures. Pure. A skill with nothing linked is
 *  left out of the map. */
export function skillSourcesOf(
	course: { skillCites?: Record<string, string>; lectures?: unknown; language?: string },
	files: readonly FileForLectures[],
	skillIds: readonly string[],
): Map<string, SkillSources> {
	const names = new Map(files.map((f) => [f.id, f.name]));
	const lectures = courseLectures(course, files);
	const out = new Map<string, SkillSources>();
	for (const id of skillIds) {
		const cite = course.skillCites?.[id]?.trim();
		const placed = lectures
			.filter((l) => l.skillIds.includes(id))
			.slice(0, SOURCE_LECTURES_MAX)
			.map((l) => ({
				title: l.n !== undefined && !/\d/.test(l.title) ? `${l.n}: ${l.title}` : l.title,
				materials: l.materialIds.flatMap((m) => (names.has(m) ? [{ id: m, name: names.get(m)! }] : [])).slice(0, SOURCE_FILES_MAX),
			}));
		if (!cite && placed.length === 0) continue;
		out.set(id, { ...(cite ? { cite } : {}), ...(placed.length > 0 ? { lectures: placed } : {}) });
	}
	return out;
}

/** One skill's pointers as one line of the SOURCES block. */
export function sourcesText(s: SkillSources | undefined): string {
	const parts: string[] = [];
	if (s?.cite) parts.push(`the skill map cites "${s.cite}"`);
	for (const l of s?.lectures ?? []) {
		const files = l.materials.map((m) => `${m.id} "${m.name}"`).join(", ");
		parts.push(`lecture "${l.title}"${files ? ` (files: ${files})` : " (no files linked)"}`);
	}
	return parts.length > 0 ? parts.join(" · ") : "no pages linked yet: search the class's files for it (`material_search`)";
}

// ─── depth ───────────────────────────────────────────────────────────────────

/** "Apply (estimated)", "Recall (from the exams: Exam 2024 task 3 asks to state it)", "Derive (the learner set it)". */
export function depthTag(d: ResolvedDepth): string {
	const label = DEPTH_LABELS[d.depth];
	const why = d.reason ? `: ${d.reason.replace(/\s+/g, " ").trim()}` : "";
	if (d.source === "learner") return `${label} (the learner set it${why})`;
	if (d.source === "exams") return `${label} (from the class's exams${why})`;
	return `${label} (estimated${why})`;
}

/** The depths in one line, for the block's head. */
const DEPTH_SCALE = "recognize < recall < apply < derive";

/** The lesson's ordinary check tools, as the depth rules name them. Never `explain` type "recall": that type is only
 *  the opener on an EARLIER, learned skill (agent/tools.ts explainScopeProblem), never a check on the lesson's own. */
export const LESSON_CHECK_TOOLS = "the lesson's check tool (`quiz`, or `explain` with type \"check\" when `explain` takes checks)";

/** How a LESSON teaches at each depth (the teacher). `derive` is the full method of the base prompt. No absolute bans:
 *  what the exam does not require is said as such, and comes in briefly when the depth is estimated or the learner
 *  struggles (owner: over-teach rather than under-teach). */
export const LESSON_DEPTH_RULES: Record<Depth, string> = {
	derive:
		"DERIVE: the full method above. Build from the unconditional truths and let the learner discover each step (the planning section's minimal tree, every step checked). The final problem asks them to derive, prove or explain why, the way the class's exams do.",
	apply:
		"APPLY: teach the class's method for USING it, directly. (1) The cue: when this method applies and how to tell such a task. (2) ONE worked example from the class's own material (a lecture example, a homework or past-exam item), in the class's notation, each step with its reason in a line. (3) The learner solves one themselves. Teach prerequisites only as far as this problem needs them. The plan is that short path (cue, worked example, their solve, then a second case if the first was shaky), not a first-principles tree. The exam does not require the derivation: include the why briefly when the depth is estimated or the learner struggles. The final problem is a fresh task of the kind the exams set, solved by the method.",
	recall:
		`RECALL: the learner must state it from memory (a definition, formula, fact, list or name). Chunk it into small pieces, give each a memory hook (a picture, a contrast with its neighbour, a mnemonic, where it shows up in the class), and run quick retrieval checks with ${LESSON_CHECK_TOOLS} at level "recall", with something else in between, each in a fresh wording. Never type "recall" for them: that type is only the opener on an earlier skill. The exam does not require a derivation: give where it comes from in a line or two when the depth is estimated or the learner struggles, since a fact with its reason sticks. The final problem asks them to state or write it out unaided, from a fresh cue.`,
	recognize:
		`RECOGNIZE: the learner must tell what it is when they meet it. Teach what it is and how to tell it apart from its neighbours (the cue that separates them), with one example and one near-miss from the class's material. Check with ${LESSON_CHECK_TOOLS}: at least one check that makes them tell it apart in a fresh case (never one the text just answered), and more when they wobble. The exam does not require a procedure or a derivation: show how it is used briefly when the depth is estimated or the learner struggles. The final problem asks them to identify or pick it among close alternatives.`,
};

/** How PRACTICE and checks pose items at each depth. The format mix of the class's exams (QUESTION FORMAT) decides
 *  multiple choice versus open response at every depth. */
export const PRACTICE_DEPTH_RULES: Record<Depth, string> = {
	recognize:
		"recognize: items that make them tell it apart (which concept, case or method applies here, and why not the neighbour), in the exam's format mix (a recognize item can be open response: \"Which … applies here, and why?\"). The exam does not require computing or deriving it: add a short use of it when the depth is estimated or the learner struggles.",
	recall:
		"recall: items that ask them to state it from memory (the definition, formula, fact or list) from a fresh cue that does not give it away. The exam does not require a derivation or a long computation: add one when the depth is estimated or the learner struggles.",
	apply:
		"apply: exam-style tasks solved by the method (Find, Compute, Solve, Decide and justify), with the givens printed. The exam does not require the derivation: ask for the why in a line when the depth is estimated or the learner struggles.",
	derive: "derive: tasks that ask them to derive, prove or explain why, the way the class's exams do, beside tasks that apply it.",
};

/** The owner's tie rule, as the sessions read it. */
const LEAN_DEEPER =
	"When a depth is estimated, or the learner struggles, lean deeper: add the explanation or the why rather than skip it (over-teach rather than under-teach).";

const LEAN_DEEPER_PRACTICE =
	"When a depth is estimated, or the learner struggles, lean deeper: pose at the deeper of two plausible depths, and in the pause add the why rather than skip it (over-teach rather than under-teach).";

/** Who wins (spec §5): the class's teaching notes, then the learner's depth and conditions, then the exams', then an estimate,
 *  then the general learner profile and the default method. */
const PRECEDENCE =
	"Precedence: the class's teaching notes win over everything here; a depth or condition the learner set wins over one read from the exams, which wins over an estimate; all of them win over the general learner profile and the default method.";

// ─── conditions and format ───────────────────────────────────────────────────

const pct = (v: number) => `${Math.round(v * 100)}%`;
/** The non-empty strings of a stored list, trimmed. */
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.replace(/\s+/g, " ").trim()) : []);

/** A format mix that says something (some share above zero), read defensively (the course section may get a raw
 *  record from another build) and NORMALIZED to sum 1 (core/depth-data.ts sanitizeFormatMix: { open: 80, mc: 20 } reads
 *  80% / 20%), else undefined. */
function readFormat(f: unknown): FormatMix | undefined {
	return sanitizeFormatMix(f) ?? undefined;
}

/** What the exam's "other" items are, in words: the weigher's reading of the exam, else a pointer to read it. */
const otherWords = (f: FormatMix): string => (f.otherKinds ? `other formats (${f.otherKinds})` : "other formats");

/** "about 85% open response, 15% multiple choice". Shares of zero are left out. */
export function formatMixText(f: FormatMix): string {
	const mix = readFormat(f) ?? DEFAULT_FORMAT;
	const parts = [
		mix.open > 0 ? `${pct(mix.open)} open response` : "",
		mix.mc > 0 ? `${pct(mix.mc)} multiple choice` : "",
		mix.other && mix.other > 0 ? `${pct(mix.other)} ${otherWords(mix)}` : "",
	].filter(Boolean);
	return `about ${parts.join(", ")}`;
}

/** The default diet when the exam's format is unknown (owner: profs' exams are mostly free response). */
const OPEN_DEFAULT_GUIDANCE =
	"Pose mainly open-response problems written out the way the exam writes them; a multiple-choice item (the options listed A, B, C, D in the statement) is fine as a quick recall or recognize warm-up, never the main diet.";

/** How practice matches a KNOWN format mix, from all three shares (CR1 review fix 11): the formats in the exam's
 *  proportions, the largest first, each said the way the exam sets it. Unknown mix: the open-response default. Pure. */
export function formatGuidance(format: FormatMix | undefined): string {
	const f = format ? readFormat(format) : undefined;
	if (!f) return OPEN_DEFAULT_GUIDANCE;
	const other = f.other ?? 0;
	const kinds = [
		{ share: f.open, only: "open-response problems written out the way the exam writes them", part: "open-response problems written out the way the exam writes them" },
		{ share: f.mc, only: "multiple-choice items built the way the exam's are (the options listed A, B, C, D in the statement, plausible distractors from real mistakes)", part: "multiple-choice items built the way the exam's are (plausible distractors from real mistakes)" },
		{
			share: other,
			only: f.otherKinds ? `items in the exam's own format (${f.otherKinds}), set the way the exam sets them` : "items in the exam's own non-standard format: read the exam in the class's files to see what they are (labeling a diagram, filling in a table, …) and set them the same way",
			part: f.otherKinds ? `items in the exam's other format (${f.otherKinds})` : "items in the exam's other formats (read the exam in the class's files to see what they are, and set them the same way)",
		},
	]
		.filter((k) => k.share > 0)
		.sort((a, b) => b.share - a.share);
	if (kinds.length === 1 || kinds[0]!.share >= 0.95) return `Pose ${kinds[0]!.only}, as the exam does.`;
	const half = kinds.length === 2 && Math.abs(kinds[0]!.share - kinds[1]!.share) <= 0.05;
	const list = half ? `about half ${kinds[0]!.part} and half ${kinds[1]!.part}` : kinds.map((k) => `about ${pct(k.share)} ${k.part}`).join(", ");
	return `Mix the session's items as the exam does: ${list}. Keep that proportion over the session rather than in every problem.`;
}

/** The conditions as one line: "aids: formula sheet, calculator · given on the exam: … · 90 minutes · working must be
 *  shown". Empty when nothing but the format is known. */
export function conditionsText(c: ExamConditions): string {
	const parts: string[] = [];
	const aids = texts(c.aids);
	const given = texts(c.givenFormulas);
	if (aids.length > 0) parts.push(`aids allowed: ${aids.join(", ")}`);
	if (given.length > 0) parts.push(`printed on the exam: ${given.join("; ")}`);
	if (typeof c.minutes === "number" && c.minutes > 0) parts.push(`${Math.round(c.minutes)} minutes`);
	if (c.showWork === true) parts.push("full marks need the working shown");
	if (c.showWork === false) parts.push("the answer alone is marked");
	return parts.join(" · ");
}

const sourceWordOf = (source: DepthSource) => (source === "learner" ? "the learner set it" : source === "exams" ? "from the class's exams" : "estimated");
const sourceWord = (c: ExamConditions) => sourceWordOf(c.source);

/** The EXAM CONDITIONS and QUESTION FORMAT lines of a course section. `target` names what the session is for ("Midterm
 *  2"); absent, the conditions are the class's. With no conditions the format is the default mix, said to be one. */
export function conditionsBlock(mode: "learn" | "practice", conditions?: ExamConditions, target?: string): string[] {
	const lines: string[] = [];
	const whose = target ? `"${target}"` : "the class's exams";
	const text = conditions ? conditionsText(conditions) : "";
	if (conditions && text) lines.push(`EXAM CONDITIONS for ${whose} (${sourceWord(conditions)}): ${text}.`);
	if (conditions && texts(conditions.givenFormulas).length > 0) {
		lines.push("A formula printed on the exam is never a recall item: print it in your problems too, and test using it, not remembering it.");
	}
	if (conditions?.showWork === true) lines.push("Ask for the working, and judge it, the way the exam's marking does.");
	const format = readFormat(conditions?.format);
	// the format's own source when the conditions were resolved per field (core/depth.ts resolveConditions)
	const formatSource = (conditions as { fieldSources?: { format?: DepthSource } } | undefined)?.fieldSources?.format ?? conditions?.source;
	const mix = format && conditions ? `${formatMixText(format)} (${sourceWordOf(formatSource ?? "estimated")})` : `${formatMixText(DEFAULT_FORMAT)} (no exam format known yet: the default)`;
	if (mode === "practice") {
		lines.push(`QUESTION FORMAT: ask like the class's exams do. ${whose === "the class's exams" ? "Its exams are" : `${whose} is`} ${mix}. ` + formatGuidance(format));
	} else {
		lines.push(
			`QUESTION FORMAT: ${whose === "the class's exams" ? "the class's exams are" : `${whose} is`} ${mix}. Write the final problem, and any worked example, in that format and the exam's wording.`,
		);
	}
	return lines;
}

// ─── the course section's blocks ─────────────────────────────────────────────

/** One session skill as these blocks read it. */
export interface GroundedSkill {
	id: string;
	name: string;
	depth?: ResolvedDepth;
	sources?: SkillSources;
}

/** The rule for reading the class's own pages before teaching or asking (spec §3). */
const READ_RULE =
	"When you have `material_read` / `material_search`: before your FIRST explanation or problem on a skill, read its pages: `material_read` on the file and pages named (or `material_search` in it), and `lecture_note_search` for that lecture's notes when you have it. Do it once per skill in this session, not again. Facts, definitions, notation and the kind of task come from the class's files, not from memory: teach and ask in the class's notation and the way its lectures do it. If the pointer does not hold the skill, search the files for it and use what you find.";

const READ_RULE_NONE =
	"SOURCES: no pages are linked to this session's skills yet. When you have `material_search`, search the class's files for each skill before your FIRST explanation or problem on it (once per skill in this session) and read what you find. Facts, definitions, notation and the kind of task come from the class's files, not from memory: teach and ask in the class's notation and the way its lectures do it.";

/** The depth, format and sources blocks of a Learn lesson (one skill). */
export function lessonGroundingLines(skill: GroundedSkill | undefined, conditions?: ExamConditions, target?: string): string[] {
	if (!skill) return [];
	const lines: string[] = [];
	if (skill.depth) {
		lines.push(
			`REQUIRED DEPTH (${DEPTH_SCALE}): ${depthTag(skill.depth)}. Teach to this depth, and make the final problem ask at it, not "the whole skill" at every depth.`,
			LESSON_DEPTH_RULES[skill.depth.depth],
			skill.depth.source === "estimated" ? `This depth is an estimate. ${LEAN_DEEPER}` : LEAN_DEEPER,
			PRECEDENCE,
			"",
		);
	}
	lines.push(...conditionsBlock("learn", conditions, target), "");
	if (skill.sources) lines.push(`SOURCES for ${skill.name}: ${sourcesText(skill.sources)}.`, READ_RULE);
	else lines.push(READ_RULE_NONE);
	return lines;
}

/** The depth, format and sources blocks of a lecture WALK (lectures first, 2026-12-11): a Learn session that teaches
 *  several skills one after another. Each topic is taught at its OWN depth by that depth's lesson rule, and its final
 *  problem asks at that depth; the format and conditions are the session's. */
export function walkGroundingLines(skills: readonly GroundedSkill[], conditions?: ExamConditions, target?: string): string[] {
	if (skills.length === 0) return [];
	const lines: string[] = [];
	const withDepth = skills.filter((s) => s.depth);
	if (withDepth.length > 0) {
		const used = [...new Set(withDepth.map((s) => s.depth!.depth))];
		lines.push(
			`REQUIRED DEPTH per topic (${DEPTH_SCALE}): teach each topic to its own depth, and make its final problem ask at that depth.`,
			...withDepth.map((s) => `- [${s.id}] ${s.name}: ${depthTag(s.depth!)}`),
			"At each depth:",
			...used.map((d) => `- ${LESSON_DEPTH_RULES[d]}`),
			withDepth.some((s) => s.depth!.source === "estimated") ? `Some of these depths are estimates. ${LEAN_DEEPER}` : LEAN_DEEPER,
			PRECEDENCE,
			"",
		);
	}
	lines.push(...conditionsBlock("learn", conditions, target), "");
	if (skills.some((s) => s.sources)) {
		lines.push("SOURCES: where the class's files teach each topic.", ...skills.map((s) => `- [${s.id}] ${s.name}: ${sourcesText(s.sources)}`), READ_RULE);
	} else {
		lines.push(READ_RULE_NONE);
	}
	return lines;
}

/** The depth, format and sources blocks of a practice-kind session (practice, review, context check). */
export function practiceGroundingLines(skills: readonly GroundedSkill[], conditions?: ExamConditions, target?: string): string[] {
	const lines: string[] = [];
	const withDepth = skills.filter((s) => s.depth);
	if (withDepth.length > 0) {
		const used = [...new Set(withDepth.map((s) => s.depth!.depth))];
		lines.push(
			`REQUIRED DEPTH (${DEPTH_SCALE}): pose each problem at the depth the class needs for the skills it tags (a problem tagging several asks each at least at its own). Say on EVERY \`problem\` call the depth it asks each tagged skill at: one skill, \`depth\` (its required depth listed here); several skills, \`depths\` with each skill's id and the depth the problem really exercises it at (a definition it only recalls is recall, even when another part derives). The evidence records each skill at its own depth, and an item never counts for a depth above its own.`,
			...withDepth.map((s) => `- [${s.id}] ${s.name}: ${depthTag(s.depth!)}`),
			"At each depth:",
			...used.map((d) => `- ${PRACTICE_DEPTH_RULES[d]}`),
			LEAN_DEEPER_PRACTICE,
			PRECEDENCE,
			"",
		);
	}
	lines.push(...conditionsBlock("practice", conditions, target), "");
	const sourced = skills.filter((s) => s.sources);
	if (sourced.length > 0) {
		lines.push("SOURCES: where the class's files teach each skill.", ...skills.map((s) => `- [${s.id}] ${s.name}: ${sourcesText(s.sources)}`), READ_RULE);
	} else if (skills.length > 0) {
		lines.push(READ_RULE_NONE);
	}
	return lines;
}
