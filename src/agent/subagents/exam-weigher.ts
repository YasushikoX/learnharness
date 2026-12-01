/**
 * One pass over the class's sources for exam weights, skill depths, and assessment conditions.
 * The model reads the material and can repair an invalid submit_weights call in the same loop.
 */

import { Type, type Static } from "typebox";
import type { Usage } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { assessmentCovers, cleanLine, NOTE_MAX, type Assessment } from "../../core/assessments.ts";
import { AID_CHARS, AIDS_MAX, DEPTH_REASON_MAX, GIVEN_FORMULA_CHARS, GIVEN_FORMULAS_MAX, MINUTES_MAX, OTHER_KINDS_CHARS } from "../../core/depth-data.ts";
import { DEFAULT_FORMAT, defaultDepth } from "../../core/depth.ts";
import type { ClassMaterial } from "../../core/class-notes.ts";
import { parseWeightValue, sanitizePastExams, type SkillWeightValue } from "../../core/exam-plan.ts";
import { withLanguageDirective, type LessonLanguage } from "../../core/language.ts";
import type { PiEngine } from "../models.ts";
import { runSubmitAgent } from "./submit-agent.ts";

const INSTRUCTIONS = `Read the class files with material_search and material_read to find what is assessed, how deeply each skill is tested, and the exam conditions. Use profiles to locate the relevant pages. Explicit teacher instructions and rubric scope take precedence, then past exams and solutions, then homework and exercise sets, then syllabus verbs.

Give every skill one weight:
 3  in nearly every exam, or worth many points
 2  in several exams
 1  examined sometimes, or only inside other problems; also your answer when the sources show no exams at all
 0  in the syllabus but never examined, or explicitly excluded
A skill a heavy problem cannot be solved without counts with that problem. Give a one-line reason naming the evidence ("Exam 2025 task 3, 2024 task 2"). Say plainly in the summary when you found no past exams.

Give every skill a class depth, with a separate one-line reason naming the relevant task or source. Identify or distinguish means recognize. State or define from memory means recall. Solve or compute means apply. Prove, derive or explain why means derive. A formula supplied on the exam sheet is never a recall requirement. Classify what students do with it, such as recognizing or applying it. When the exams test a skill at several depths (on different exams, or in different tasks), the class depth is the deepest one required; put a shallower requirement of one assessment in that assessment's skillDepths. When unsure between two depths, choose the deeper one and mark it estimated. With no evidence use the class's fallback depth and mark it estimated. Use exams as the source when explicit teacher instructions, a rubric, or an exam or quiz directly supports the depth. Use estimated when uncertain or relying on homework or syllabus verbs alone.

Give class-wide conditions and conditions for each listed assessment by id. Record aids, formulas printed on the paper, minutes and whether working is required only when the files support them. For each format mix give the share of the exam's marks (or of its time when marks are not given; count question items only when neither is given) that is open response, multiple choice (including true/false and matching), and other, as numbers from 0 to 1 that sum to 1; when other is above 0, say in otherKinds what those questions are on the exam (for example "labeling a diagram"). Use the assessment itself, explicit teacher instructions or relevant past papers first. Estimate from similar quizzes or homework when direct evidence is missing. With no evidence, mark estimated and use the fallback mix below. Cite the evidence or explain the estimate on one line. Use source exams for directly supported conditions and estimated for uncertain ones.

For each assessment give sparse skill depth overrides when its requirements differ from the class depths, only for skills in its scope (all skills, or the skills listed for it). An unmapped scope means coverage is unknown: give it no overrides. Use only supported overrides and leave skillDepths empty when none apply.

DELIVERABLE: ONE submit_weights call with a short summary (2-3 sentences), pastExams (how many past exams you found and used, or 0), weights with a depth for EVERY listed skill, class conditions, and one entry for EVERY listed assessment (an empty array if none are listed).`;

const sourceSchema = Type.Union([Type.Literal("exams"), Type.Literal("estimated")]);
const reasonSchema = Type.String({ minLength: 1, maxLength: DEPTH_REASON_MAX, description: "One line naming the evidence or explaining the estimate" });
const depthSchema = Type.Object({
	depth: Type.Union([Type.Literal("recognize"), Type.Literal("recall"), Type.Literal("apply"), Type.Literal("derive")]),
	source: sourceSchema,
	reason: reasonSchema,
});
const share = Type.Number({ minimum: 0, maximum: 1 });
const conditionsSchema = Type.Object({
	aids: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: AID_CHARS }), { maxItems: AIDS_MAX })),
	givenFormulas: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: GIVEN_FORMULA_CHARS }), { maxItems: GIVEN_FORMULAS_MAX })),
	minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: MINUTES_MAX })),
	showWork: Type.Optional(Type.Boolean()),
	format: Type.Object({ open: share, mc: share, other: Type.Optional(share), otherKinds: Type.Optional(Type.String({ maxLength: OTHER_KINDS_CHARS, description: "What the other items are on the exam, in a few words" })) }),
	source: sourceSchema,
	reason: reasonSchema,
});

