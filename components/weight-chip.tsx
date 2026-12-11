import { WEIGHT_TIER_LABELS, type WeightTier } from "@/src/core";
import { cn } from "@/lib/utils";

/**
 * The one exam-weight chip (lectures first, 2026-12-11): the class page's Heaviest gaps and lecture timeline, the Next up
 * card and the Today page all show a topic's weight as the same words (core/lecture-progress.ts WEIGHT_TIER_LABELS), never
 * a bare "w2". Heavy = the accent (the one thing to look at), Medium = neutral, Light and Not examined = muted. A class
 * with no weights yet (`unweighed`) shows nothing at all: a missing weight is not "light".
 */

/** The chip's words for a tier; "" when nothing should show (unweighed). Pure. */
export function tierText(tier: WeightTier | undefined): string {
	return tier ? WEIGHT_TIER_LABELS[tier] : "";
}

/** The chip's look per tier (SPEC §3: radius 6 chips, 12px text, hairline-free; heavy tinted with the accent). */
const TIER_CLASS: Record<WeightTier, string> = {
	heavy: "bg-[color-mix(in_srgb,var(--lh-accent)_14%,transparent)] text-[color:var(--lh-accent)]",
	medium: "bg-secondary text-foreground",
	light: "bg-secondary text-muted-foreground",
	not_examined: "bg-secondary text-muted-foreground",
	unweighed: "",
};

export function WeightChip({ tier, className, testid }: { tier: WeightTier | undefined; className?: string; testid?: string }) {
	const text = tierText(tier);
	if (!tier || !text) return null;
	return (
		<span data-testid={testid} data-tier={tier} className={cn("inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-sm px-1.5 text-meta font-medium", TIER_CLASS[tier], className)}>
			{text}
		</span>
	);
}
