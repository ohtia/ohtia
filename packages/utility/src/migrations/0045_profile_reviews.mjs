import { sql } from "kysely";
import { objects as previous } from "./0044_private_notes.mjs";

/** @param {string} name */
const uuid = (name) =>
  `typeof(${name})='blob' AND length(${name})=16 AND substr(hex(${name}),13,1)='7' AND substr(hex(${name}),17,1) IN ('8','9','A','B')`;

export const tables = {
  thesis_profile_reviews: `CREATE TABLE thesis_profile_reviews (
    id BLOB PRIMARY KEY NOT NULL CHECK (${uuid("id")}),
    project_id BLOB NOT NULL REFERENCES projects(id),
    profile_revision_id BLOB NOT NULL,
    sequence INTEGER NOT NULL CHECK (typeof(sequence)='integer' AND sequence BETWEEN 1 AND 9007199254740991),
    previous_review_id BLOB,
    decision TEXT NOT NULL CHECK (decision IN ('confirmed','rejected','unresolved')),
    actor TEXT NOT NULL CHECK (actor='researcher'),
    scope TEXT NOT NULL CHECK (scope='whole-profile'),
    synthesis_version INTEGER NOT NULL CHECK (synthesis_version=1),
    locale TEXT NOT NULL CHECK (typeof(locale)='text' AND length(locale) BETWEEN 2 AND 35),
    conditions TEXT NOT NULL CHECK (typeof(conditions)='text' AND length(CAST(conditions AS BLOB))<=4121 AND json_valid(conditions) AND json_type(conditions)='array' AND json_array_length(conditions)<=8 AND (decision<>'unresolved' OR json_array_length(conditions)>0)),
    observed_at TEXT NOT NULL CHECK (typeof(observed_at)='text' AND length(observed_at)=24 AND strftime('%Y-%m-%dT%H:%M:%fZ',observed_at,'+0 seconds') IS observed_at),
    operation_id TEXT NOT NULL UNIQUE REFERENCES command_receipts(operation_id) DEFERRABLE INITIALLY DEFERRED,
    UNIQUE(project_id,id),
    UNIQUE(project_id,sequence),
    FOREIGN KEY(project_id,profile_revision_id) REFERENCES thesis_profile_revisions(project_id,id),
    FOREIGN KEY(project_id,previous_review_id) REFERENCES thesis_profile_reviews(project_id,id),
    CHECK ((sequence=1)=(previous_review_id IS NULL))
  )`,
};

export const objects = {
  receipts_commands: previous.receipts_commands.replace("'profile.save'", "'profile.save','profile.review'"),
  profile_review_append: `CREATE TRIGGER profile_review_append BEFORE INSERT ON thesis_profile_reviews
    WHEN EXISTS (SELECT 1 FROM command_receipts WHERE operation_id=NEW.operation_id)
      OR NOT EXISTS (SELECT 1 FROM thesis_profile_heads h JOIN projects p ON p.id=h.project_id
        WHERE h.project_id=NEW.project_id AND h.revision_id=NEW.profile_revision_id
          AND p.project_type='thesis' AND p.setup_confirmed_at IS NOT NULL)
      OR NEW.sequence<>1+COALESCE((SELECT MAX(sequence) FROM thesis_profile_reviews WHERE project_id=NEW.project_id),0)
      OR NEW.previous_review_id IS NOT (SELECT id FROM thesis_profile_reviews WHERE project_id=NEW.project_id ORDER BY sequence DESC LIMIT 1)
    BEGIN SELECT RAISE(ABORT,'Invalid thesis profile review inputs'); END`,
  profile_review_update: `CREATE TRIGGER profile_review_update BEFORE UPDATE ON thesis_profile_reviews
    BEGIN SELECT RAISE(ABORT,'Immutable thesis profile review'); END`,
  profile_review_delete: `CREATE TRIGGER profile_review_delete BEFORE DELETE ON thesis_profile_reviews
    BEGIN SELECT RAISE(ABORT,'Immutable thesis profile review'); END`,
  profile_review_receipt: `CREATE TRIGGER profile_review_receipt BEFORE INSERT ON command_receipts
    WHEN (NEW.command='profile.review' AND (NEW.error_code IS NOT NULL OR NOT EXISTS
      (SELECT 1 FROM thesis_profile_reviews WHERE id=NEW.result_id AND operation_id=NEW.operation_id)))
      OR EXISTS (SELECT 1 FROM thesis_profile_reviews WHERE operation_id=NEW.operation_id
        AND (NEW.command<>'profile.review' OR id<>NEW.result_id))
    BEGIN SELECT RAISE(ABORT,'Invalid thesis profile review receipt'); END`,
};

/** @param {import("kysely").Kysely<unknown>} db */
export async function up(db) {
  for (const statement of Object.values(tables)) await sql.raw(statement).execute(db);
  await sql.raw("DROP TRIGGER receipts_commands").execute(db);
  for (const statement of Object.values(objects)) await sql.raw(statement).execute(db);
}
