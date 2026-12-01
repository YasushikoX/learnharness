/**
 * WP11 review 1 in a DOM (linkedom): "I don't know" keeps the typed work when the server refuses it (finding 13) and is
 * offered for a problem with its own editor through the host's surrender path (finding 12); one Feedback keeps one request
 * id across its retries (finding 1). The server side of each is in tests/class-notes-fixes.test.tsx.
 */

import React, { act } from "react";
(globalThis as { React?: typeof React }).React = React;
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
// react-dom is loaded after the DOM exists and says it supports `input` (so a controlled textarea's onChange fires)
(dom.document as unknown as { oninput: null }).oninput = null;
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	Node: dom.window.Node,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
	requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.assign(dom.window.HTMLTextAreaElement.prototype, { attachEvent() {}, detachEvent() {} });
Object.defineProperty(dom.window, "location", { configurable: true, value: { search: "" } });

const { createRoot } = await import("react-dom/client");
const { PracticeDock } = await import("../components/practice-dock.tsx");
const { SessionFeedback } = await import("../components/session-feedback.tsx");
const { TooltipProvider } = await import("../components/ui/tooltip.tsx");

async function mount(node: React.ReactNode) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(node));
	return {
		host,
		el: (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`),
		async done() {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

async function type(host: HTMLElement, text: string) {
	const field = host.querySelector<HTMLElement>('[data-testid="practice-thinking-field"] [data-file-path-input]')!;
	await act(async () => {
		field.textContent = text;
		field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
}
/** A controlled textarea's new value, the way React sees a typed one (the prototype's setter, then input). */
async function setArea(area: HTMLTextAreaElement, value: string) {
	await act(async () => {
		let proto: object | null = Object.getPrototypeOf(area);
		let setter: ((v: string) => void) | undefined;
		while (proto && !setter) {
			setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
			proto = Object.getPrototypeOf(proto);
		}
		setter!.call(area, value);
		area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
}
const fieldText = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-testid="practice-thinking-field"] [data-file-path-input]')!.textContent ?? "";

test("13. a refused \"I don't know\" keeps the typed work; an accepted one clears it", async () => {
	let accept = false;
	const sent: unknown[] = [];
	const m = await mount(
		<PracticeDock problemCallId="p1" chatId="c1" input={{ statement: "Name the bone." }} expanded onExpand={() => {}}
			onSubmit={async (text, _s, _r, mark) => { sent.push({ text, mark }); return accept; }} />,
	);
	try {
		await type(m.host, "it starts with r");
		await act(async () => m.el("practice-surrender")!.click());
		assert.deepEqual(sent, [{ text: "it starts with r", mark: { surrender: true } }]);
		assert.equal(fieldText(m.host), "it starts with r", "another turn won admission: the work stays");
		accept = true;
		await act(async () => m.el("practice-surrender")!.click());
		assert.equal(sent.length, 2);
		assert.equal(fieldText(m.host), "", "accepted: cleared");
	} finally {
		await m.done();
	}
});

test("12. a problem with its own editor offers \"I don't know\" through the host's surrender path", async () => {
	let thinking = "half an idea";
	const surrendered: string[] = [];
	const custom = { editor: <div data-testid="custom-editor" />, get thinking() { return thinking; }, onThinkingChange(v: string) { thinking = v; }, ready: true, prepare() {} };
	const without = await mount(<PracticeDock problemCallId="call" input={{ statement: "Code" }} expanded onExpand={() => {}} onSubmit={() => {}} customInput={custom} />);
	try {
		assert.equal(without.el("practice-surrender"), null, "no host path: no button (as before)");
	} finally {
		await without.done();
	}
	const m = await mount(
		<PracticeDock problemCallId="call" input={{ statement: "Code" }} expanded onExpand={() => {}} onSubmit={() => { throw new Error("never the native send"); }}
			customInput={custom} onSurrender={async (t) => { surrendered.push(t); return true; }} />,
	);
	try {
		assert.ok(m.el("custom-editor"));
		await act(async () => m.el("practice-surrender")!.click());
		assert.deepEqual(surrendered, ["half an idea"], "the typed thinking goes with it; no editor answer is needed");
		assert.equal(thinking, "", "cleared once accepted");
	} finally {
		await m.done();
	}
});

test("1. one Feedback keeps one request id across its retries; the next Feedback gets a new one", async () => {
	const saved: Array<{ requestId: string }> = [];
	let ok = false;
	const m = await mount(
		<TooltipProvider>
			<SessionFeedback mode="practice" busy={false} blocked={null} onStop={() => {}} onSave={async (d) => { saved.push(d); return ok; }} />
		</TooltipProvider>,
	);
	try {
		await act(async () => m.el("session-feedback")!.click());
		await setArea(m.el("feedback-text") as HTMLTextAreaElement, "No analogies");
		const form = m.el("feedback-form")!;
		await act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
		assert.equal(saved.length, 1, "sent");
		assert.ok(m.el("feedback-error"), "refused: the popover stays with its error");
		ok = true;
		await act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
		assert.equal(saved.length, 2);
		assert.match(saved[0]!.requestId, /^fb_[0-9a-f]{32}$/);
		assert.equal(saved[1]!.requestId, saved[0]!.requestId, "the retry is the same Feedback");
		assert.equal(m.el("feedback-popover"), null, "saved: closed");
		await act(async () => m.el("session-feedback")!.click());
		await setArea(m.el("feedback-text") as HTMLTextAreaElement, "Shorter problems");
		await act(async () => m.el("feedback-form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
		assert.notEqual(saved[2]!.requestId, saved[0]!.requestId, "a new Feedback, a new id");
	} finally {
		await m.done();
	}
});