const weightsSchema = Type.Object({
	summary: Type.String({ minLength: 1, description: "2-3 sentences: the sources used, how many past exams were found" }),
	pastExams: Type.Optional(Type.Integer({ minimum: 0, maximum: 50, description: "How many past exams you found and used for the weights; 0 if the sources show none" })),
	weights: Type.Array(
		Type.Object({
			skill: Type.String({ minLength: 1, description: "A skill id from the list" }),
			weight: Type.Integer({ minimum: 0, maximum: 3, description: "0 not examined, 1 sometimes, 2 often, 3 nearly every exam" }),
			reason: Type.String({ description: "One line naming the evidence" }),
			depth: depthSchema,
		}),
		{ minItems: 1, description: "One entry for every listed skill" },
	),
	conditions: conditionsSchema,
	assessments: Type.Array(Type.Object({
		id: Type.String({ minLength: 1, description: "An assessment id from the list" }),
		conditions: conditionsSchema,
		skillDepths: Type.Array(Type.Object({ skill: Type.String({ minLength: 1 }), ...depthSchema.properties })),
	})),
});

type WeightsInput = Static<typeof weightsSchema>;

export interface WeighedCourse {
	summary: string;
	/** The number of past exams the pass found and used (core/exam-plan.ts examReadiness); absent when the pass did not say. */
	pastExams?: number;
	weights: Array<{ skill: string; weight: SkillWeightValue; reason: string; depth: Static<typeof depthSchema> }>;
	conditions: Static<typeof conditionsSchema>;
	assessments: WeightsInput["assessments"];
}

function fillConditions(conditions: Static<typeof conditionsSchema>): Static<typeof conditionsSchema> {
	const lines = (list: string[], max: number) => [...new Set(list.map((value) => cleanLine(value, max)).filter(Boolean))];
	const { open, mc, other, otherKinds } = conditions.format;
	return {
		...(conditions.aids ? { aids: lines(conditions.aids, AID_CHARS) } : {}),
		...(conditions.givenFormulas ? { givenFormulas: lines(conditions.givenFormulas, GIVEN_FORMULA_CHARS) } : {}),
		...(conditions.minutes !== undefined ? { minutes: conditions.minutes } : {}),
		...(conditions.showWork !== undefined ? { showWork: conditions.showWork } : {}),
		format: { open, mc, ...(other !== undefined ? { other } : {}), ...(other && otherKinds?.trim() ? { otherKinds: cleanLine(otherKinds, OTHER_KINDS_CHARS) } : {}) },
		source: conditions.source,
		reason: cleanLine(conditions.reason, DEPTH_REASON_MAX),
	};
}

function fillDepth({ depth, source, reason }: Static<typeof depthSchema>): Static<typeof depthSchema> {
	return { depth, source, reason: cleanLine(reason, DEPTH_REASON_MAX) };
}

function fillWeights(input: WeightsInput): WeighedCourse {
	const pastExams = sanitizePastExams(input.pastExams);
	return {
		summary: input.summary.trim(),
		...(pastExams !== undefined ? { pastExams } : {}),
		weights: input.weights.flatMap((w) => {
			const weight = parseWeightValue(w.weight);
			return weight === null ? [] : [{ skill: w.skill.trim(), weight, reason: cleanLine(w.reason, NOTE_MAX), depth: fillDepth(w.depth) }];
		}),
		conditions: fillConditions(input.conditions),
		assessments: input.assessments.map((a) => ({
			id: a.id.trim(),
			conditions: fillConditions(a.conditions),
			skillDepths: a.skillDepths.map((d) => ({ skill: d.skill.trim(), ...fillDepth(d) })),
		})),
	};
}

function idProblems(ids: readonly string[], listed: ReadonlySet<string>, kind: string, required: boolean): string[] {
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const id of ids) {
		if (!listed.has(id)) problems.push(`"${id}" is not a listed ${kind} id`);
		else if (seen.has(id)) problems.push(`"${id}" has more than one entry`);
		seen.add(id);
	}
	if (required) {
		const missing = [...listed].filter((id) => !seen.has(id));
		if (missing.length > 0) problems.push(`no entry for ${missing.map((id) => `"${id}"`).join(", ")}`);
	}
	return problems;
}

/** The scope of a listed assessment, as the check reads it. */
export type WeighedScope = Pick<Assessment, "id" | "skillIds" | "allSkills">;

