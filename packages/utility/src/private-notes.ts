import type { Kysely } from "kysely";
import {
  canonicalJson,
  failure,
  isPrivateNoteBody,
  isPrivateNoteIntent,
  isPrivateNoteReference,
  isPrivateNoteTitle,
  splitText,
  staleRevision,
  type Outcome,
  type PrivateNoteIntent,
  type PrivateNoteReference,
  type PrivateNoteRevision,
  type PrivateNoteWriteResult,
  type ResearchInputs,
  type ResearchOutputs,
  type ResearchPayloads,
} from "@ohtia/contracts";
import { bytes, identifier, newId, type ResearchSchema } from "./research.js";
import { digest, storedText } from "./research-text.js";
import { confirmedThesis, messageArtifactExists } from "./thesis-profile.js";

export interface PrivateNoteRow {
  id: Uint8Array;
  project_id: Uint8Array;
  current_revision_id: Uint8Array;
}

export interface PrivateNoteRevisionRow {
  id: Uint8Array;
  note_id: Uint8Array;
  sequence: number;
  parent_revision_id: Uint8Array | null;
  title: string;
  body: string;
  body_sha256: Uint8Array;
  reference_message_id: Uint8Array | null;
  author_kind: "researcher";
  saved_at: string;
  operation_id: string;
}

export interface PrivateNoteSchema {
  private_notes: PrivateNoteRow;
  private_note_revisions: PrivateNoteRevisionRow;
}

type Database = Kysely<ResearchSchema>;
export type PrivateNoteCommand = "privateNote.create" | "privateNote.save";

export function privateNoteCommand(kind: PrivateNoteIntent["kind"]): PrivateNoteCommand {
  return kind === "create" ? "privateNote.create" : "privateNote.save";
}

export function privateNoteIntentHash(projectId: string, intent: PrivateNoteIntent): string {
  return digest(canonicalJson({ projectId, intent }));
}

/**
 * The hashed intent of a write whose body is inline text or the descriptor of its staged parts.
 * The operation identifier binds this intent independently of the window subscription.
 */
export function privateNoteIntent(
  command: PrivateNoteCommand,
  payload: {
    readonly title: string;
    readonly body: string | { readonly sha256: string };
    readonly reference: PrivateNoteReference | null;
    readonly noteId?: string;
    readonly expectedSequence?: number;
  },
): PrivateNoteIntent {
  const { title, body, reference } = payload;
  if (typeof body === "string" && !isPrivateNoteBody(body))
    throw new Error("Invalid private note body.");
  const bodySha256 = typeof body === "string" ? digest(body) : body.sha256;
  if (command === "privateNote.create") return { kind: "create", title, bodySha256, reference };
  const { noteId, expectedSequence } = payload;
  if (noteId === undefined || expectedSequence === undefined)
    throw new Error("Invalid private note save.");
  return { kind: "save", noteId, expectedSequence, title, bodySha256, reference };
}

function revisionQuery(db: Database, project: Uint8Array, noteId: string) {
  return db
    .selectFrom("private_note_revisions as r")
    .innerJoin("private_notes as n", "n.id", "r.note_id")
    .selectAll("r")
    .where("n.project_id", "=", project)
    .where("n.id", "=", bytes(noteId));
}

function reference(row: PrivateNoteRevisionRow): PrivateNoteReference | null {
  return row.reference_message_id
    ? { artifact: "conversation_message", id: identifier(row.reference_message_id), revision: 1 }
    : null;
}

function metadata(projectId: string, row: PrivateNoteRevisionRow): PrivateNoteRevision {
  const bodySha256 = Buffer.from(row.body_sha256).toString("hex");
  if (
    !isPrivateNoteTitle(row.title) ||
    !isPrivateNoteBody(row.body) ||
    digest(row.body) !== bodySha256
  )
    throw new Error("Invalid retained private note revision.");
  return {
    projectId,
    noteId: identifier(row.note_id),
    revisionId: identifier(row.id),
    sequence: row.sequence,
    parentRevisionId: row.parent_revision_id && identifier(row.parent_revision_id),
    title: row.title,
    reference: reference(row),
    savedAt: row.saved_at,
    bodySha256,
    author: row.author_kind,
  };
}

