import { sql } from "kysely";
import { objects as previous } from "./0045_profile_reviews.mjs";

export const tables = {
  research_focus_revisions: `CREATE TABLE research_focus_revisions (
    id BLOB PRIMARY KEY NOT NULL CHECK (typeof(id)='blob' AND length(id)=16 AND substr(hex(id),13,1)='7' AND substr(hex(id),17,1) IN ('8','9','A','B')),
    project_id BLOB NOT NULL REFERENCES projects(id),
    revision INTEGER NOT NULL CHECK (typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
    action TEXT NOT NULL CHECK (action IN ('capture_context','clarify_question','review_existing_work','take_notes','write_manuscript')),
    profile_revision_id BLOB,
    stage TEXT,
    stage_decision_id BLOB,
    stage_revision INTEGER,
    suggestion_action_id TEXT,
    suggestion_wording TEXT,
    suggestion_locale TEXT,
    actor TEXT NOT NULL CHECK (actor='researcher'),
    observed_at TEXT NOT NULL CHECK (typeof(observed_at)='text' AND length(observed_at)=24 AND strftime('%Y-%m-%dT%H:%M:%fZ',observed_at,'+0 seconds') IS observed_at),
    operation_id TEXT NOT NULL UNIQUE REFERENCES command_receipts(operation_id) DEFERRABLE INITIALLY DEFERRED,
    UNIQUE(project_id,revision),
    FOREIGN KEY(project_id,profile_revision_id) REFERENCES thesis_profile_revisions(project_id,id),
    FOREIGN KEY(project_id,stage,stage_decision_id) REFERENCES research_stage_decisions(project_id,stage,id),
    CHECK ((stage IS NULL AND stage_decision_id IS NULL AND stage_revision IS NULL)
      OR (stage IS NOT NULL AND stage_decision_id IS NOT NULL AND typeof(stage_revision)='integer' AND stage_revision>0)),
    CHECK ((suggestion_action_id IS NULL AND suggestion_wording IS NULL AND suggestion_locale IS NULL)
      OR (typeof(suggestion_action_id)='text' AND length(suggestion_action_id) BETWEEN 1 AND 128
        AND typeof(suggestion_wording)='text' AND length(CAST(suggestion_wording AS BLOB)) BETWEEN 1 AND 512
        AND typeof(suggestion_locale)='text' AND length(suggestion_locale) BETWEEN 2 AND 35))
  )`,
};

export const objects = {
  receipts_commands: previous.receipts_commands.replace("'profile.review'", "'profile.review','focus.select'"),
  research_focus_append: `CREATE TRIGGER research_focus_append BEFORE INSERT ON research_focus_revisions
    WHEN NOT EXISTS (SELECT 1 FROM projects WHERE id=NEW.project_id AND project_type='thesis' AND setup_confirmed_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM command_receipts WHERE operation_id=NEW.operation_id)
      OR NEW.revision<>1+COALESCE((SELECT MAX(revision) FROM research_focus_revisions WHERE project_id=NEW.project_id),0)
      OR NEW.profile_revision_id IS NOT (SELECT revision_id FROM thesis_profile_heads WHERE project_id=NEW.project_id)
      OR (NEW.stage IS NOT NULL AND NOT EXISTS (SELECT 1 FROM research_stage_decisions d
        WHERE d.project_id=NEW.project_id AND d.stage=NEW.stage AND d.id=NEW.stage_decision_id
          AND d.revision=NEW.stage_revision AND d.kind IN ('enter','reopen')
          AND d.revision=(SELECT MAX(revision) FROM research_stage_decisions WHERE project_id=d.project_id AND stage=d.stage)))
    BEGIN SELECT RAISE(ABORT,'Invalid research focus inputs'); END`,
  research_focus_update: `CREATE TRIGGER research_focus_update BEFORE UPDATE ON research_focus_revisions
    BEGIN SELECT RAISE(ABORT,'Immutable research focus revision'); END`,
  research_focus_delete: `CREATE TRIGGER research_focus_delete BEFORE DELETE ON research_focus_revisions
    BEGIN SELECT RAISE(ABORT,'Immutable research focus revision'); END`,
  research_focus_receipt: `CREATE TRIGGER research_focus_receipt BEFORE INSERT ON command_receipts
    WHEN (NEW.command='focus.select' AND (NEW.error_code IS NOT NULL OR NOT EXISTS
      (SELECT 1 FROM research_focus_revisions WHERE id=NEW.result_id AND operation_id=NEW.operation_id)))
      OR EXISTS (SELECT 1 FROM research_focus_revisions WHERE operation_id=NEW.operation_id
        AND (NEW.command<>'focus.select' OR id<>NEW.result_id))
    BEGIN SELECT RAISE(ABORT,'Invalid research focus receipt'); END`,
};

/** @param {import("kysely").Kysely<unknown>} db */
export async function up(db) {
  for (const statement of Object.values(tables)) await sql.raw(statement).execute(db);
  await sql.raw("DROP TRIGGER receipts_commands").execute(db);
  for (const statement of Object.values(objects)) await sql.raw(statement).execute(db);
}