export function weightsProblems(value: WeighedCourse, skillIds: readonly string[], assessments: readonly WeighedScope[] = []): string[] {
	const skills = new Set(skillIds);
	const scopes = new Map(assessments.map((a) => [a.id, a]));
	const problems = [
		...idProblems(value.weights.map((w) => w.skill), skills, "skill", true),
		...idProblems(value.assessments.map((a) => a.id), new Set(scopes.keys()), "assessment", true),
	];
	if (!value.summary) problems.push("summary needs text");
	for (const { skill, depth } of value.weights) {
		if (!depth.reason) problems.push(`"${skill}" needs a depth reason`);
	}
	const checkConditions = (name: string, conditions: WeighedCourse["conditions"]) => {
		const { open, mc, other = 0 } = conditions.format;
		if (Math.abs(open + mc + other - 1) > 1e-6) problems.push(`${name}: format shares must sum to 1`);
		if (!conditions.reason) problems.push(`${name}: conditions need a reason`);
	};
	checkConditions("class conditions", value.conditions);
	for (const a of value.assessments) {
		checkConditions(a.id, a.conditions);
		problems.push(...idProblems(a.skillDepths.map((d) => d.skill), skills, "skill", false).map((p) => `${a.id}: ${p}`));
		// an override only inside the assessment's mapped scope; an unmapped one gets none (CR1 S2 review, finding 2)
		const scope = scopes.get(a.id);
		if (scope && a.skillDepths.length > 0) {
			if (!scope.allSkills && scope.skillIds.length === 0) problems.push(`${a.id}: its scope is unmapped, so leave its skillDepths empty`);
			else {
				const outside = a.skillDepths.map((d) => d.skill).filter((skill) => skills.has(skill) && !assessmentCovers(scope, skill));
				if (outside.length > 0) problems.push(`${a.id}: ${outside.map((s) => `"${s}"`).join(", ")} ${outside.length > 1 ? "are" : "is"} outside its scope; give overrides only for its listed skills`);
			}
		}
		for (const { skill, reason } of a.skillDepths) {
			if (!reason) problems.push(`${a.id}: "${skill}" needs a depth reason`);
		}
	}
	return problems;
}

export interface ExamWeigherInput {
	title: string;
	/** The material profiles block (core/materials.ts materialBlock, wrapped as in the planner). */
	materialsSection: string;
	skills: ReadonlyArray<{ id: string; name: string; statement: string }>;
	assessments: ReadonlyArray<Pick<Assessment, "id" | "title" | "kind" | "date" | "topics" | "skillIds" | "allSkills" | "cite">>;
	material?: ClassMaterial;
	language: LessonLanguage;
}

export interface ExamWeigherDeps {
	engine: PiEngine | undefined;
	signal?: AbortSignal;
	/** The material lookup tools, keyed to the course. */
	tools: Record<string, AgentTool<any>>;
	onStep: (usage: Usage, model: string, step: number, finishReason: string, tools: string) => void;
	/** Debug recorder key. */
	courseId: string;
}

export function weigherPrompt(input: ExamWeigherInput): string {
	return [
		`Course: ${input.title}`,
		"",
		input.materialsSection,
		"",
		"The course's skills (id :: name — statement):",
		...input.skills.map((s) => `- ${s.id} :: ${s.name} — ${s.statement}`),
		"",
		`Fallback depth: ${defaultDepth(input.material)}. Fallback format: open ${DEFAULT_FORMAT.open}, mc ${DEFAULT_FORMAT.mc}.`,
		"",
		"The class's assessments (use these exact ids):",
		...input.assessments.map((a) => `- ${a.id} :: ${a.title} (${a.kind}${a.date ? `, ${a.date}` : ""}); scope: ${a.allSkills ? "all skills" : a.skillIds.join(", ") || "unmapped"}${a.topics ? `; topics: ${a.topics}` : ""}${a.cite ? `; source: ${a.cite}` : ""}`),
	].join("\n");
}

/** Weigh a course's skills by its exams. Throws when the pass never submits a complete answer. */
export async function weighCourse(input: ExamWeigherInput, deps: ExamWeigherDeps): Promise<WeighedCourse> {
	const ids = input.skills.map((s) => s.id);
	return runSubmitAgent({
		role: "coursePlanner",
		chatId: deps.courseId,
		toolName: "submit_weights",
		toolDescription: "Submit exam weights and required depths for every listed skill, and the conditions for the class and each listed assessment.",
		parameters: weightsSchema,
		fill: fillWeights,
		systemPrompt: withLanguageDirective(INSTRUCTIONS, input.language, "course"),
		prompt: weigherPrompt(input),
		engine: deps.engine,
		signal: deps.signal,
		onStep: deps.onStep,
		neverSubmitted: "the exam weigher never submitted its weights",
		// a weak model may send the whole array as one JSON string
		prepareArguments: (args) => {
			if (typeof args !== "object" || args === null) return args;
			const raw = args as { weights?: unknown };
			if (typeof raw.weights !== "string") return args;
			try {
				const parsed: unknown = JSON.parse(raw.weights);
				return Array.isArray(parsed) ? { ...raw, weights: parsed } : args;
			} catch {
				return args;
			}
		},
		extraTools: deps.tools,
		maxTurns: 20,
		validate: (value) => {
			const problems = weightsProblems(value, ids, input.assessments);
			return problems.length > 0 ? `Fix the exam profile and submit again:\n- ${problems.join("\n- ")}` : null;
		},
	});
}
