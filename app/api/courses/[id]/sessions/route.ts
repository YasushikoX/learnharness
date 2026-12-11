/**
 * POST { mode, skillId?, skillIds?, pace?, retest?, lectureId?, lectureWalk? } → { id, title, prompt } — start a session from
 * the course (fork addition — docs/courses.md §4). learn needs a skill;
 * practice takes one skill, a chosen set (skillIds, 2026-11-14: any learned or
 * next-up skill, known ones too) or, without either, everything being learned;
 * review and placement take the course's due / all skills. The client opens
 * /chat/<id>?prompt=<prompt>.
 */
import { createCourseSession, parsePaceField, requestTimeZone } from "@/src/server";
import { COURSE_MODES, type CourseMode, type Pace } from "@/src/core";

export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const body = (await req.json().catch(() => null)) as { mode?: unknown; skillId?: unknown; skillIds?: unknown; pace?: unknown; retest?: unknown; lectureId?: unknown; lectureWalk?: unknown } | null;
	const mode = body?.mode as CourseMode;
	if (!COURSE_MODES.includes(mode)) {
		return Response.json({ error: `mode must be one of ${COURSE_MODES.join(", ")}` }, { status: 400 });
	}
	const skillId = typeof body?.skillId === "string" ? body.skillId : undefined;
	let skillIds: string[] | undefined;
	if (body?.skillIds !== undefined) {
		if (!Array.isArray(body.skillIds) || !body.skillIds.every((s) => typeof s === "string" && s !== "")) {
			return Response.json({ error: "skillIds must be a list of skill ids" }, { status: 400 });
		}
		skillIds = body.skillIds as string[];
	}
	let pace: Pace | undefined;
	if (body?.pace !== undefined) {
		const parsed = parsePaceField(body.pace);
		if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
		pace = parsed.pace;
	}
	// lectures first (2026-12-11): file the session under a lecture; `lectureWalk` (Learn) walks its topics
	if (body?.lectureId !== undefined && (typeof body.lectureId !== "string" || body.lectureId === "")) return Response.json({ error: "lectureId must be a lecture id" }, { status: 400 });
	if (body?.lectureWalk !== undefined && typeof body.lectureWalk !== "boolean") return Response.json({ error: "lectureWalk must be true or false" }, { status: 400 });
	const lecture = { ...(typeof body?.lectureId === "string" ? { lectureId: body.lectureId } : {}), ...(body?.lectureWalk === true ? { lectureWalk: true } : {}) };
	const result = createCourseSession(id, mode, skillId, pace, skillIds, body?.retest === true, requestTimeZone(req), lecture);
	return result.ok ? Response.json(result.value, { status: 201 }) : Response.json({ error: result.error }, { status: result.status });
}
