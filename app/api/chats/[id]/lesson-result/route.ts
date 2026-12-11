/**
 * The card under a finished course lesson (src/server/courses.ts lessonResult, owner 2026-11-13).
 *
 *   GET [?callId=<finish call id>|?skillId=<topic>] → { courseId, skill, understanding, learned, reviewAt, summary, next }
 *   404 when the chat is not a course Learn session.
 */
import { lessonResult, startServerTiming } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const timing = startServerTiming();
	const { id } = await params;
	// a lecture walk finishes topic by topic: `?callId=` (the finish call the card sits under) or `?skillId=` picks one
	const query = new URL(req.url).searchParams;
	const pick = (k: string) => ((v) => (v ? { [k]: v } : {}))(query.get(k)?.trim());
	const result = timing.measure("lesson", () => lessonResult(id, { ...pick("callId"), ...pick("skillId") }));
	if (!result) return timing.json({ error: "Not a course lesson" }, { status: 404 });
	return timing.json(result);
}