export async function applyPrivateNoteCommand(
  db: Database,
  input: {
    [K in PrivateNoteCommand]: {
      command: K;
      operationId: string;
      payload: ResearchPayloads[K];
    };
  }[PrivateNoteCommand],
  now: string,
): Promise<Outcome<Uint8Array>> {
  const { title, body, reference: link } = input.payload;
  if (!isPrivateNoteTitle(title) || !isPrivateNoteBody(body) || !isPrivateNoteReference(link))
    return failure("invalid_message");
  const thesis = await confirmedThesis(db, input.payload.projectId);
  if (!thesis.ok) return thesis;
  const project = thesis.value;
  if (link && !(await messageArtifactExists(db, project, link.id)))
    return failure("record_not_found");
  const id = newId();
  let noteId: Uint8Array;
  let parent: Uint8Array | null = null;
  let sequence = 1;
  if (input.command === "privateNote.create") {
    noteId = newId();
    await db
      .insertInto("private_notes")
      .values({ id: noteId, project_id: project, current_revision_id: id })
      .execute();
  } else {
    const { noteId: note, expectedSequence } = input.payload;
    const current = await revisionQuery(db, project, note)
      .whereRef("r.id", "=", "n.current_revision_id")
      .executeTakeFirst();
    if (!current) return failure("record_not_found");
    if (current.sequence !== expectedSequence) return staleRevision(current.sequence);
    if (current.sequence >= Number.MAX_SAFE_INTEGER) return failure("limit_reached");
    noteId = current.note_id;
    parent = current.id;
    sequence = current.sequence + 1;
  }
  await db
    .insertInto("private_note_revisions")
    .values({
      id,
      note_id: noteId,
      sequence,
      parent_revision_id: parent,
      title,
      body,
      body_sha256: Buffer.from(digest(body), "hex"),
      reference_message_id: link ? bytes(link.id) : null,
      author_kind: "researcher",
      saved_at: now,
      operation_id: input.operationId,
    })
    .execute();
  return { ok: true, value: id };
}

export async function privateNoteReceiptResult(
  db: Database,
  command: PrivateNoteCommand,
  id: Uint8Array,
): Promise<PrivateNoteWriteResult> {
  const row = await db
    .selectFrom("private_note_revisions as r")
    .innerJoin("private_notes as n", "n.id", "r.note_id")
    .selectAll("r")
    .select("n.project_id")
    .where("r.id", "=", id)
    .executeTakeFirstOrThrow();
  const revision = metadata(identifier(row.project_id), row);
  if ((command === "privateNote.create") !== (revision.sequence === 1))
    throw new Error("Invalid private note receipt.");
  return { resultId: revision.revisionId, privateNoteChange: { revision } };
}

export async function readPrivateNoteReceipt(
  db: Database,
  { projectId, operationId, intent }: ResearchInputs["privateNote.receipt"],
): Promise<Outcome<ResearchOutputs["privateNote.receipt"]>> {
  if (!isPrivateNoteIntent(intent)) return failure("invalid_message");
  const thesis = await confirmedThesis(db, projectId);
  if (!thesis.ok) return thesis;
  const row = await db
    .selectFrom("command_receipts")
    .selectAll()
    .where("operation_id", "=", operationId)
    .executeTakeFirst();
  if (!row) return { ok: true, value: { projectId, operationId, receipt: null } };
  const command = privateNoteCommand(intent.kind);
  if (
    row.command !== command ||
    Buffer.from(row.payload_sha256).toString("hex") !== privateNoteIntentHash(projectId, intent)
  )
    return failure("operation_conflict");
  const receipt = await privateNoteReceiptResult(db, command, row.result_id);
  const revision = receipt.privateNoteChange.revision;
  if (
    revision.projectId !== projectId ||
    (intent.kind === "save" && revision.noteId !== intent.noteId)
  )
    return failure("operation_conflict");
  return { ok: true, value: { projectId, operationId, receipt } };
}

