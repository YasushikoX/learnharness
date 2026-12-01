"use client";

import { useEffect, useState } from "react";
import { PlusIcon } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { FIELD_CLASS } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { ErrorNotice } from "@/components/ui/error-notice";
import { InlineConfirm } from "@/components/ui/inline-confirm";
import { ShortList, SHORT_LIST_ROWS } from "@/components/ui/short-list";
import { formDirty, useUnsavedGuard } from "@/components/use-unsaved-guard";
import { ThinSelect } from "@/components/settings/controls";
import { CourseSettingRow } from "@/components/course-pace";
import {
	CLASS_MATERIALS,
	DIFFICULTIES,
	MATERIAL_LABELS,
	NOTE_TEXT_MAX,
	dayLabel,
	difficultyInfo,
	isClassMaterial,
	isDifficulty,
	liveTeachingNotes,
	modeLabel,
	type ClassMaterial,
	type CourseMode,
	type Difficulty,
	type TeachingNote,
	type TeachingNoteEntry,
	type TeachingNoteMode,
} from "@/src/core";
import { cn } from "@/lib/utils";

/**
 * The class's teaching notes (WP11, 2026-11-30; core/class-notes.ts; docs/courses.md "Class teaching notes"), in the class
 * side panel: how the learner wants THIS class taught, from the panel itself, Short question or a session's Feedback.
 * Each row is the note, where it came from and when ("from a practice session · Mon 30 Nov"); a row opens an inline form
 * (the text, which sessions follow it, Remove behind the inline confirm). The notes override the global "How I learn
 * best" for this class. The material kind and the class's practice difficulty sit with the other class settings.
 */

const SMALL = buttonVariants({ variant: "secondary", size: "sm" });
const GHOST = buttonVariants({ variant: "ghost", size: "sm" });
const ICON = buttonVariants({ variant: "ghost", size: "icon-xs" });

interface FormValue {
	text: string;
	mode: TeachingNoteMode | "";
}

const MODE_OPTIONS: Array<{ value: TeachingNoteMode | ""; label: string }> = [
	{ value: "", label: "Every session" },
	{ value: "learn", label: "Lessons only" },
	{ value: "practice", label: "Practice only" },
	{ value: "review", label: "Reviews only" },
];

/** A session's kind in words, for "from a … session". */
const SESSION_WORDS: Partial<Record<CourseMode, string>> = { learn: "a lesson", practice: "a practice session", review: "a review", check: "a practice session", ask: "Short question" };

/** The day of an ISO stamp on this device ("Mon 30 Nov"). Pure. */
export function noteDay(iso: string, now: number = Date.now()): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
	return dayLabel(ymd, now);
}

/** Where a note came from, in words ("from a practice session", "from Short question", "added here"). Pure. */
export function noteSource(n: Pick<TeachingNote, "source" | "chatId">, sessions: ReadonlyMap<string, CourseMode>): string {
	if (n.source === "short-question") return "from Short question";
	if (n.source === "class-page") return "added here";
	const mode = n.chatId ? sessions.get(n.chatId) : undefined;
	return `from ${(mode && SESSION_WORDS[mode]) ?? "a session"}`;
}

/** The row's meta line: source, day, and which sessions follow it. Pure. */
export function noteMeta(n: TeachingNote, sessions: ReadonlyMap<string, CourseMode>, now: number = Date.now()): string {
	return [noteSource(n, sessions), noteDay(n.createdAt, now), n.mode ? modeLabel(n.mode) : null].filter(Boolean).join(" · ");
}

/** Collapsed, the newest notes show (they are the ones in force most recently written). Pure. */
export function noteRows(notes: readonly TeachingNote[], keep?: string): { items: TeachingNote[]; preview: TeachingNote[] } {
	const items = [...notes].reverse();
	const preview = items.filter((n, i) => i < SHORT_LIST_ROWS || n.id === keep);
	return { items, preview };
}

