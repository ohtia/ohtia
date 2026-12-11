import { sql } from "kysely";
import { objects as previous } from "./0046_research_focus.mjs";

export const tables = {
  onboarding_guidance: `CREATE TABLE onboarding_guidance (
    task_id BLOB PRIMARY KEY NOT NULL REFERENCES tasks(id),
    project_id BLOB NOT NULL REFERENCES projects(id),
    conversation_id BLOB NOT NULL REFERENCES conversations(id),
    message_id BLOB NOT NULL UNIQUE REFERENCES messages(id),
    profile_revision_id BLOB,
    review_id BLOB,
    focus_revision INTEGER,
    scope TEXT NOT NULL CHECK (typeof(scope)='text' AND length(CAST(scope AS BLOB))<=65536 AND json_valid(scope) AND json_type(scope)='object'),
    FOREIGN KEY(project_id,profile_revision_id) REFERENCES thesis_profile_revisions(project_id,id),
    FOREIGN KEY(project_id,review_id) REFERENCES thesis_profile_reviews(project_id,id),
    FOREIGN KEY(project_id,focus_revision) REFERENCES research_focus_revisions(project_id,revision)
  )`,
  onboarding_guidance_adjustments: `CREATE TABLE onboarding_guidance_adjustments (
    id BLOB NOT NULL UNIQUE CHECK (typeof(id)='blob' AND length(id)=16 AND substr(hex(id),13,1)='7' AND substr(hex(id),17,1) IN ('8','9','A','B')),
    task_id BLOB PRIMARY KEY NOT NULL REFERENCES onboarding_guidance(task_id),
    attempt_id BLOB NOT NULL UNIQUE REFERENCES attempts(id),
    proposal TEXT NOT NULL CHECK (typeof(proposal)='text' AND length(CAST(proposal AS BLOB))<=32768 AND json_valid(proposal) AND json_type(proposal)='object')
  )`,
};

export const objects = {
  receipts_commands: previous.receipts_commands.replace("'focus.select'", "'focus.select','onboarding.confirm'"),
  onboarding_guidance_admission: `CREATE TRIGGER onboarding_guidance_admission BEFORE INSERT ON onboarding_guidance
    WHEN NOT EXISTS (SELECT 1 FROM tasks t JOIN conversations c ON c.id=t.conversation_id
      JOIN projects p ON p.id=t.project_id JOIN messages m ON m.conversation_id=c.id
      WHERE t.id=NEW.task_id AND t.kind='reply' AND t.operation='direct_guidance'
        AND t.project_id=NEW.project_id AND c.project_id=p.id
        AND c.id=NEW.conversation_id AND c.agent_id='virgilio' AND p.setup_confirmed_at IS NOT NULL
        AND m.id=NEW.message_id AND m.author_kind='researcher' AND m.position=t.input_through_position
        AND NOT EXISTS (SELECT 1 FROM command_receipts WHERE operation_id=t.accepted_by_operation_id))
    BEGIN SELECT RAISE(ABORT,'Invalid Onboarding guidance admission'); END`,
  onboarding_guidance_receipt: `CREATE TRIGGER onboarding_guidance_receipt BEFORE INSERT ON command_receipts
    WHEN (NEW.command='onboarding.confirm') <> EXISTS (SELECT 1 FROM onboarding_guidance g
      JOIN tasks t ON t.id=g.task_id WHERE t.accepted_by_operation_id=NEW.operation_id
        AND g.message_id=NEW.result_id)
    BEGIN SELECT RAISE(ABORT,'Invalid Onboarding guidance receipt'); END`,
  onboarding_guidance_update: `CREATE TRIGGER onboarding_guidance_update BEFORE UPDATE ON onboarding_guidance
    BEGIN SELECT RAISE(ABORT,'Immutable Onboarding guidance scope'); END`,
  onboarding_guidance_delete: `CREATE TRIGGER onboarding_guidance_delete BEFORE DELETE ON onboarding_guidance
    BEGIN SELECT RAISE(ABORT,'Immutable Onboarding guidance scope'); END`,
  onboarding_adjustment_attempt: `CREATE TRIGGER onboarding_adjustment_attempt BEFORE INSERT ON onboarding_guidance_adjustments
    WHEN NOT EXISTS (SELECT 1 FROM attempts WHERE id=NEW.attempt_id AND task_id=NEW.task_id AND state='completed')
    BEGIN SELECT RAISE(ABORT,'Invalid Onboarding adjustment producer'); END`,
  onboarding_adjustment_update: `CREATE TRIGGER onboarding_adjustment_update BEFORE UPDATE ON onboarding_guidance_adjustments
    BEGIN SELECT RAISE(ABORT,'Immutable Onboarding adjustment'); END`,
  onboarding_adjustment_delete: `CREATE TRIGGER onboarding_adjustment_delete BEFORE DELETE ON onboarding_guidance_adjustments
    BEGIN SELECT RAISE(ABORT,'Immutable Onboarding adjustment'); END`,
};

/** @param {import("kysely").Kysely<unknown>} db */
export async function up(db) {
  for (const statement of Object.values(tables)) await sql.raw(statement).execute(db);
  await sql.raw("DROP TRIGGER receipts_commands").execute(db);
  for (const statement of Object.values(objects)) await sql.raw(statement).execute(db);
}
