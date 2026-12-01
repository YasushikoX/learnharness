"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { MessageSquareTextIcon } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { FIELD_CLASS } from "@/components/ui/input";
import { Hint } from "@/components/ui/hint";
import { useClassChange } from "@/components/class-change-card";
import { FEEDBACK_MAX_CHARS, modeLabel, type TeachingNoteMode } from "@/src/core";
import { cn } from "@/lib/utils";

/**
 * Stop and give feedback (WP11, 2026-11-30; owner: "the learner must be able to stop a teaching or practice session and
 * give feedback, and that feedback must stick for the CLASS, not only for that session"). In a class session's header,
 * beside Finish: Feedback stops the running turn (as Stop does), then opens a small popover: what should change in how
 * this class is taught, This class (the default, optionally only for this kind of session) or Only this session. Save
 * sends it as one input. S4 (class redesign phase 1, "feedback changes anything"): the tutor maps it to the class's
 * settings (pace, problem size, depth, focus / skip, exam conditions, material) and notes with feedback_apply in the turn
 * it answers in, says in one line what changed ("Got it: …") and goes on adapted; what changed is a card with Undo under
 * its reply. "Only this session" changes this session's own pace or problem size and nothing on the class.
 */

const SMALL = buttonVariants({ variant: "secondary", size: "sm" });
const PRIMARY = buttonVariants({ size: "sm" });
const GHOST = buttonVariants({ variant: "ghost", size: "sm" });

/** "only in practice" for the checkbox, from the session's mode. Pure. */
export function sessionNoteMode(mode: string | undefined): TeachingNoteMode | null {
	if (mode === "learn") return "learn";
	if (mode === "practice" || mode === "check") return "practice";
	if (mode === "review") return "review";
	return null;
}

export interface FeedbackDraft {
	text: string;
	scope: "class" | "session";
	onlyThisMode: boolean;
}

/** The popover's body, separate from the trigger so it renders in tests. */
export function FeedbackForm({
	mode,
	busy,
	stopping,
	error,
	heldForQuestion = false,
	onSave,
	onCancel,
}: {
	/** The session's course mode (for "only in practice"). */
	mode?: string;
	/** A question is open: say the tutor reads it with the answer. */
	heldForQuestion?: boolean;
	/** The send is in flight. */
	busy?: boolean;
	/** The tutor's turn is still being stopped: Save waits. */
	stopping?: boolean;
	error?: string | null;
	onSave: (d: FeedbackDraft) => void;
	onCancel: () => void;
}) {
	const [d, setD] = useState<FeedbackDraft>({ text: "", scope: "class", onlyThisMode: false });
	const noteMode = sessionNoteMode(mode);
	const valid = d.text.trim() !== "";
	return (
		<form
			role="dialog"
			aria-label="Feedback on how this class is taught"
			data-testid="feedback-form"
			className="w-[22rem] space-y-3 p-3"
			onSubmit={(e) => {
				e.preventDefault();
				if (valid && !busy && !stopping) onSave(d);
			}}
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.stopPropagation();
					onCancel();
				}
				if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && valid && !busy && !stopping) {
					e.preventDefault();
					onSave(d);
				}
			}}
		>
			<label className="block space-y-1">
				<span className="text-meta font-medium text-muted-foreground">What should change in how this class is taught?</span>
				<textarea
					autoFocus
					rows={4}
					value={d.text}
					placeholder="e.g. Give me the answer when I say I don't know, then ask it again later"
					onChange={(e) => setD((x) => ({ ...x, text: e.target.value.slice(0, FEEDBACK_MAX_CHARS) }))}
					className={cn(FIELD_CLASS, "block w-full resize-none px-2.5 py-1.5 text-chrome")}
					data-testid="feedback-text"
				/>
			</label>
			<fieldset className="space-y-1.5" aria-label="Where it applies">
				<label className="flex items-center gap-2 text-chrome">
					<input type="radio" name="feedback-scope" className="size-4 accent-primary" checked={d.scope === "class"} onChange={() => setD((x) => ({ ...x, scope: "class" }))} data-testid="feedback-scope-class" />
					<span>
						This class <span className="text-muted-foreground">(its settings and notes change to match)</span>
					</span>
				</label>
				{d.scope === "class" && noteMode && (
					<label className="ml-6 flex items-center gap-2 text-meta text-muted-foreground">
						<input type="checkbox" className="lh-checkbox" checked={d.onlyThisMode} onChange={() => setD((x) => ({ ...x, onlyThisMode: !x.onlyThisMode }))} data-testid="feedback-only-mode" />
						{/* S4 review 7: what it scopes, said: the notes only; a setting it changes is the class's */}
						<span>
							{`Notes ${modeLabel(noteMode)}`} <span className="text-muted-foreground/80">(settings change for the whole class)</span>
						</span>
					</label>
				)}
				<label className="flex items-center gap-2 text-chrome">
					<input type="radio" name="feedback-scope" className="size-4 accent-primary" checked={d.scope === "session"} onChange={() => setD((x) => ({ ...x, scope: "session" }))} data-testid="feedback-scope-session" />
					Only this session
				</label>
			</fieldset>
			{stopping && <p className="text-meta text-muted-foreground" data-testid="feedback-stopping">Stopping the tutor…</p>}
			{heldForQuestion && !stopping && (
				<p className="text-meta text-muted-foreground" data-testid="feedback-held">
					The question stays open with your answer. The tutor reads this with it.
				</p>
			)}
			{error && <p role="alert" className="text-meta text-error" data-testid="feedback-error">{error}</p>}
			<div className="flex items-center justify-end gap-2">
				<button type="button" className={GHOST} onClick={onCancel} data-testid="feedback-cancel">
					Cancel
				</button>
				<button type="submit" className={PRIMARY} disabled={!valid || busy || stopping} data-testid="feedback-save">
					Save
				</button>
			</div>
		</form>
	);
}

