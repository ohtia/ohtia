import { isUnicodeText } from "./canonical-json.js";
import { isDiagnosticTime } from "./diagnostics.js";
import { utf8Size } from "./port.js";

/** Bounds of one private note revision, counted in Unicode code points. */
export const privateNoteLimits = Object.freeze({
  titleCodePoints: 200,
  bodyCodePoints: 20_000,
  bodyBytes: 80_000,
});

export const privateNotePageMaximum = 50;

export interface PrivateNoteReference {
  readonly artifact: "conversation_message";
  readonly id: string;
  readonly revision: 1;
}

export interface PrivateNoteCreatePayload {
  readonly projectId: string;
  readonly title: string;
  readonly body: string;
  readonly reference: PrivateNoteReference | null;
}

export interface PrivateNoteSavePayload extends PrivateNoteCreatePayload {
  readonly noteId: string;
  readonly expectedSequence: number;
}

/** The hashed identity of one write; the body is represented by its SHA-256. */
export type PrivateNoteIntent =
  | {
      readonly kind: "create";
      readonly title: string;
      readonly bodySha256: string;
      readonly reference: PrivateNoteReference | null;
    }
  | {
      readonly kind: "save";
      readonly noteId: string;
      readonly expectedSequence: number;
      readonly title: string;
      readonly bodySha256: string;
      readonly reference: PrivateNoteReference | null;
    };

export interface PrivateNoteRevision {
  readonly projectId: string;
  readonly noteId: string;
  readonly revisionId: string;
  readonly sequence: number;
  readonly parentRevisionId: string | null;
  readonly title: string;
  readonly reference: PrivateNoteReference | null;
  readonly savedAt: string;
  readonly bodySha256: string;
  readonly author: "researcher";
}

export interface PrivateNoteSummary {
  readonly noteId: string;
  readonly revisionId: string;
  readonly title: string;
  readonly sequence: number;
  readonly savedAt: string;
}

export interface PrivateNoteCursor {
  readonly savedAt: string;
  readonly noteId: string;
}

export interface PrivateNotePage {
  readonly projectId: string;
  readonly notes: readonly PrivateNoteSummary[];
  readonly next: PrivateNoteCursor | null;
  readonly hasMore: boolean;
}

export interface PrivateNoteWriteResult {
  readonly resultId: string;
  readonly privateNoteChange: { readonly revision: PrivateNoteRevision };
}

export interface PrivateNoteReceipt {
  readonly projectId: string;
  readonly operationId: string;
  readonly receipt: PrivateNoteWriteResult | null;
}

// Controls and Unicode line or paragraph separators; built from escapes to keep the source ASCII.
const titleControls = new RegExp("[\\p{Cc}\\u2028\\u2029]", "u");
const bodyControls = titleControls;

function codePoints(value: string): number {
  return Array.from(value).length;
}

/** One line of 1 to 200 code points in NFC, without surrounding whitespace or controls. */
export function isPrivateNoteTitle(value: unknown): value is string {
  return (
    isUnicodeText(value) &&
    value.length > 0 &&
    value.length <= privateNoteLimits.titleCodePoints * 2 &&
    value.trim() === value &&
    !titleControls.test(value) &&
    value.normalize("NFC") === value &&
    codePoints(value) <= privateNoteLimits.titleCodePoints
  );
}

/** Up to 20,000 code points in NFC; line feed and tab are the only admitted controls. */
export function isPrivateNoteBody(value: unknown): value is string {
  return (
    isUnicodeText(value) &&
    value.length <= privateNoteLimits.bodyCodePoints * 2 &&
    !bodyControls.test(value.replace(/[\n\t]/g, "")) &&
    value.normalize("NFC") === value &&
    codePoints(value) <= privateNoteLimits.bodyCodePoints &&
    utf8Size(value) <= privateNoteLimits.bodyBytes
  );
}

/** Count code points the way the note limits do, for presentation. */
export function privateNoteLength(value: string): number {
  return codePoints(value);
}

function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

