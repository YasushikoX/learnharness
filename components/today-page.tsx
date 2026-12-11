"use client";

import { buttonVariants } from "@/components/ui/button";
import Link from "next/link";
import { useState } from "react";
import { PlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { weightTier, type SkillWeightValue, type TodayCourse, type WeightTier } from "@/src/core";
import { WeightChip } from "@/components/weight-chip";
import { SidebarToggle } from "@/components/sidebar";
import { HEAD_COUNT, PAGE_HEAD } from "@/components/section-heads";
import { todayItemCount, useStartReview, useTodayCourses } from "@/components/today-section";
import { cn } from "@/lib/utils";

/**
 * The Today page (owner, 2026-11-16): what to do today in every course, uncapped. One block per course with something to
 * do, soonest exam first (server order, core/exam-plan.ts): the course and its days to the exam, the review with Start,
 * and the lessons to take today with Learn (which opens the course on that lesson's pace dialog). The sidebar keeps one
 * row that opens this page. Same data as the sidebar row (GET /api/today), fresh on the same events.
 */

/** UI round 1b (SPEC §7 "Today"): the next due task is one dominant card with the page's ONE primary Start (32px); every
 *  other task is a quiet row (secondary sm button) on hairline separators, grouped under its course. The rows and the
 *  hero match the course page's Next up box (exam-plan.tsx), so the same tasks look the same on both pages. */
const BTN = buttonVariants({ variant: "secondary", size: "sm" });
const BTN_PRIMARY = buttonVariants({ className: "lh-touch" });
const HERO_CARD = "min-w-0 rounded-lg border border-border bg-card p-5 sm:p-6";
const ROW = "flex min-h-11 items-center justify-between gap-3 py-1.5 text-body";
/** One reading column for the page and its header (a list reads best at the settings width, SPEC §2). */
const COLUMN = "mx-auto w-full max-w-3xl px-4 sm:px-6";

/** "15 days to Quiz 3", "Quiz 3 today", "Quiz 3 passed" — the assessment by its own name (UI round 8, SPEC §9); "the exam"
 *  only for the old single exam date. Nothing without a date. Pure. */
export function examDaysLine(daysLeft: number | undefined, title?: string): string | null {
	if (daysLeft === undefined) return null;
	const name = title ?? "the exam";
	const bare = title ?? "exam";
	if (daysLeft < 0) return `${bare} passed`;
	if (daysLeft === 0) return `${bare} today`;
	return daysLeft === 1 ? `1 day to ${name}` : `${daysLeft} days to ${name}`;
}

/** The page's next task (UI round 1b): the first course's recommendation (lectures first, Astra review findings 2, 8:
 *  its class page's Continue, the same words and action; manager ruling on the re-check: the recommendation leads, ahead
 *  of a due review, on the hero AND in each class's rows, as on the class page), else its review when one is due, else its first lesson (an
 *  older server sends no recommendation). Pure. */
export function todayHero(courses: readonly TodayCourse[]): { courseId: string; kind: "focus" } | { courseId: string; kind: "review" } | { courseId: string; kind: "learn"; skillId: string } | null {
	for (const c of courses) {
		if (c.focus) return { courseId: c.courseId, kind: "focus" };
		if (c.reviewDue > 0) return { courseId: c.courseId, kind: "review" };
		const first = c.lessons[0];
		if (first) return { courseId: c.courseId, kind: "learn", skillId: first.skillId };
	}
	return null;
}

/** A Today lesson's weight chip: its resolved tier when the server sends it ("unweighed": none; Astra review, finding 9,
 *  so an explicit Light shows), else the older reading (a weight other than the default 1). Pure. */
export function lessonTier(l: Pick<TodayCourse["lessons"][number], "weight" | "tier">): WeightTier | undefined {
	if (l.tier !== undefined) return l.tier === "unweighed" ? undefined : l.tier;
	return l.weight !== 1 ? weightTier(l.weight as SkillWeightValue, true) : undefined;
}

/** Where Today's Continue goes: the walk's own chat (Resume), the class page's pace dialog for a walk (?study=) or a
 *  topic (?learn=, with its lecture), or a practice session started at once ("practice"). Pure. */
export function focusTarget(courseId: string, f: NonNullable<TodayCourse["focus"]>): { href: string } | { practice: Record<string, unknown> } {
	if (f.action === "resume" && f.chatId) return { href: `/chat/${f.chatId}` };
	if ((f.action === "study" || f.action === "resume") && f.lectureId) return { href: `/course/${courseId}?study=${encodeURIComponent(f.lectureId)}` };
	if (f.action === "practice" && f.skillId) return { practice: { mode: "practice", skillId: f.skillId, ...(f.lectureId ? { lectureId: f.lectureId } : {}) } };
	return { href: `/course/${courseId}?learn=${encodeURIComponent(f.skillId ?? "")}${f.lectureId ? `&lecture=${encodeURIComponent(f.lectureId)}` : ""}` };
}

const reviewText = (c: TodayCourse) => (c.reviewBatch < c.reviewDue ? `Review · ${c.reviewBatch} of ${c.reviewDue}` : `Review · ${c.reviewDue}`);
const DUE_DOT = <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: "var(--lh-due)" }} />;

