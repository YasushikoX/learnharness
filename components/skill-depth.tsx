"use client";

import { createContext, useCallback, useContext, useState } from "react";
import { RotateCcwIcon } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { ThinSelect } from "@/components/settings/controls";
import { DEPTHS, DEPTH_LABELS, depthPillText, depthSourceLine, resolveDepth, type ClassMaterial, type CourseRecord, type CourseSkillView, type Depth, type ResolvedDepth, type SkillDepths } from "@/src/core";
import { cn } from "@/lib/utils";

/**
 * How deep the class needs each skill, on the class page (class redesign phase 1, stream S5, 2026-11-30; docs/courses.md
 * "Class redesign phase 1"): a small pill on every skill row ("Apply", "Recall · est."), a menu in the row's detail to
 * change it (the learner's own entry, which no job overwrites; "Let the exams decide" takes it off), a subtle "shown at
 * recall" when the evidence the learner has given reaches a different depth, and an Undo note after a change.
 */

const GHOST = buttonVariants({ variant: "ghost", size: "sm" });

/** What a PUT of depths returns and Undo needs (server/class-depth.ts DepthChangeRecord). */
export type DepthChange = { assessmentId?: string; before: Record<string, unknown>; after: Record<string, unknown> };

export interface SkillDepthApi {
	/** The class's own overlay and its material kind: resolveDepth's inputs. */
	course: { skillDepths?: SkillDepths; material?: ClassMaterial };
	/** Set (`null`: take the learner's entry off) the depth of one skill for the class. */
	set: (skillId: string, depth: Depth | null) => void;
	busy?: boolean;
}

/** Absent outside a class page: the rows then show nothing about depth. */
export const SkillDepthContext = createContext<SkillDepthApi | null>(null);

/** The depth a skill row shows: the class's own entry, else the default for the class's material. Pure. */
export function rowDepth(course: Pick<CourseRecord, "skillDepths" | "material">, skillId: string): ResolvedDepth {
	return resolveDepth(course, skillId);
}

/** "shown at recall": the deepest depth the learner has shown without help, when it is not the one needed. Nothing when the
 *  field is absent (an older server) or no depth has been shown yet. Pure. */
export function shownAtText(skill: Pick<CourseSkillView, "depthShown">): string | null {
	return skill.depthShown ? `shown at ${skill.depthShown}` : null;
}

/** The small pill on a skill row. Not a button (the row is one): the menu is in the row's detail. */
export function DepthPill({ skill }: { skill: Pick<CourseSkillView, "id"> }) {
	const api = useContext(SkillDepthContext);
	if (!api) return null;
	const r = rowDepth(api.course, skill.id);
	return (
		<span
			data-testid={`depth-pill-${skill.id}`}
			data-source={r.source}
			title={depthSourceLine(r)}
			className={cn("shrink-0 rounded-sm border px-1.5 text-meta font-medium", r.source === "estimated" ? "border-dashed border-border text-muted-foreground" : "border-border text-foreground")}
		>
			{depthPillText(r)}
		</span>
	);
}

/** In a skill's detail: "Needed at", the menu to change it, where it came from and "shown at …". */
export function DepthEditor({ skill }: { skill: Pick<CourseSkillView, "id" | "name" | "depthShown"> }) {
	const api = useContext(SkillDepthContext);
	if (!api) return null;
	const r = rowDepth(api.course, skill.id);
	const shown = shownAtText(skill);
	return (
		<div className="space-y-1" data-testid={`depth-editor-${skill.id}`}>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
				<span className="text-muted-foreground">Needed at</span>
				<ThinSelect
					value={r.source === "learner" ? r.depth : "auto"}
					onChange={(v) => api.set(skill.id, v === "auto" ? null : (v as Depth))}
					ariaLabel={`How deep ${skill.name} is needed`}
					testid={`depth-menu-${skill.id}`}
					disabled={api.busy}
					className="w-44"
				>
					{r.source !== "learner" && <option value="auto">{depthPillText(r)}</option>}
					{DEPTHS.map((d) => (
						<option key={d} value={d}>
							{DEPTH_LABELS[d]}
						</option>
					))}
					{r.source === "learner" && <option value="auto">Let the exams decide</option>}
				</ThinSelect>
				{shown && (
					<span className="text-muted-foreground" data-testid={`depth-shown-${skill.id}`}>
						{shown}
					</span>
				)}
			</div>
			<p className="text-muted-foreground" data-testid={`depth-source-${skill.id}`}>
				{depthSourceLine(r)}
			</p>
		</div>
	);
}

/** The page's state for depth edits: the API calls and the last change to undo. */
export function useSkillDepthEdits(courseId: string, onChanged: () => void, onError: (message: string) => void) {
	const [last, setLast] = useState<{ change: DepthChange; label: string } | null>(null);
	const [busy, setBusy] = useState(false);
	const send = useCallback(
		async (body: Record<string, unknown>): Promise<Response | null> => {
			setBusy(true);
			try {
				const res = await fetch(`/api/courses/${courseId}/skill-depths`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
				if (!res.ok) {
					onError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `depth rejected (${res.status})`);
					return null;
				}
				return res;
			} catch {
				onError("Could not reach the server — try again.");
				return null;
			} finally {
				setBusy(false);
			}
		},
		[courseId, onError],
	);
	const set = useCallback(
		async (skillId: string, depth: Depth | null, label: string) => {
			const res = await send({ edits: { [skillId]: depth } });
			if (res) setLast({ change: ((await res.json()) as { change: DepthChange }).change, label });
			onChanged();
		},
		[send, onChanged],
	);
	const undo = useCallback(async () => {
		if (!last) return;
		const res = await send({ restore: last.change });
		if (res) setLast(null);
		onChanged();
	}, [last, send, onChanged]);
	return { last, busy, set, undo, dismiss: () => setLast(null) };
}

/** "Chain rule is now needed at Derive" with Undo. Shown at the top of the skill lists until dismissed. */
export function DepthUndoNote({ label, busy, onUndo, onDismiss }: { label: string; busy?: boolean; onUndo: () => void; onDismiss: () => void }) {
	return (
		<p className="mb-3 flex items-center gap-2 rounded-md bg-raised px-2.5 py-2 text-meta text-foreground" role="status" data-testid="depth-undo-note">
			<RotateCcwIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
			<span className="min-w-0 flex-1">{label}</span>
			<button type="button" className={GHOST} disabled={busy} data-testid="depth-undo" onClick={onUndo}>
				Undo
			</button>
			<button type="button" className={GHOST} onClick={onDismiss}>
				Dismiss
			</button>
		</p>
	);
}
