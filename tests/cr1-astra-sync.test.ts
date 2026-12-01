/**
 * Class redesign phase 1, GPT Astra review fix 1: an ORDINARY pull of a course file an older build wrote (no conflict,
 * so the engine takes the repo's bytes without a merge) never erases the assessments' depth overrides and exam
 * conditions. Two devices through the real engine (src/server/sync/engine.ts) and one in-memory repo: a newer device
 * and an older build that strips both fields whenever it writes an assessment. Explicit clears and deletions hold.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { runSync } from "../src/server/sync/engine.ts";
import type { RemoteRepo } from "../src/server/sync/github.ts";
import { restoreCourseOverlayOnPull } from "../src/core/sync-merge.ts";
import { FakeRemote } from "./sync-fake-remote.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cr1-astra-sync-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let devices = 0;
function device(remote: FakeRemote) {
	const dataDir = path.join(TMP, `device-${devices++}`, "data");
	fs.mkdirSync(dataDir, { recursive: true });
	return {
		write(rel: string, content: string) {
			const f = path.join(dataDir, rel);
			fs.mkdirSync(path.dirname(f), { recursive: true });
			fs.writeFileSync(f, content);
		},
		read: (rel: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(dataDir, rel), "utf8")) as Record<string, unknown>,
		sync: () => runSync({ dataDir, syncDir: path.join(dataDir, "sync"), remote: remote as unknown as RemoteRepo, repoName: "me/sync", branch: "main", now: () => new Date("2026-12-01T00:00:00Z") }),
	};
}

const FILE = "courses/course_1.json";
const j = (v: unknown) => JSON.stringify(v, null, "\t");
const T1 = "2026-11-30T10:00:00.000Z";
const T2 = "2026-11-30T11:00:00.000Z";
const T3 = "2026-11-30T12:00:00.000Z";
const depths = { sk_a: { depth: "recall", source: "learner", updatedAt: T1 } };
const conditions = { minutes: 45, source: "learner", updatedAt: T1 };
const quiz = (over: Record<string, unknown> = {}) => ({ id: "as_q", kind: "quiz", title: "Quiz 3", topics: "", skillIds: ["sk_a"], source: "manual", updatedAt: T1, ...over });
const course = (assessments: unknown[], over: Record<string, unknown> = {}) => ({ id: "course_1", version: 1, title: "Calc", status: "active", skills: ["sk_a"], updatedAt: T1, assessments, ...over });
/** What an older build writes when the learner edits the quiz's title: the item rebuilt from its field allowlist. */
const olderEdit = (title: string, at: string, extra: unknown[] = []) => j(course([{ id: "as_q", kind: "quiz", title, topics: "", skillIds: ["sk_a"], source: "manual", updatedAt: at }, ...extra], { updatedAt: at }));
const assessmentsOf = (file: Record<string, unknown>) => file.assessments as Array<Record<string, unknown>>;

describe("an ordinary pull from an older build keeps the assessment settings (fix 1)", () => {
	it("two rounds: the newer device keeps them, the repo and the older device get them back", async () => {
		const remote = new FakeRemote();
		const newer = device(remote);
		const older = device(remote);
		newer.write(FILE, j(course([quiz({ skillDepths: depths, conditions })])));
		await newer.sync();
		await older.sync();
		// the older build edits the title: its copy drops both fields; nothing changed on the newer device
		older.write(FILE, olderEdit("Quiz 3 (moved)", T2));
		await older.sync();
		// round 1 on the newer device: a plain pull, repaired, and the repair pushed
		const r1 = await newer.sync();
		assert.deepEqual(r1.pulled, [FILE]);
		assert.deepEqual(r1.merged, []);
		assert.match(r1.notes.join("\n"), /kept the assessments' depth and exam conditions an older build's copy left out/);
		const held = assessmentsOf(newer.read(FILE))[0]!;
		assert.equal(held.title, "Quiz 3 (moved)", "the older device's edit arrives");
		assert.deepEqual([held.skillDepths, held.conditions], [depths, conditions], "and the settings stay");
		assert.deepEqual(assessmentsOf(JSON.parse(remote.files.get(FILE)!.toString()))[0]!.skillDepths, depths, "the repo holds the repaired file");
		// round 2: nothing left to do here; the older device pulls the repaired copy
		assert.equal((await newer.sync()).idle, true, "the manifest agrees with the repo");
		await older.sync();
		assert.deepEqual(assessmentsOf(older.read(FILE))[0]!.conditions, conditions);
	});

	it("an explicit clear and a deletion are honoured", async () => {
		const remote = new FakeRemote();
		const newer = device(remote);
		const older = device(remote);
		// the newer device cleared both, explicitly; a second quiz will be deleted on the older device
		newer.write(FILE, j(course([quiz({ skillDepths: {}, conditions: null }), quiz({ id: "as_2", title: "Quiz 4", skillDepths: depths })])));
		await newer.sync();
		await older.sync();
		older.write(FILE, olderEdit("Quiz 3 (moved)", T3, [{ id: "as_2", deleted: true, updatedAt: T3 }]));
		await older.sync();
		await newer.sync();
		const [q, gone] = assessmentsOf(newer.read(FILE));
		assert.deepEqual([q!.skillDepths, q!.conditions], [{}, null], "the clears stay clears (the base's values never come back)");
		assert.deepEqual(gone, { id: "as_2", deleted: true, updatedAt: T3 }, "a deletion stays deleted");
	});

	it("the repair is pure: a copy that kept the fields, or set them explicitly, is taken as it is", () => {
		const mine = j(course([quiz({ skillDepths: depths, conditions })]));
		assert.equal(restoreCourseOverlayOnPull(mine, j(course([quiz({ skillDepths: {}, conditions: null, updatedAt: T2 })]))), null, "an explicit clear from a newer build");
		assert.equal(restoreCourseOverlayOnPull(mine, j(course([quiz({ skillDepths: { sk_a: { ...depths.sk_a, depth: "derive" } }, conditions, updatedAt: T2 })]))), null);
		assert.equal(restoreCourseOverlayOnPull(mine, j(course([]))), null, "an item the repo no longer has is not brought back");
		assert.equal(restoreCourseOverlayOnPull("not json", j(course([quiz()]))), null);
	});
});
