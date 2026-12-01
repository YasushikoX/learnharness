import type { CourseRecord } from "../core/contracts.ts";
import type { SessionSettingField } from "../core/feedback-changes.ts";
import { normalizeLearnerNote } from "../core/learner.ts";
import { isLessonLanguage } from "../core/language.ts";
import { classSessionPace, PACES, type Pace } from "../core/pace.ts";
import { isClassMaterial } from "../core/class-notes.ts";
import { isDifficulty, DIFFICULTIES } from "../core/difficulty.ts";
import type { ClassField } from "../agent/tools/class-facts.ts";
import { courseLanguage, parseFolderField, parseTitleField, renameCourse, setCourseFolder, setCourseLanguage, setCoursePace } from "./courses.ts";
import { setCourseDifficulty, setCourseMaterial } from "./class-notes.ts";
import { emit } from "../core/events.ts";
import { stores } from "./stores.ts";

/**
 * The writers a class change card's Undo shares with the tools that wrote it: the class settings (WP9 class_update; moved
 * here from class-changes.ts so the feedback applier writes them too), and (class redesign phase 1, S4) the two stores
 * feedback reaches that are not the class: a session's own pace and problem size ("only this session", or the session a
 * class-wide pace change was given in), and the GLOBAL learner profile's note ("How I learn best"). Each write returns
 * what was there before; status and Undo compare against what it wrote (Undo never clobbers a later edit).
 */

type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

/** A class setting's current value, as a change records it. */
export function settingOf(course: CourseRecord, field: ClassField): string | null {
	switch (field) {
		case "title":
			return course.title;
		case "language":
			return course.language ?? null;
		case "pace":
			return course.pace ?? null;
		case "folder":
			return course.folder ?? null;
		// WP11
		case "material":
			return course.material ?? null;
		case "difficulty":
			return course.difficulty ?? null;
	}
}

/** Write one class setting through the class page's own setter, with the page's own checks (review 1, finding 14: the
 *  title kept whole, no public language clear). `restore`: Undo putting back a value the page cannot set (a class that had
 *  no language stamp). */
export function writeSetting(courseId: string, field: ClassField, value: string | null, restore = false): Result<CourseRecord> {
	const fail = (error: string): Result<CourseRecord> => ({ ok: false, status: 400, error });
	let out: CourseRecord | null;
	switch (field) {
		case "title": {
			const parsed = parseTitleField(value);
			if (!parsed.ok) return fail(parsed.error);
			out = renameCourse(courseId, parsed.title);
			break;
		}
		case "language":
			if (value === null && restore) out = stores.courseStore.updateCourse(courseId, { language: undefined });
			else if (!isLessonLanguage(value)) return fail("language must be en or nb");
			else out = setCourseLanguage(courseId, value);
			break;
		case "pace":
			if (value !== null && !PACES.some((p) => p.id === value)) return fail(`pace must be ${PACES.map((p) => p.id).join(", ")}, or null for the default`);
			out = setCoursePace(courseId, (value ?? undefined) as Pace | undefined);
			break;
		case "folder": {
			const parsed = parseFolderField(value);
			if (!parsed.ok) return fail(parsed.error);
			out = setCourseFolder(courseId, parsed.folder);
			break;
		}
		// WP11: how the class is taught (null: back to the default)
		case "material":
			if (value !== null && !isClassMaterial(value)) return fail("material must be reasoning, memorization or mixed, or null for the default (mixed)");
			out = setCourseMaterial(courseId, value ?? undefined);
			break;
		case "difficulty":
			if (value !== null && !isDifficulty(value)) return fail(`difficulty must be ${DIFFICULTIES.map((d) => d.id).join(", ")}, or null for the default`);
			out = setCourseDifficulty(courseId, value ?? undefined);
			break;
	}
	return out ? { ok: true, value: out } : { ok: false, status: 404, error: "Unknown course" };
}

/** The settings a running session reads per turn that a class change also reaches (S4 review 6: language too). */
export type SessionStampField = SessionSettingField | "language";

/** A session's own setting (null: absent, the default). */
export function sessionSettingOf(chatId: string, field: SessionStampField): string | null {
	return (stores.chatStore.getChat(chatId)?.settings?.[field] as string | undefined) ?? null;
}

/** What a session of this class is stamped with at birth for one field (S4 review 6: what "back to the default" means for
 *  a running session): pace, the class's, else an explicitly saved global default, else the class default (efficient);
 *  problem size, the class's (absent: the global default); language, the class's. */
export function sessionDefaultOf(course: CourseRecord, field: SessionStampField): string | null {
	switch (field) {
		case "pace":
			return classSessionPace(undefined, course.pace, stores.settingsStore.readSettings()?.general?.pace);
		case "difficulty":
			return course.difficulty ?? null;
		case "language":
			return courseLanguage(course);
	}
}

/** Set (or, null, drop) one of a session's own settings: read fresh by every turn, so its next turn follows it. Emits
 *  record-changed so the session's toolbar shows it at once (S4 review 10). */
export function writeSessionSetting(chatId: string, field: SessionStampField, value: string | null): Result<{ before: string | null; after: string | null }> {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat) return { ok: false, status: 404, error: "Unknown chat" };
	const settings = { ...(chat.settings ?? {}) } as Record<string, unknown>;
	const before = (settings[field] as string | undefined) ?? null;
	if (value === null) delete settings[field];
	else settings[field] = value;
	stores.chatStore.saveSettings(chatId, settings as NonNullable<typeof chat.settings>);
	emit("record-changed", { chatId });
	return { ok: true, value: { before, after: value } };
}

/** The learner's own note in Settings → Learner (null: none). */
export function learnerNoteOf(): string | null {
	return stores.settingsStore.readSettings()?.learner?.note ?? null;
}

/** Write the learner's note (null: none), read-modify-write of the learner section only (as its settings route does). */
export function writeLearnerNote(note: string | null): Result<{ before: string | null; after: string | null }> {
	const record = stores.settingsStore.readSettings() ?? { version: 1 };
	const before = record.learner?.note ?? null;
	const { note: _old, ...learner } = record.learner ?? {};
	const next = normalizeLearnerNote(note ?? undefined);
	stores.settingsStore.writeSettings({ ...record, learner: { ...learner, ...(next ? { note: next } : {}) } });
	return { ok: true, value: { before, after: learnerNoteOf() } };
}