function NoteForm({
	initial,
	heading,
	busy,
	asking = false,
	onSave,
	onCancel,
	onDelete,
	onDirty,
	onDiscard,
	onKeep,
	testid,
}: {
	initial: FormValue;
	heading: string;
	busy: boolean;
	asking?: boolean;
	onSave: (v: FormValue) => void;
	onCancel: () => void;
	onDelete?: () => void;
	onDirty?: (dirty: boolean) => void;
	onDiscard?: () => void;
	onKeep?: () => void;
	testid: string;
}) {
	const [v, setV] = useState<FormValue>(initial);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const dirty = formDirty(initial, v);
	useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
	const valid = v.text.trim() !== "";
	return (
		<form
			className="space-y-3 rounded-lg border border-border bg-card p-3"
			data-testid={testid}
			aria-label={heading}
			onSubmit={(e) => {
				e.preventDefault();
				if (valid) onSave(v);
			}}
			onKeyDown={(e) => {
				if (e.key === "Escape" && !asking && !confirmDelete) {
					e.stopPropagation();
					onCancel();
				}
			}}
		>
			<h3 className="text-chrome font-semibold text-foreground">{heading}</h3>
			<Field label="How this class should be taught" hint={`${v.text.length}/${NOTE_TEXT_MAX}`}>
				<textarea
					autoFocus
					rows={3}
					placeholder="e.g. No analogies, just the definition and a worked example"
					value={v.text}
					onChange={(e) => setV((x) => ({ ...x, text: e.target.value.slice(0, NOTE_TEXT_MAX) }))}
					className={cn(FIELD_CLASS, "block w-full resize-none px-2.5 py-1.5")}
					data-testid={`${testid}-text`}
				/>
			</Field>
			<Field label="Which sessions follow it">
				<ThinSelect testid={`${testid}-mode`} ariaLabel="Which sessions follow it" value={v.mode} onChange={(m) => setV((x) => ({ ...x, mode: m as FormValue["mode"] }))}>
					{MODE_OPTIONS.map((o) => (
						<option key={o.value} value={o.value}>
							{o.label}
						</option>
					))}
				</ThinSelect>
			</Field>
			{asking ? (
				<InlineConfirm question="Discard changes?" cancelLabel="Keep editing" confirmLabel="Discard" onCancel={() => onKeep?.()} onConfirm={() => onDiscard?.()} testid={`${testid}-discard`} />
			) : confirmDelete && onDelete ? (
				<InlineConfirm question="Remove this note?" confirmLabel="Remove note" busy={busy} onCancel={() => setConfirmDelete(false)} onConfirm={onDelete} testid={`${testid}-delete-confirm`} />
			) : (
				<div className="flex items-center gap-2">
					<button type="submit" className={SMALL} disabled={busy || !valid} data-testid={`${testid}-save`}>
						Save
					</button>
					<button type="button" className={GHOST} onClick={onCancel}>
						Cancel
					</button>
					{onDelete && (
						<button type="button" className={cn(GHOST, "ml-auto text-error")} disabled={busy} onClick={() => setConfirmDelete(true)} data-testid={`${testid}-delete`}>
							Remove…
						</button>
					)}
				</div>
			)}
		</form>
	);
}

function Row({ n, meta, onEdit }: { n: TeachingNote; meta: string; onEdit: () => void }) {
	return (
		<button
			type="button"
			onClick={onEdit}
			aria-label={`Edit the note: ${n.text}`}
			data-testid={`teaching-note-${n.id}`}
			className="-mx-2 block w-[calc(100%+1rem)] rounded-sm px-2 py-1.5 text-left hover:bg-raised"
		>
			<span className="line-clamp-2 text-chrome text-foreground">{n.text}</span>
			<span className="block truncate text-meta text-muted-foreground">{meta}</span>
		</button>
	);
}

export function TeachingNotes({
	courseId,
	notes: raw,
	sessions = [],
	busy = false,
	onChanged,
	now = Date.now(),
}: {
	courseId: string;
	/** `CourseRecord.teachingNotes` as stored (tombstones included). */
	notes: readonly TeachingNoteEntry[] | undefined;
	/** The class's sessions, for "from a practice session". */
	sessions?: ReadonlyArray<{ id: string; mode: CourseMode }>;
	busy?: boolean;
	onChanged: () => void;
	now?: number;
}) {
	const guard = useUnsavedGuard<string>();
	const editing = guard.open;
	const [error, setError] = useState<string | null>(null);
	const [working, setWorking] = useState(false);
	const notes = liveTeachingNotes(raw);
	const sessionModes = new Map(sessions.map((s) => [s.id, s.mode] as const));
	const base = `/api/courses/${encodeURIComponent(courseId)}/teaching-notes`;
	const call = async (url: string, init: RequestInit): Promise<boolean> => {
		setError(null);
		setWorking(true);
		try {
			const res = await fetch(url, { ...init, headers: { "Content-Type": "application/json" } });
			if (!res.ok) {
				setError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `rejected (${res.status})`);
				return false;
			}
			onChanged();
			return true;
		} catch {
			setError("Could not reach the server.");
			return false;
		} finally {
			setWorking(false);
		}
	};
	const disabled = busy || working;
	const formProps = (key: string) => ({ busy: disabled, asking: guard.open === key && guard.asking, onDirty: guard.setDirty, onDiscard: guard.discard, onKeep: guard.keep, onCancel: guard.close });
	const body = (v: FormValue) => JSON.stringify({ text: v.text, mode: v.mode || null });
	const rows = noteRows(notes, editing ?? undefined);
	return (
		<section className="space-y-2 px-4 py-4" data-testid="teaching-notes" aria-label="Teaching notes">
			<div className="flex items-center justify-between gap-2">
				<h2 className="text-body font-semibold text-foreground" title="How you want this class taught. They override “How I learn best” in Settings for this class.">
					Teaching notes
				</h2>
				<button type="button" className={ICON} aria-label="Add a teaching note" title="Add a teaching note" disabled={disabled} data-testid="teaching-note-add" onClick={() => guard.request("new")}>
					<PlusIcon aria-hidden />
				</button>
			</div>
			{editing === "new" && (
				<NoteForm
					{...formProps("new")}
					testid="teaching-note-form-new"
					heading="New teaching note"
					initial={{ text: "", mode: "" }}
					onSave={async (v) => {
						if (await call(base, { method: "POST", body: body(v) })) guard.close();
					}}
				/>
			)}
			{notes.length === 0 && editing !== "new" && (
				<p className="text-meta text-muted-foreground" data-testid="teaching-notes-empty">
					How should this class be taught? Add a note with +, use Feedback in a session, or tell Short question.
				</p>
			)}
			{notes.length > 0 && (
				<ShortList
					{...rows}
					keyOf={(n) => n.id}
					text={(n) => n.text}
					noun="notes"
					storageKey={`${courseId}:teaching-notes`}
					unbounded={editing !== null && editing !== "new"}
					testid="teaching-note-list"
					rowsClassName="-mx-2 space-y-0.5 px-2"
					render={(n) =>
						editing === n.id ? (
							<NoteForm
								key={n.id}
								{...formProps(n.id)}
								testid={`teaching-note-form-${n.id}`}
								heading="Edit teaching note"
								initial={{ text: n.text, mode: n.mode ?? "" }}
								onSave={async (v) => {
									if (await call(`${base}/${encodeURIComponent(n.id)}`, { method: "PATCH", body: body(v) })) guard.close();
								}}
								onDelete={async () => {
									if (await call(`${base}/${encodeURIComponent(n.id)}`, { method: "DELETE" })) guard.close();
								}}
							/>
						) : (
							<Row key={n.id} n={n} meta={noteMeta(n, sessionModes, now)} onEdit={() => guard.request(n.id)} />
						)
					}
				/>
			)}
			{error && <ErrorNotice error={error} what="Couldn't save the teaching note." testid="teaching-notes-error" />}
		</section>
	);
}