const researchId = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function id(value: unknown): value is string {
  return typeof value === "string" && researchId.test(value);
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function sequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function isPrivateNoteReference(value: unknown): value is PrivateNoteReference | null {
  return (
    value === null ||
    (record(value, ["artifact", "id", "revision"]) &&
      value.artifact === "conversation_message" &&
      id(value.id) &&
      value.revision === 1)
  );
}

const intentKeys = ["kind", "title", "bodySha256", "reference"] as const;

export function isPrivateNoteIntent(value: unknown): value is PrivateNoteIntent {
  const shaped =
    (record(value, intentKeys) && value.kind === "create") ||
    (record(value, [...intentKeys, "noteId", "expectedSequence"]) &&
      value.kind === "save" &&
      id(value.noteId) &&
      sequence(value.expectedSequence));
  if (!shaped) return false;
  return (
    isPrivateNoteTitle(value.title) &&
    sha256(value.bodySha256) &&
    isPrivateNoteReference(value.reference)
  );
}

export function samePrivateNoteReference(
  a: PrivateNoteReference | null,
  b: PrivateNoteReference | null,
): boolean {
  return a === null || b === null ? a === b : a.id === b.id;
}

export function isPrivateNoteRevision(value: unknown): value is PrivateNoteRevision {
  return (
    record(value, [
      "projectId",
      "noteId",
      "revisionId",
      "sequence",
      "parentRevisionId",
      "title",
      "reference",
      "savedAt",
      "bodySha256",
      "author",
    ]) &&
    id(value.projectId) &&
    id(value.noteId) &&
    id(value.revisionId) &&
    sequence(value.sequence) &&
    (value.parentRevisionId === null ? value.sequence === 1 : value.sequence > 1) &&
    (value.parentRevisionId === null ||
      (id(value.parentRevisionId) && value.parentRevisionId !== value.revisionId)) &&
    isPrivateNoteTitle(value.title) &&
    isPrivateNoteReference(value.reference) &&
    isDiagnosticTime(value.savedAt) &&
    sha256(value.bodySha256) &&
    value.author === "researcher"
  );
}

export function isPrivateNoteSummary(value: unknown): value is PrivateNoteSummary {
  return (
    record(value, ["noteId", "revisionId", "title", "sequence", "savedAt"]) &&
    id(value.noteId) &&
    id(value.revisionId) &&
    isPrivateNoteTitle(value.title) &&
    sequence(value.sequence) &&
    isDiagnosticTime(value.savedAt)
  );
}

export function isPrivateNoteCursor(value: unknown): value is PrivateNoteCursor {
  return (
    record(value, ["savedAt", "noteId"]) && isDiagnosticTime(value.savedAt) && id(value.noteId)
  );
}

/** Newest current revision first, then descending identity, strictly after the cursor. */
export function privateNoteBefore(a: PrivateNoteCursor, b: PrivateNoteCursor): boolean {
  return a.savedAt > b.savedAt || (a.savedAt === b.savedAt && a.noteId > b.noteId);
}

export function isPrivateNotePage(value: unknown, count = privateNotePageMaximum): boolean {
  if (
    !record(value, ["projectId", "notes", "next", "hasMore"]) ||
    !id(value.projectId) ||
    !Array.isArray(value.notes) ||
    typeof value.hasMore !== "boolean"
  )
    return false;
  const notes: readonly unknown[] = value.notes;
  if (notes.length > count) return false;
  let last: PrivateNoteSummary | undefined;
  for (const note of notes) {
    if (!isPrivateNoteSummary(note) || (last && !privateNoteBefore(last, note))) return false;
    last = note;
  }
  return value.hasMore
    ? !!last &&
        isPrivateNoteCursor(value.next) &&
        value.next.savedAt === last.savedAt &&
        value.next.noteId === last.noteId
    : value.next === null;
}

export function isPrivateNoteWrite(value: unknown): value is PrivateNoteWriteResult {
  return (
    record(value, ["resultId", "privateNoteChange"]) &&
    record(value.privateNoteChange, ["revision"]) &&
    isPrivateNoteRevision(value.privateNoteChange.revision) &&
    value.resultId === value.privateNoteChange.revision.revisionId
  );
}

/** An intent whose body digest may be unknown to the caller. */
export type PrivateNoteMatchIntent = PrivateNoteIntent extends infer I
  ? I extends PrivateNoteIntent
    ? Omit<I, "bodySha256"> & { readonly bodySha256: string | undefined }
    : never
  : never;

/**
 * A committed revision must be exactly what the intent asked to write. A caller that sent the
 * body inline has no digest at hand and passes `bodySha256: undefined`.
 */
export function privateNoteWriteMatches(
  result: unknown,
  projectId: unknown,
  intent: PrivateNoteMatchIntent | undefined,
): boolean {
  if (!isPrivateNoteWrite(result) || !intent) return false;
  const { revision } = result.privateNoteChange;
  return (
    revision.projectId === projectId &&
    revision.title === intent.title &&
    (intent.bodySha256 === undefined || revision.bodySha256 === intent.bodySha256) &&
    samePrivateNoteReference(revision.reference, intent.reference) &&
    (intent.kind === "create"
      ? revision.sequence === 1
      : revision.noteId === intent.noteId && revision.sequence === intent.expectedSequence + 1)
  );
}