/** WP11 review 1, finding 1: one id per Feedback, kept across its retries, so the server never saves it twice. */
export function newFeedbackRequestId(): string {
	return `fb_${crypto.randomUUID().replace(/-/g, "")}`;
}

/** The header button and its popover. */
export function SessionFeedback({
	mode,
	busy,
	blocked,
	heldForQuestion = false,
	onStop,
	onSave,
}: {
	mode?: string;
	/** A turn is running (Feedback stops it first). */
	busy: boolean;
	/** Why it cannot open now, or null. */
	blocked: string | null;
	/** A question is open: the Feedback waits for its answer (review 1, finding 8; the popover says so). */
	heldForQuestion?: boolean;
	onStop: () => void;
	/** Send it; resolves false when the server refused (the popover stays open with the draft). `requestId` is the same
	 *  for every retry of one Feedback. */
	onSave: (d: FeedbackDraft & { requestId: string }) => Promise<boolean>;
}) {
	const [open, setOpen] = useState(false);
	const requestId = useRef<string | null>(null);
	// the screenshot kit opens it with ?feedback=1 (after hydration, so the server's render matches)
	useEffect(() => {
		if (new URLSearchParams(window.location.search).get("feedback") === "1") setOpen(true);
	}, []);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const wrap = useRef<HTMLDivElement>(null);
	const pop = useRef<HTMLDivElement>(null);
	// The popover is a floating layer (SPEC §9): portalled to the body, so the transcript never paints over it, anchored
	// 6 px under the button, right edges aligned, 8 px inside the window.
	const [at, setAt] = useState<{ top: number; right: number } | null>(null);
	useLayoutEffect(() => {
		if (!open) return;
		const place = () => {
			const r = wrap.current?.getBoundingClientRect();
			if (r) setAt({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
		};
		place();
		window.addEventListener("resize", place);
		return () => window.removeEventListener("resize", place);
	}, [open]);
	useEffect(() => {
		if (!open) return;
		const onDown = (e: PointerEvent) => {
			const t = e.target as Node;
			if (wrap.current?.contains(t) || pop.current?.contains(t)) return;
			setOpen(false);
		};
		window.addEventListener("pointerdown", onDown);
		return () => window.removeEventListener("pointerdown", onDown);
	}, [open]);
	return (
		<div ref={wrap} className="relative lh-no-drag">
			<Hint label={blocked ?? "Stop and say how this class should be taught"} side="bottom">
				<button
					type="button"
					data-testid="session-feedback"
					aria-expanded={open}
					disabled={blocked !== null}
					onClick={() => {
						if (open) return setOpen(false);
						setError(null);
						requestId.current = newFeedbackRequestId();
						// stop the running turn first, exactly as Stop does
						if (busy) onStop();
						setOpen(true);
					}}
					className={cn(buttonVariants({ variant: "outline", size: "sm" }), "text-muted-foreground hover:text-foreground", open && "bg-raised text-foreground")}
				>
					<MessageSquareTextIcon aria-hidden />
					Feedback
				</button>
			</Hint>
			{open && typeof document !== "undefined" && createPortal(
				<div ref={pop} className="lh-popover fixed z-50" style={at ? { top: at.top, right: at.right } : { visibility: "hidden" }} data-testid="feedback-popover">
					<FeedbackForm
						mode={mode}
						busy={sending}
						stopping={busy}
						error={error}
						heldForQuestion={heldForQuestion}
						onCancel={() => setOpen(false)}
						onSave={async (d) => {
							setSending(true);
							setError(null);
							requestId.current ??= newFeedbackRequestId();
							const ok = await onSave({ ...d, requestId: requestId.current }).catch(() => false);
							setSending(false);
							if (ok) setOpen(false);
							else setError("It was not saved. Try again in a moment.");
						}}
					/>
				</div>,
				document.body,
			)}
		</div>
	);
}

/** The transcript card of a Feedback (WP11): what the learner said and where it applies. S4: the tutor applies it (its
 *  changes are a card of their own, with Undo, under its reply), so the card has no Undo; a Feedback from before S4 saved
 *  its note itself (`change` in its data) and keeps its Undo (only while the class still holds the note it wrote). */
export function TeachingFeedbackView({ data, status, busy = false, error, held = false, onUndo }: {
	data: { text: string; scope: "class" | "session"; mode?: string; courseId?: string; change?: unknown; fallback?: boolean };
	status: "applied" | "changed" | "undone" | null;
	busy?: boolean;
	error?: string | null;
	/** Given while a question is open: it waits for the answer (review 1, finding 8). */
	held?: boolean;
	onUndo: () => void;
}) {
	const legacy = data.scope === "class" && data.change !== undefined;
	const saved = legacy;
	const mode = sessionNoteMode(data.mode);
	if (!legacy) {
		return (
			<div data-testid="teaching-feedback" data-scope={data.scope} data-status="unknown" className="my-3 ml-auto max-w-[36rem] rounded-xl border bg-card px-4 py-3">
				<div className="lh-eyebrow text-muted-foreground">{data.scope === "class" ? "Feedback · This class" : "Feedback · This session only"}</div>
				<div className="text-chrome text-foreground">{data.text}</div>
				<div className="text-meta text-muted-foreground">
					{data.scope === "class"
						? `The tutor changes this class's settings and notes to match${mode && data.mode ? ` (notes ${modeLabel(mode)})` : ""}; what changed shows below its reply, with Undo.`
						: "The tutor adapts this session; the class keeps its settings."}
				</div>
				{held && <div className="text-meta text-muted-foreground" data-testid="teaching-feedback-held">The tutor reads it with your answer to the open question.</div>}
				{data.scope === "class" && data.courseId && (
					<div className="mt-2">
						<Link href={`/course/${encodeURIComponent(data.courseId)}`} className={GHOST} data-testid="teaching-feedback-class">
							Open class page
						</Link>
					</div>
				)}
			</div>
		);
	}
	return (
		<div data-testid="teaching-feedback" data-scope={data.scope} data-status={status ?? "unknown"} className="my-3 ml-auto max-w-[36rem] rounded-xl border bg-card px-4 py-3">
			<div className="lh-eyebrow text-muted-foreground">{data.fallback ? "Feedback · Saved as a class note" : "Feedback · Saved to class notes"}</div>
			<div className={cn("text-chrome text-foreground", (status === "undone" || status === "changed") && "opacity-60")}>{data.text}</div>
			{/* S4 review 1: the tutor did not apply it (stopped, an error, or no change made), so its words were kept */}
			{data.fallback && status === "applied" && (
				<div className="text-meta text-muted-foreground" data-testid="teaching-feedback-fallback">
					The tutor didn&apos;t change any setting for it, so your words were kept as a teaching note.
				</div>
			)}
			{saved && <div className="text-meta text-muted-foreground">{status === "undone" || status === "changed" ? "No longer in the class notes" : mode && data.mode ? `Followed ${modeLabel(mode)} of this class` : "Every later session of this class follows it"}</div>}
			{held && <div className="text-meta text-muted-foreground" data-testid="teaching-feedback-held">The tutor reads it with your answer to the open question.</div>}
			{saved && (status === "undone" || status === "changed") && (
				<p className="mt-2 rounded-md bg-raised px-2 py-1 text-meta text-foreground" data-testid="teaching-feedback-status">
					{status === "undone" ? "Removed from the class notes." : "Changed on the class page since, so it can't be undone from here."}
				</p>
			)}
			{saved && (
				<div className="mt-2 flex items-center gap-2">
					{status === "applied" && (
						<button type="button" className={SMALL} disabled={busy} onClick={onUndo} data-testid="teaching-feedback-undo">
							Undo
						</button>
					)}
					{data.courseId && (
						<Link href={`/course/${encodeURIComponent(data.courseId)}`} className={GHOST} data-testid="teaching-feedback-class">
							Open class page
						</Link>
					)}
				</div>
			)}
			{error && <p className="mt-1 text-meta text-error">{error}</p>}
		</div>
	);
}

export function TeachingFeedbackCard({ chatId, data, held = false }: { chatId: string; data: { markerId: string; text: string; scope: "class" | "session"; mode?: string; courseId?: string; change?: unknown; fallback?: boolean }; held?: boolean }) {
	const { status, busy, error, undo } = useClassChange(chatId, data.markerId);
	return <TeachingFeedbackView data={data} status={data.scope === "class" && data.change !== undefined ? status : null} busy={busy} error={error} held={held} onUndo={() => void undo()} />;
}