export function TodayPage({ initial, hasClasses = true }: { initial: TodayCourse[]; /** Any class at all (first run: none). */ hasClasses?: boolean }) {
	const router = useRouter();
	const [creating, setCreating] = useState(false);
	const newClass = async () => {
		setCreating(true);
		try {
			const res = await fetch("/api/courses", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
			const { id } = (await res.json()) as { id: string };
			router.push(`/course/${id}`);
		} catch {
			setCreating(false);
		}
	};
	const courses = useTodayCourses(initial) ?? initial;
	const { busy, startReview, startSession } = useStartReview();
	const runFocus = (courseId: string, f: NonNullable<TodayCourse["focus"]>) => {
		const t = focusTarget(courseId, f);
		if ("href" in t) router.push(t.href);
		else void startSession(courseId, t.practice);
	};
	const count = todayItemCount(courses);
	const hero = todayHero(courses);
	const heroCourse = hero ? courses.find((c) => c.courseId === hero.courseId) : undefined;
	const heroLesson = hero?.kind === "learn" ? heroCourse?.lessons.find((l) => l.skillId === hero.skillId) : undefined;
	const learn = (courseId: string, skillId: string, lectureId?: string) => router.push(`/course/${courseId}?learn=${encodeURIComponent(skillId)}${lectureId ? `&lecture=${encodeURIComponent(lectureId)}` : ""}`);
	return (
		<div className="relative h-dvh overflow-y-auto">
			<header className="lh-drag z-10 bg-background pb-2 pt-[calc(0.5rem+var(--lh-safe-top))] sm:sticky sm:top-0">
				<div className={cn(COLUMN, "flex items-center gap-3")}>
					<SidebarToggle />
					<h1 className="min-w-0 flex-1 lh-page-title">Today</h1>
				</div>
			</header>
			<div className={cn(COLUMN, "pb-16 pt-4")} data-testid="today-page">
				{count === 0 && !hasClasses ? (
					// First run (UI round 8, SPEC §9): say what to do first, and offer the button for it
					<section className={cn(HERO_CARD, "space-y-2")} data-testid="today-empty">
						<h2 className="lh-section-title text-foreground">Start with a class</h2>
						<p className="text-body text-muted-foreground">A class holds your course files. LearnHarness turns them into a skill map, then plans what to learn and review each day.</p>
						<button type="button" className={cn(BTN_PRIMARY, "mt-2")} disabled={creating} data-testid="today-new-class" onClick={() => void newClass()}>
							<PlusIcon aria-hidden />
							New class
						</button>
					</section>
				) : count === 0 ? (
					<p className="text-sm text-muted-foreground" data-testid="today-empty">
						Nothing to review or learn today. Open a class to practice or learn ahead.
					</p>
				) : (
					<div className="space-y-8">
						{hero && heroCourse && (
							// The next task (SPEC §7 "Today"): the one dominant card, the one primary Start.
							<section className={HERO_CARD} data-testid="today-next">
								<div className="flex min-w-0 items-baseline gap-1.5 text-meta text-muted-foreground">
									<span className="shrink-0 font-medium">Next up</span>
									<span aria-hidden>·</span>
									<Link href={`/course/${heroCourse.courseId}`} className="min-w-0 truncate hover:text-foreground hover:underline">
										{heroCourse.title}
									</Link>
									{examDaysLine(heroCourse.daysLeft, heroCourse.examTitle) && (
										<>
											<span aria-hidden>·</span>
											<span className="shrink-0 whitespace-nowrap">{examDaysLine(heroCourse.daysLeft, heroCourse.examTitle)}</span>
										</>
									)}
								</div>
								<div className="mt-3 flex items-center justify-between gap-4">
									<span className="flex min-w-0 items-center gap-2 text-lg leading-[22px] font-semibold">
										{hero.kind === "review" ? (
											<>
												{DUE_DOT}
												<span className="whitespace-nowrap">{reviewText(heroCourse)}</span>
											</>
										) : hero.kind === "focus" ? (
											<span className="line-clamp-2 break-words" data-testid="today-next-focus">
												{heroCourse.focus?.text}
												{heroCourse.focus?.tier && heroCourse.focus.tier !== "unweighed" && <WeightChip tier={heroCourse.focus.tier} className="ml-2 align-middle" testid="today-next-tier" />}
											</span>
										) : (
											<span className="line-clamp-2 break-words">
												{heroLesson?.name}
												{heroLesson && lessonTier(heroLesson) && <WeightChip tier={lessonTier(heroLesson)} className="ml-2 align-middle" testid="today-next-tier" />}
											</span>
										)}
									</span>
									<button
										type="button"
										className={BTN_PRIMARY}
										disabled={hero.kind !== "learn" && busy}
										data-testid="today-next-start"
										onClick={() => (hero.kind === "review" ? void startReview(hero.courseId) : hero.kind === "focus" ? heroCourse.focus && runFocus(hero.courseId, heroCourse.focus) : learn(hero.courseId, hero.skillId, heroLesson?.lectureId))}
									>
										{hero.kind === "focus" ? (heroCourse.focus?.action === "resume" ? "Resume" : "Continue") : "Start"}
									</button>
								</div>
							</section>
						)}
						{courses.map((c) => {
							const days = examDaysLine(c.daysLeft, c.examTitle);
							const showReview = c.reviewDue > 0 && !(hero?.kind === "review" && hero.courseId === c.courseId);
							const showFocus = c.focus !== undefined && !(hero?.kind === "focus" && hero.courseId === c.courseId);
							const lessons = c.lessons.filter((l) => !(hero?.kind === "learn" && hero.courseId === c.courseId && hero.skillId === l.skillId));
							if (!showReview && !showFocus && lessons.length === 0) return null;
							return (
								<section key={c.courseId} data-testid={`today-course-${c.courseId}`}>
									<div className="flex items-baseline justify-between gap-3 pb-2">
										<Link href={`/course/${c.courseId}`} className={cn(PAGE_HEAD, "min-w-0 truncate pb-0 hover:underline")}>
											{c.title}
										</Link>
										{days && <span className="shrink-0 whitespace-nowrap text-meta text-muted-foreground">{days}</span>}
									</div>
									<div className="divide-y divide-border border-y border-border">
										{showFocus && c.focus && (
											<div className={ROW} data-testid="today-focus">
												<span className="min-w-0 truncate">
													{c.focus.text}
													{c.focus.tier && c.focus.tier !== "unweighed" && <WeightChip tier={c.focus.tier} className="ml-2 align-middle" testid={`today-focus-tier-${c.courseId}`} />}
												</span>
												<button type="button" className={BTN} disabled={busy} onClick={() => c.focus && runFocus(c.courseId, c.focus)}>
													{c.focus.action === "resume" ? "Resume" : "Continue"}
												</button>
											</div>
										)}
										{showReview && (
											<div className={ROW} data-testid="today-review">
												<span className="flex min-w-0 items-center gap-2">
													{DUE_DOT}
													<span className="whitespace-nowrap">{reviewText(c)}</span>
												</span>
												<button type="button" className={BTN} disabled={busy} onClick={() => void startReview(c.courseId)}>
													Start
												</button>
											</div>
										)}
										{lessons.length > 0 && c.focus && <div className="pb-0.5 pt-2 text-meta font-medium text-muted-foreground" data-testid="today-new-head">Next new topics</div>}
										{lessons.map((l) => (
											<div key={l.skillId} className={ROW} data-testid="today-learn">
												<span className="min-w-0 truncate">
													{l.name}
													{lessonTier(l) && <WeightChip tier={lessonTier(l)} className="ml-2 align-middle" testid={`today-tier-${l.skillId}`} />}
												</span>
												<button type="button" className={BTN} onClick={() => learn(c.courseId, l.skillId, l.lectureId)}>
													Learn
												</button>
											</div>
										))}
									</div>
								</section>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}
