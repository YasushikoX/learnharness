/**
 * Class redesign phase 1 (CR1 review, finding 11; Astra review fix 13): the concluded card end to end in a client render.
 * A taught or surrendered miss on a recall or recognize skill offers a real "Practice <skill> again" (a short practice on
 * that skill) instead of a Learn lesson, and promises Review only when the skill has a review state (a first-ever miss
 * creates none). The depth and the review state come from the course-skills route (server/courses.ts
 * courseSessionSkillNames). The routes are stubbed; linkedom stands in for the browser.
 */

import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers";
import type { ArtifactPartProps } from "../src/core";

const { ConcludeCard } = await import("../components/practice-cards.tsx");
const { ChatActionsContext } = await import("../components/chat.tsx");

const ctx = { chatId: "chat_1", syncFromServer: async () => {}, sendText: () => {}, openSetup: () => {} };
const part = (input: Record<string, unknown>): ArtifactPartProps["part"] => ({ type: "tool-conclude", state: "input-available", toolCallId: "call_c1", input });

let root: Root | null = null;
let restore: (() => void) | null = null;
const posts: Array<{ url: string; body: unknown }> = [];
const pushed: string[] = [];
const router = { push: (href: string) => void pushed.push(href), replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} };

function mount(skills: Array<{ id: string; name: string; depth?: string; reviewed?: true }>): HTMLElement {
	posts.length = 0;
	pushed.length = 0;
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	const globals: Record<string, unknown> = {
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: string, init?: { method?: string; body?: string }) => {
			if (init?.method === "POST" && String(url).endsWith("/sessions")) {
				posts.push({ url: String(url), body: JSON.parse(init.body ?? "null") });
				return new Response(JSON.stringify({ id: "chat_new", prompt: "Practice: Definitions" }), { status: 200 });
			}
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
			<AppRouterContext.Provider value={router as never}>
				<InteractionLayersProvider>
					<ChatActionsContext.Provider value={ctx}>
						<ConcludeCard part={part({ outcome, verdict: "v", grades: [{ skill: "sk_r", grade: "again" }, { skill: "sk_g", grade: "again" }] })} />
					</ChatActionsContext.Provider>
				</InteractionLayersProvider>
			</AppRouterContext.Provider>,
		);
	});
	// the course-skills fetch resolves, then the buttons/notes render
	for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
}

describe("the concluded card offers a real Practice again for a missed recall or recognize skill", () => {
	for (const outcome of ["taught", "surrendered"]) {
		it(`${outcome}: Practice again on each, Review promised only for the learned skill, no Learn lesson`, async () => {
			const container = mount([
				// a learned skill (it has a review state) and a first-ever miss (none)
				{ id: "sk_r", name: "Definitions", depth: "recall", reviewed: true },
				{ id: "sk_g", name: "Spotting cases", depth: "recognize" },
			]);
			await render(container, outcome);
			const html = container.innerHTML;
			assert.match(html, /data-testid="conclude-card"/);
			assert.match(html, /data-testid="practice-again-sk_r"[^>]*>Practice Definitions again</);
			assert.match(html, /data-testid="practice-again-sk_g"[^>]*>Practice Spotting cases again</);
			assert.match(html, /data-testid="practice-later-sk_r"[^>]*>Definitions also comes back soon in Review\./);
			assert.match(html, /data-testid="practice-later-sk_g"[^>]*>Practice Spotting cases again now/);
			assert.doesNotMatch(html.split('data-testid="practice-later-sk_g"')[1]!.split("</div>")[0]!, /Review/, "a first-ever miss is promised no Review");
			assert.doesNotMatch(html, /data-testid="learn-skill-/, "no Learn lesson for a fact to re-ask");
			// the button starts a short practice on that one skill
			const button = container.querySelector('[data-testid="practice-again-sk_g"]') as unknown as { click: () => void };
			await act(async () => button.click());
			for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
			assert.deepEqual(posts, [{ url: "/api/courses/course_1/sessions", body: { mode: "practice", skillIds: ["sk_g"] } }]);
			assert.deepEqual(pushed, [`/chat/chat_new?prompt=${encodeURIComponent("Practice: Definitions")}`]);
		});
	}
});
