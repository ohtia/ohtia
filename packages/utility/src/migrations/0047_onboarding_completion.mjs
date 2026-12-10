import { sql } from "kysely";

export const tables = {
  onboarding_completion_inputs: `CREATE TABLE onboarding_completion_inputs (
    decision_id BLOB PRIMARY KEY NOT NULL,
    project_id BLOB NOT NULL,
    stage TEXT NOT NULL CHECK (stage='onboarding'),
    profile_review_id BLOB NOT NULL,
    focus_revision INTEGER NOT NULL,
    FOREIGN KEY(project_id,stage,decision_id) REFERENCES research_stage_decisions(project_id,stage,id),
    FOREIGN KEY(project_id,profile_review_id) REFERENCES thesis_profile_reviews(project_id,id),
    FOREIGN KEY(project_id,focus_revision) REFERENCES research_focus_revisions(project_id,revision)
  )`,
};

export const objects = {
  onboarding_completion_inputs_append: `CREATE TRIGGER onboarding_completion_inputs_append BEFORE INSERT ON onboarding_completion_inputs
    WHEN NOT EXISTS (SELECT 1 FROM research_stage_decisions d
      JOIN thesis_profile_reviews r ON r.project_id=d.project_id AND r.id=NEW.profile_review_id
      JOIN thesis_profile_heads h ON h.project_id=d.project_id
      WHERE d.id=NEW.decision_id AND d.project_id=NEW.project_id AND d.stage=NEW.stage
        AND d.kind='complete' AND r.decision='confirmed' AND d.profile_revision_id=r.profile_revision_id
        AND d.profile_revision_id=h.revision_id
        AND r.sequence=(SELECT MAX(sequence) FROM thesis_profile_reviews WHERE project_id=d.project_id)
        AND NEW.focus_revision=(SELECT MAX(revision) FROM research_focus_revisions WHERE project_id=d.project_id)
        AND NOT EXISTS (SELECT 1 FROM command_receipts WHERE operation_id=d.operation_id))
    BEGIN SELECT RAISE(ABORT,'Invalid Onboarding completion inputs'); END`,
  onboarding_completion_receipt: `CREATE TRIGGER onboarding_completion_receipt BEFORE INSERT ON command_receipts
    WHEN NEW.command='stage.complete' AND (NEW.error_code IS NOT NULL OR NOT EXISTS
      (SELECT 1 FROM onboarding_completion_inputs WHERE decision_id=NEW.result_id))
    BEGIN SELECT RAISE(ABORT,'Invalid Onboarding completion receipt'); END`,
  onboarding_completion_inputs_update: `CREATE TRIGGER onboarding_completion_inputs_update BEFORE UPDATE ON onboarding_completion_inputs
    BEGIN SELECT RAISE(ABORT,'Immutable Onboarding completion inputs'); END`,
  onboarding_completion_inputs_delete: `CREATE TRIGGER onboarding_completion_inputs_delete BEFORE DELETE ON onboarding_completion_inputs
    BEGIN SELECT RAISE(ABORT,'Immutable Onboarding completion inputs'); END`,
};

/** @param {import("kysely").Kysely<unknown>} db */
export async function up(db) {
  for (const statement of Object.values(tables)) await sql.raw(statement).execute(db);
  for (const statement of Object.values(objects)) await sql.raw(statement).execute(db);
}