/** One class setting saved through PATCH /api/courses/[id] (the pattern of the Pace row). */
async function patchCourse(courseId: string, body: Record<string, unknown>): Promise<string | null> {
	try {
		const res = await fetch(`/api/courses/${encodeURIComponent(courseId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
		return res.ok ? null : (((await res.json().catch(() => ({}))) as { error?: string }).error ?? `rejected (${res.status})`);
	} catch {
		return "Could not reach the server — try again.";
	}
}

/** The class's material kind (WP11): what the tutor teaches toward (derivations, or chunking and retrieval). */
export function CourseMaterial({ courseId, material, onSaved }: { courseId: string; material: ClassMaterial | undefined; onSaved: () => void }) {
	const [error, setError] = useState<string | null>(null);
	return (
		<CourseSettingRow testid="course-material" label="Material" hint="What this class is mostly made of. Memorization: lessons chunk and give memory hooks, practice asks you to recall, and a forgotten fact is told and asked again." note={error && <span role="alert" className="text-destructive">{error}</span>}>
			{/* wider than Pace's: "Mostly memorization" must fit whole (the row is right-aligned, so the right edges still line up) */}
			<span className="w-48 [&>span]:w-full">
				<ThinSelect
					testid="course-material-select"
					ariaLabel="What this class is mostly made of"
					value={material ?? ""}
					onChange={async (v) => {
						setError(null);
						const failed = await patchCourse(courseId, { material: isClassMaterial(v) && v !== "mixed" ? v : null });
						if (failed) setError(failed);
						else onSaved();
					}}
				>
					<option value="">Mixed</option>
					{CLASS_MATERIALS.filter((m) => m !== "mixed").map((m) => (
						<option key={m} value={m}>
							{MATERIAL_LABELS[m]}
						</option>
					))}
				</ThinSelect>
			</span>
		</CourseSettingRow>
	);
}

/** The class's practice difficulty (WP11, the pattern of Pace): stamped on its new practice and review sessions. */
export function CourseDifficulty({ courseId, difficulty, onSaved }: { courseId: string; difficulty: Difficulty | undefined; onSaved: () => void }) {
	const [error, setError] = useState<string | null>(null);
	return (
		<CourseSettingRow testid="course-difficulty" label="Problem size" hint="How long this class's practice problems are. A running session can still change its own." note={error && <span role="alert" className="text-destructive">{error}</span>}>
			<span className="w-40 [&>span]:w-full">
				<ThinSelect
					testid="course-difficulty-select"
					ariaLabel="This class's practice problem size"
					value={difficulty ?? ""}
					onChange={async (v) => {
						setError(null);
						const failed = await patchCourse(courseId, { difficulty: isDifficulty(v) ? v : null });
						if (failed) setError(failed);
						else onSaved();
					}}
				>
					<option value="">Default</option>
					{DIFFICULTIES.map((d) => (
						<option key={d.id} value={d.id}>
							{difficultyInfo(d.id).label}
						</option>
					))}
				</ThinSelect>
			</span>
		</CourseSettingRow>
	);
}