export async function listPrivateNotes(
  db: Database,
  { projectId, cursor, count }: ResearchInputs["privateNote.list"],
): Promise<Outcome<ResearchOutputs["privateNote.list"]>> {
  const thesis = await confirmedThesis(db, projectId);
  if (!thesis.ok) return thesis;
  let query = db
    .selectFrom("private_notes as n")
    .innerJoin("private_note_revisions as r", "r.id", "n.current_revision_id")
    .select(["n.id", "r.id as revision_id", "r.title", "r.sequence", "r.saved_at"])
    .where("n.project_id", "=", thesis.value);
  if (cursor) {
    const noteId = bytes(cursor.noteId);
    query = query.where((eb) =>
      eb.or([
        eb("r.saved_at", "<", cursor.savedAt),
        eb.and([eb("r.saved_at", "=", cursor.savedAt), eb("n.id", "<", noteId)]),
      ]),
    );
  }
  const rows = await query
    .orderBy("r.saved_at", "desc")
    .orderBy("n.id", "desc")
    .limit(count + 1)
    .execute();
  const notes = rows.slice(0, count).map((row) => {
    if (!isPrivateNoteTitle(row.title)) throw new Error("Invalid retained private note title.");
    return {
      noteId: identifier(row.id),
      revisionId: identifier(row.revision_id),
      title: row.title,
      sequence: row.sequence,
      savedAt: row.saved_at,
    };
  });
  const last = notes.at(-1);
  const hasMore = rows.length > count && last !== undefined;
  return {
    ok: true,
    value: {
      projectId,
      notes,
      next: hasMore ? { savedAt: last.savedAt, noteId: last.noteId } : null,
      hasMore,
    },
  };
}

async function revision(
  db: Database,
  projectId: string,
  noteId: string,
  revisionId: string | null,
): Promise<Outcome<PrivateNoteRevisionRow>> {
  const thesis = await confirmedThesis(db, projectId);
  if (!thesis.ok) return thesis;
  const query = revisionQuery(db, thesis.value, noteId);
  const row = await (
    revisionId === null
      ? query.whereRef("r.id", "=", "n.current_revision_id")
      : query.where("r.id", "=", bytes(revisionId))
  ).executeTakeFirst();
  return row ? { ok: true, value: row } : failure("record_not_found");
}

export async function readPrivateNote(
  db: Database,
  { projectId, noteId, revisionId }: ResearchInputs["privateNote.read"],
): Promise<Outcome<ResearchOutputs["privateNote.read"]>> {
  const row = await revision(db, projectId, noteId, revisionId);
  if (!row.ok) return row;
  const value = metadata(projectId, row.value);
  return {
    ok: true,
    value: { revision: value, body: storedText(row.value.body, value.revisionId) },
  };
}

export async function readPrivateNotePart(
  db: Database,
  { projectId, noteId, revisionId, index }: ResearchInputs["privateNote.readPart"],
): Promise<Outcome<ResearchOutputs["privateNote.readPart"]>> {
  const row = await revision(db, projectId, noteId, revisionId);
  if (!row.ok) return row;
  metadata(projectId, row.value);
  const text = splitText(row.value.body)[index - 1];
  return text
    ? { ok: true, value: { projectId, noteId, revisionId, index, text } }
    : failure("record_not_found");
}

/** The project's revision count, which advances with every committed note save. */
export async function privateNoteRevisionCount(db: Database, project: Uint8Array): Promise<number> {
  const row = await db
    .selectFrom("private_notes as n")
    .innerJoin("private_note_revisions as r", "r.note_id", "n.id")
    .where("n.project_id", "=", project)
    .select((eb) => eb.fn.countAll<number>().as("revisions"))
    .executeTakeFirstOrThrow();
  return row.revisions;
}
