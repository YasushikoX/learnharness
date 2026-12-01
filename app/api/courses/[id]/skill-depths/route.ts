/**
 * How deep this class needs each skill (class redesign phase 1, stream S5; src/server/class-depth.ts; docs/courses.md
 * "Class redesign phase 1"). The learner's own entries (`source: "learner"`), which no job overwrites.
 *
 *   PUT { edits: { <skillId>: "recognize" | "recall" | "apply" | "derive" | null }, assessmentId?, reason? }
 *       → { change, changeId }. `null` takes the entry off (back to what the exams or the default say). `assessmentId`: an
 *       override for that one assessment only. `changeId` is what Undo names.
 *   PUT { restore: <changeId> } → { restored: true }. Undo of a change the SERVER stored for this class (CR1 review fix
 *       6: never a before-state from the client); refused (409) once the class holds anything else for those skills.
 *   400 a bad field · 404 unknown course, assessment or change id · 409 Undo after a later change · 413 a body over 16 KB
 */
import { CustomBodyLimitError, parseDepthEdits, readBoundedJson, rememberDepthChange, revertPageDepthChange, setSkillDepths } from "@/src/server";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024;

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	let body: unknown;
	try {
		body = await readBoundedJson(req, MAX_BODY_BYTES);
	} catch (error) {
		if (error instanceof CustomBodyLimitError) return Response.json({ error: "The request is too large" }, { status: 413 });
		return Response.json({ error: "The body must be JSON" }, { status: 400 });
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "The body must be an object" }, { status: 400 });
	const raw = body as { edits?: unknown; assessmentId?: unknown; reason?: unknown; restore?: unknown };
	if (raw.restore !== undefined) {
		const out = revertPageDepthChange(id, raw.restore);
		if (!out.ok) return Response.json({ error: out.error }, { status: out.status });
		return Response.json({ restored: true });
	}
	const edits = parseDepthEdits(raw.edits);
	if (!edits.ok) return Response.json({ error: edits.error }, { status: edits.status });
	if (raw.assessmentId !== undefined && typeof raw.assessmentId !== "string") return Response.json({ error: "assessmentId must be text" }, { status: 400 });
	const out = setSkillDepths(id, edits.value, { ...(typeof raw.assessmentId === "string" ? { assessmentId: raw.assessmentId } : {}), ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}) });
	if (!out.ok) return Response.json({ error: out.error }, { status: out.status });
	return Response.json({ change: out.value.change, changeId: rememberDepthChange(id, out.value.change) });
}
