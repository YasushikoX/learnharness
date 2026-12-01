/**
 * Class redesign phase 1 (CR1 review, finding 11): the concluded card end to end in a client render. A taught or
 * surrendered miss on a recall or recognize skill says "practice again later" instead of offering a Learn lesson; the
 * depth comes from the course-skills route (server/courses.ts courseSessionSkillNames). The route is stubbed; linkedom
 * stands in for the browser.
 */

import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { InteractionLayersProvider } from "../components/interaction-layers";
import type { ArtifactPartProps } from "../src/core";

const { ConcludeCard } = await import("../components/practice-cards.tsx");
const { ChatActionsContext } = await import("../components/chat.tsx");

const ctx = { chatId: "chat_1", syncFromServer: async () => {}, sendText: () => {}, openSetup: () => {} };
const part = (input: Record<string, unknown>): ArtifactPartProps["part"] => ({ type: "tool-conclude", state: "input-available", toolCallId: "call_c1", input });

let root: Root | null = null;
let restore: (() => void) | null = null;

function mount(skills: Array<{ id: string; name: string; depth?: string }>): HTMLElement {
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	const globals: Record<string, unknown> = {
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: string) => {
			if (String(url).includes("/course")) return new Response(JSON.stringify({ courseId: "course_1", skills }), { status: 200 });
			return new Response("null", { status: 404 });
		},
	};
	const saved = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	Object.assign(globalThis, globals);
	restore = () => {
		for (const [k, d] of saved) {
			if (d) Object.defineProperty(globalThis, k, d);
			else Reflect.deleteProperty(globalThis, k);
		}
	};
	return dom.document.getElementById("root") as unknown as HTMLElement;
}

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	restore?.();
	restore = null;
});

async function render(container: HTMLElement, outcome: string): Promise<void> {
	root = createRoot(container);
	await act(async () => {
		root!.render(
			<InteractionLayersProvider>
				<ChatActionsContext.Provider value={ctx}>
					<ConcludeCard part={part({ outcome, verdict: "v", grades: [{ skill: "sk_r", grade: "again" }, { skill: "sk_g", grade: "again" }] })} />
				</ChatActionsContext.Provider>
			</InteractionLayersProvider>,
		);
	});
	// the course-skills fetch resolves, then the buttons/notes render
	for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
}

describe("the concluded card offers practice later for a missed recall or recognize skill", () => {
	for (const outcome of ["taught", "surrendered"]) {
		it(`${outcome}: recall and recognize misses say practice again later, and offer no Learn lesson`, async () => {
			const container = mount([
				{ id: "sk_r", name: "Definitions", depth: "recall" },
				{ id: "sk_g", name: "Spotting cases", depth: "recognize" },
			]);
			await render(container, outcome);
			const html = container.innerHTML;
			assert.match(html, /data-testid="conclude-card"/);
			assert.match(html, /data-testid="practice-later-sk_r"[^>]*>Practice Definitions again later: a missed fact comes back soon in Review\./);
			assert.match(html, /data-testid="practice-later-sk_g"[^>]*>Practice Spotting cases again later/);
			assert.doesNotMatch(html, /data-testid="learn-skill-/, "no Learn lesson for a fact to re-ask");
		});
	}
});
