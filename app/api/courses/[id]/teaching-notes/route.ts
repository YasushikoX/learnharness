/**
 * A class's teaching notes (WP11, src/server/class-notes.ts; docs/courses.md "Class teaching notes").
 *
 *   GET  → { notes } (live, oldest first)
 *   POST { text, mode? (learn | practice | review | null = every session) } → { note } (source "class-page")
 *   400 a bad field · 404 unknown course · 409 the list is full · 413 a body over 8 KB
 */
import { addTeachingNote, CustomBodyLimitError, parseNoteMode, readBoundedJson, teachingNotesOf } from "@/src/server";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 8 * 1024;

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const notes = teachingNotesOf(id);
	return notes ? Response.json({ notes }) : Response.json({ error: "Unknown course" }, { status: 404 });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	let body: unknown;
	try {
		body = await readBoundedJson(req, MAX_BODY_BYTES);
	} catch (error) {
		if (error instanceof CustomBodyLimitError) return Response.json({ error: "The request is too large" }, { status: 413 });
		return Response.json({ error: "The body must be JSON" }, { status: 400 });
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "The body must be an object" }, { status: 400 });
	const raw = body as { text?: unknown; mode?: unknown };
	const mode = parseNoteMode(raw.mode);
	if (!mode.ok) return Response.json({ error: mode.error }, { status: 400 });
	const out = addTeachingNote(id, { text: raw.text, source: "class-page", ...(mode.mode ? { mode: mode.mode } : {}) });
	if (!out.ok) return Response.json({ error: out.error }, { status: out.status });
	return Response.json({ note: out.value.after });
}
