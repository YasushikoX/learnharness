"use client";

/**
 * Finishing a course lesson (owner, 2026-10-25 — docs/courses.md): the
 * top bar's Finish lesson button, the transcript divider both finish
 * paths render (the learner's marker, the teacher's finish_lesson call),
 * and the session's course link read off the context card.
 */

import { CheckIcon, FlagIcon } from "lucide-react";
import { walkStampOf, type CourseContextDetails, type LhViewMessage } from "@/src/core";
import { Hint } from "@/components/ui/hint";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** The session's course details — the graph-context card's `course`
 *  block (message[0] of a course session); undefined otherwise. */
export function courseOfView(messages: readonly LhViewMessage[]): CourseContextDetails | undefined {
	for (const m of messages) {
		for (const part of m.parts) {
			if (part.type === "data-graph-context") return (part.data as { course?: CourseContextDetails } | null)?.course;
		}
	}
	return undefined;
}

/** What each successful finish_lesson divider says (Astra review, finding 13): in a lecture walk the topic THAT call
 *  finished (its stamped `skillId`), and whether it completed the walk; elsewhere the lesson's one skill. Keyed by the
 *  call id, in transcript order. Pure. */
export function finishLabels(messages: readonly LhViewMessage[], course: Pick<CourseContextDetails, "skills"> | undefined): Map<string, { skill?: string; topic?: { done: number; total: number } }> {
	const out = new Map<string, { skill?: string; topic?: { done: number; total: number } }>();
	const nameOf = (id: string) => course?.skills.find((s) => s.id === id)?.name;
	const done = new Set<string>();
	for (const m of messages) {
		for (const part of m.parts) {
			const p = part as { type: string; state?: string; toolCallId?: string; output?: unknown };
			if (p.type !== "tool-finish_lesson" || p.state !== "output-available" || !p.toolCallId) continue;
			const stamp = walkStampOf(p.output);
			if (!stamp) {
				out.set(p.toolCallId, { ...(course?.skills[0] ? { skill: course.skills[0].name } : {}) });
				continue;
			}
			done.add(stamp.skillId);
			const name = nameOf(stamp.skillId);
			out.set(p.toolCallId, { ...(name ? { skill: name } : {}), topic: { done: stamp.walkSkills.filter((id) => done.has(id)).length, total: stamp.walkSkills.length } });
		}
	}
	return out;
}

/** The centered divider: "Lesson finished · <skill> learned" — or, for
 *  every other course session (owner, 2026-10-25), "Session finished". In a lecture walk (`topic`) a topic that does not
 *  end the walk reads "Topic finished · <topic> learned · 1 of 3"; the walk's last one "Lesson finished · <topic> learned". */
export function LessonFinishedLine({ skill, lesson = true, request = false, topic }: { skill?: string; lesson?: boolean; request?: boolean; topic?: { done: number; total: number } }) {
	// A Learn session's Finish press (owner, 2026-11-13) only asks for the final problem.
	if (request) {
		return (
			<div
				data-testid="finish-requested-line"
				className="my-4 flex items-center justify-center gap-1.5 lh-eyebrow text-muted-foreground"
			>
				<FlagIcon className="size-3" />
				Finish requested · final problem next
			</div>
		);
	}
	return (
		<div
			data-testid="lesson-finished-line"
			className="my-4 flex items-center justify-center gap-1.5 lh-eyebrow text-muted-foreground"
		>
			<CheckIcon className="size-3" />
			{!lesson ? "Session finished" : topic && topic.done < topic.total ? `Topic finished${skill ? ` · ${skill} learned` : ""} · ${topic.done} of ${topic.total}` : `Lesson finished${skill ? ` · ${skill} learned` : ""}`}
		</div>
	);
}

/** The top bar's button: Finish lesson (Finish session outside Learn),
 *  then Finished ✓ (inert). */
export function FinishLessonButton({
	finished,
	blocked,
	onFinish,
	lesson = true,
}: {
	finished: boolean;
	blocked: string | null;
	onFinish: () => void;
	lesson?: boolean;
}) {
	if (finished) {
		return (
			<span
				data-testid="lesson-finished-chip"
				className="flex shrink-0 select-none items-center gap-1 whitespace-nowrap text-xs font-medium text-muted-foreground"
			>
				<CheckIcon className="size-3" />
				Finished
			</span>
		);
	}
	return (
		<Hint
			label={
				blocked ??
				(lesson
					? "Ask for the final problem — passing it finishes the lesson and makes its skill learned"
					: "Mark this session as finished — what it showed stays credited")
			}
			side="bottom"
		>
			<button
				type="button"
				data-testid="finish-lesson"
				disabled={blocked !== null}
				onClick={onFinish}
				className={cn(buttonVariants({ variant: "outline", size: "sm" }), "lh-no-drag text-muted-foreground hover:text-foreground")}
			>
				<FlagIcon aria-hidden />
				{lesson ? "Finish lesson" : "Finish session"}
			</button>
		</Hint>
	);
}
