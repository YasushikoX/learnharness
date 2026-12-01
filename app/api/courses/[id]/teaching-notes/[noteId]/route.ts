/**
 * One teaching note (WP11, src/server/class-notes.ts).
 *
 *   PATCH  { text?, mode? (learn | practice | review | null = every session) } → { note }
 *   DELETE → { deleted: true } (a tombstone, so the removal survives a sync)
 *   400 a bad field · 404 unknown course or note · 413 a body over 8 KB
 */
import { CustomBodyLimitError, parseNoteMode, readBoundedJson, removeTeachingNote, updateTeachingNote } from "@/src/server";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 8 * 1024;

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string; noteId: string }> }) {
	const { id, noteId } = await params;
	let body: unknown;
	try {
		body = await readBoundedJson(req, MAX_BODY_BYTES);
	} catch (error) {
		if (error instanceof CustomBodyLimitError) return Response.json({ error: "The request is too large" }, { status: 413 });
		return Response.json({ error: "The body must be JSON" }, { status: 400 });
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "The body must be an object" }, { status: 400 });
	const raw = body as { text?: unknown; mode?: unknown };
	let mode: ReturnType<typeof parseNoteMode> | undefined;
	if (raw.mode !== undefined) {
		mode = parseNoteMode(raw.mode);
		if (!mode.ok) return Response.json({ error: mode.error }, { status: 400 });
	}
	const out = updateTeachingNote(id, noteId, { ...(raw.text !== undefined ? { text: raw.text } : {}), ...(mode?.ok ? { mode: mode.mode } : {}) });
	if (!out.ok) return Response.json({ error: out.error }, { status: out.status });
	return Response.json({ note: out.value.after });
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string; noteId: string }> }) {
	const { id, noteId } = await params;
	const out = removeTeachingNote(id, noteId);
	if (!out.ok) return Response.json({ error: out.error }, { status: out.status });
	return Response.json({ deleted: true });
}
