import { sql } from "kysely";
import { objects as previous } from "./0041_manuscript_revisions.mjs";

/** @param {string} name */
const uuid = (name) =>
  `typeof(${name})='blob' AND length(${name})=16 AND substr(hex(${name}),13,1)='7' AND substr(hex(${name}),17,1) IN ('8','9','A','B')`;

export const tables = {
  private_notes: `CREATE TABLE private_notes (
    id BLOB PRIMARY KEY NOT NULL CHECK (${uuid("id")}),
    project_id BLOB NOT NULL REFERENCES projects(id),
    current_revision_id BLOB NOT NULL,
    UNIQUE(project_id,id),
    FOREIGN KEY(id,current_revision_id) REFERENCES private_note_revisions(note_id,id) DEFERRABLE INITIALLY DEFERRED
  )`,
  private_note_revisions: `CREATE TABLE private_note_revisions (
    id BLOB PRIMARY KEY NOT NULL CHECK (${uuid("id")}),
    note_id BLOB NOT NULL REFERENCES private_notes(id),
    sequence INTEGER NOT NULL CHECK (typeof(sequence)='integer' AND sequence BETWEEN 1 AND 9007199254740991),
    parent_revision_id BLOB,
    title TEXT NOT NULL CHECK (typeof(title)='text' AND length(title) BETWEEN 1 AND 200 AND trim(title)=title AND instr(title,char(10))=0 AND instr(title,char(9))=0 AND instr(title,char(0))=0),
    body TEXT NOT NULL CHECK (typeof(body)='text' AND length(body)<=20000 AND length(CAST(body AS BLOB))<=80000 AND instr(body,char(0))=0),
    body_sha256 BLOB NOT NULL CHECK (typeof(body_sha256)='blob' AND length(body_sha256)=32),
    reference_message_id BLOB REFERENCES messages(id),
    author_kind TEXT NOT NULL CHECK (author_kind='researcher'),
    saved_at TEXT NOT NULL CHECK (typeof(saved_at)='text' AND length(saved_at)=24 AND strftime('%Y-%m-%dT%H:%M:%fZ',saved_at,'+0 seconds') IS saved_at),
    operation_id TEXT NOT NULL UNIQUE REFERENCES command_receipts(operation_id) DEFERRABLE INITIALLY DEFERRED,
    UNIQUE(note_id,id),
    UNIQUE(note_id,sequence),
    UNIQUE(note_id,parent_revision_id),
    FOREIGN KEY(note_id,parent_revision_id) REFERENCES private_note_revisions(note_id,id),
    CHECK ((sequence=1)=(parent_revision_id IS NULL)),
    CHECK (parent_revision_id IS NOT id)
  )`,
};

export const objects = {
  receipts_commands: previous.receipts_commands.replace(
    "'manuscript.save'",
    "'manuscript.save','privateNote.create','privateNote.save'",
  ),
  private_notes_project: "CREATE INDEX private_notes_project ON private_notes(project_id,id)",
  private_note_initial: `CREATE TRIGGER private_note_initial BEFORE INSERT ON private_notes
    WHEN NOT EXISTS (SELECT 1 FROM projects WHERE id=NEW.project_id AND project_type='thesis' AND setup_confirmed_at IS NOT NULL)
    BEGIN SELECT RAISE(ABORT,'Private note requires a confirmed thesis'); END`,
  private_note_advance: `CREATE TRIGGER private_note_advance BEFORE UPDATE ON private_notes
    WHEN NEW.id<>OLD.id OR NEW.project_id<>OLD.project_id
      OR NOT EXISTS (SELECT 1 FROM private_note_revisions WHERE note_id=OLD.id AND id=NEW.current_revision_id AND parent_revision_id=OLD.current_revision_id)
    BEGIN SELECT RAISE(ABORT,'Invalid private note pointer advancement'); END`,
  private_note_delete: `CREATE TRIGGER private_note_delete BEFORE DELETE ON private_notes
    BEGIN SELECT RAISE(ABORT,'Private notes have no retention contract'); END`,
  private_note_revision_append: `CREATE TRIGGER private_note_revision_append BEFORE INSERT ON private_note_revisions
    WHEN EXISTS (SELECT 1 FROM command_receipts WHERE operation_id=NEW.operation_id)
      OR NOT EXISTS (SELECT 1 FROM private_notes n WHERE n.id=NEW.note_id
        AND ((NEW.parent_revision_id IS NULL AND n.current_revision_id=NEW.id AND NOT EXISTS (SELECT 1 FROM private_note_revisions WHERE note_id=n.id))
          OR (NEW.parent_revision_id=n.current_revision_id AND NEW.sequence=(SELECT sequence+1 FROM private_note_revisions WHERE id=n.current_revision_id))))
      OR (NEW.reference_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM private_notes n
        JOIN conversations c ON c.project_id=n.project_id
        JOIN messages m ON m.conversation_id=c.id
        WHERE n.id=NEW.note_id AND m.id=NEW.reference_message_id AND (m.author_kind='researcher' OR m.ending='complete')))
    BEGIN SELECT RAISE(ABORT,'Invalid private note revision predecessor or reference'); END`,
  private_note_revision_advance: `CREATE TRIGGER private_note_revision_advance AFTER INSERT ON private_note_revisions
    WHEN NEW.parent_revision_id IS NOT NULL
    BEGIN UPDATE private_notes SET current_revision_id=NEW.id WHERE id=NEW.note_id; END`,
  private_note_receipt_scope: `CREATE TRIGGER private_note_receipt_scope BEFORE INSERT ON command_receipts
    WHEN (NEW.command='privateNote.create' AND NOT EXISTS (SELECT 1 FROM private_note_revisions
      WHERE id=NEW.result_id AND operation_id=NEW.operation_id AND sequence=1))
      OR (NEW.command='privateNote.save' AND NOT EXISTS (SELECT 1 FROM private_note_revisions r JOIN private_notes n ON n.id=r.note_id
        WHERE r.id=NEW.result_id AND r.operation_id=NEW.operation_id AND r.sequence>1 AND n.current_revision_id=r.id))
      OR EXISTS (SELECT 1 FROM private_note_revisions r WHERE r.operation_id=NEW.operation_id AND
        (NEW.command NOT IN ('privateNote.create','privateNote.save') OR r.id<>NEW.result_id))
    BEGIN SELECT RAISE(ABORT,'Invalid private note receipt'); END`,
  private_note_revision_update: `CREATE TRIGGER private_note_revision_update BEFORE UPDATE ON private_note_revisions
    BEGIN SELECT RAISE(ABORT,'Immutable private note revision'); END`,
  private_note_revision_delete: `CREATE TRIGGER private_note_revision_delete BEFORE DELETE ON private_note_revisions
    BEGIN SELECT RAISE(ABORT,'Immutable private note revision'); END`,
};

/** @param {import("kysely").Kysely<unknown>} db */
export async function up(db) {
  for (const statement of Object.values(tables)) await sql.raw(statement).execute(db);
  await sql.raw("DROP TRIGGER receipts_commands").execute(db);
  for (const statement of Object.values(objects)) await sql.raw(statement).execute(db);
}
