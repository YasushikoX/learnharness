import {
	clampChatLevel,
	effectiveSettings,
	getChat,
	parseSettingsBody,
	stores,
	validateChatSettings,
} from "@/src/server";
import { emit, type ChatSettings } from "@/src/core";

/**
 * The per-chat model control (model-control wave): replace-whole settings —
 * the picker sends the complete desired object ({} clears all overrides).
 * PER-SESSION MODELS (owner, 2026-09-28): this route is THE in-session
 * writer — the composer's control binds the session's own record; the
 * strong slot is only the birth default and never reaches an existing
 * session again.
 * Validation is the catalog gate (src/server/model-catalog.ts): unknown
 * provider/model is a 400. Thinking levels never reject (owner,
 * interlude 2026-09-22): a pinned level clamps to the named model's
 * nearest supported and the clamped value is stored. Effective next turn
 * by construction (agents are stateless per turn).
 *
 * The body parsing itself is shared with the draft route
 * (src/server/settings-body.ts, default-settings wave 2026-09-18).
 */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!getChat(id)) return Response.json({ error: "Not found" }, { status: 404 });

	const body = await req.json().catch(() => null);
	const parsed = parseSettingsBody(body);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	const verdict = validateChatSettings(parsed.settings);
	if (!verdict.ok) {
		return Response.json({ error: verdict.error, supported: verdict.supported }, { status: 400 });
	}

	// Replace-whole persists the validated, level-clamped object — no
	// merges, so a stale client can never resurrect a cleared override.
	// Clamp-on-write (owner, interlude 2026-09-22): a pinned thinking
	// level never rejects — it clamps to the named model's nearest
	// supported (body model, else the record's strong slot).
	const settings = clampChatLevel(parsed.settings, effectiveSettings().models.strong);
	// The one server-owned field (learner profile, 2026-11-11): frozen at birth, never in the body, so a replace-whole
	// write from any client (including an older build) must not erase it.
	const held = getChat(id)?.settings;
	const frozen = held?.learnerProfile;
	if (frozen) settings.learnerProfile = frozen;
	// WP11: the class's teaching notes, frozen at birth, are server-owned too
	if (held?.classNotes) settings.classNotes = held.classNotes;
	if (held?.classNotesSeen) settings.classNotesSeen = held.classNotesSeen;
	// WP11 review 1, finding 8: Feedback held over an open question is the server's too (never from the body)
	if (held?.heldFeedback) settings.heldFeedback = held.heldFeedback;
	else delete settings.heldFeedback;
	stores.chatStore.saveSettings(id, settings);
	// S4 review 10: a change card about this session's own pace or problem size reads its status again
	emit("record-changed", { chatId: id });
	return Response.json({ settings });
}
