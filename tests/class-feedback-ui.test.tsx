/**
 * WP11 (2026-11-30): the session header's Feedback control in a DOM (linkedom). Clicking it while the tutor is writing
 * stops the turn first (as Stop does) and opens the popover, whose Save waits while the turn ends; Cancel closes it; an
 * open question disables it. The send itself (the input, the note saved, the card, Undo) is in tests/class-notes.test.tsx.
 */

import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	Node: dom.window.Node,
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
	requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(dom.window, "location", { configurable: true, value: { search: "" } });

const { SessionFeedback } = await import("../components/session-feedback.tsx");
const { TooltipProvider } = await import("../components/ui/tooltip.tsx");

async function mount(props: Partial<React.ComponentProps<typeof SessionFeedback>> = {}) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const calls = { stop: 0, saved: [] as unknown[] };
	await act(async () =>
		root.render(
			<TooltipProvider>
				<SessionFeedback
					mode="practice"
					busy={false}
					blocked={null}
					onStop={() => calls.stop++}
					onSave={async (d) => {
						calls.saved.push(d);
						return true;
					}}
					{...props}
				/>
			</TooltipProvider>,
		),
	);
	return { host, root, calls };
}

// the popover is portalled to the body (a floating layer), so look in the whole document; one mount at a time
const q = (_host: Element, id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

test("Feedback stops a running turn, then opens the popover; while it stops, Save waits", async () => {
	let stops = 0;
	const { host, root } = await mount({ busy: true, onStop: () => stops++ });
	try {
		assert.equal(q(host, "feedback-popover"), null);
		await act(async () => q(host, "session-feedback")!.click());
		assert.equal(stops, 1, "the running turn is stopped first");
		assert.ok(q(host, "feedback-popover"), "the popover opened");
		assert.match(q(host, "feedback-form")!.textContent ?? "", /What should change in how this class is taught\?/);
		assert.ok(q(host, "feedback-stopping"), "Stopping the tutor… while the turn ends");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

test("not running: no Stop; an open question blocks it", async () => {
	let stops = 0;
	const idle = await mount({ onStop: () => stops++ });
	try {
		await act(async () => q(idle.host, "session-feedback")!.click());
		assert.equal(stops, 0);
		assert.ok(q(idle.host, "feedback-popover"));
		await act(async () => q(idle.host, "feedback-cancel")!.click());
		assert.equal(q(idle.host, "feedback-popover"), null, "Cancel closes it");
	} finally {
		await act(async () => idle.root.unmount());
		idle.host.remove();
	}
	const blocked = await mount({ blocked: "Answer or dismiss the open question first" });
	try {
		assert.equal((q(blocked.host, "session-feedback") as HTMLButtonElement).disabled, true);
	} finally {
		await act(async () => blocked.root.unmount());
		blocked.host.remove();
	}
});
