import {
  canonicalJson,
  failure,
  isFocusIntent,
  continuedFocusId,
  isLocalFocusSuggestion,
  localFocusSuggestions,
  localFocusWording,
  researchStages,
  stageAction,
  recordedFocusWorkFields,
  profileFieldTypes,
  researchFocusActions,
  sameFocusStage,
  staleRevision,
  type FocusInputs,
  type FocusPayload,
  type FocusReceipt,
  type FocusSnapshot,
  type FocusStageInput,
  type FocusWrite,
  type InterfaceLocale,
  type Outcome,
  type ProfileField,
  type ProfileFields,
  type ResearchFocus,
  type ResearchFocusAction,
  type ResearchInputs,
  type ResearchStageId,
} from "@ohtia/contracts";
import { sql, type Kysely } from "kysely";
import { bytes, identifier, newId, type ResearchSchema } from "./research.js";
import { digest } from "./research-text.js";
import { latestDecision, latestEntry } from "./research-stage.js";
import { latestReview } from "./profile-reviews.js";
import {
  confirmedThesis,
  currentRevision,
  exactRevision,
  storedProfile,
} from "./thesis-profile.js";

export interface FocusRow {
  id: Uint8Array;
  project_id: Uint8Array;
  revision: number;
  action: ResearchFocusAction;
  profile_revision_id: Uint8Array | null;
  stage: ResearchStageId | null;
  stage_decision_id: Uint8Array | null;
  stage_revision: number | null;
  suggestion_action_id: string | null;
  suggestion_wording: string | null;
  suggestion_locale: InterfaceLocale | null;
  actor: "researcher";
  observed_at: string;
  operation_id: string;
}

export interface ResearchFocusSchema {
  research_focus_revisions: FocusRow;
}

type Database = Kysely<ResearchSchema>;

// These fields are the profile inputs considered by each local activity.
const focusFields = {
  capture_context: ["interests", "questions", "restrictions", "topic", "working_point"],
  clarify_question: ["interests", "objectives", "questions", "restrictions", "topic"],
  review_existing_work: [...recordedFocusWorkFields, "restrictions"],
  take_notes: [],
  write_manuscript: [],
} as const satisfies Record<ResearchFocusAction, readonly ProfileField[]>;

function availableActions(fields: ProfileFields): readonly ResearchFocusAction[] {
  const hasRecordedWork = recordedFocusWorkFields.some((field) => fields[field]?.state === "known");
  return researchFocusActions.filter(
    (action) => action !== "review_existing_work" || hasRecordedWork,
  );
}

export function focusHash({ projectId, intent }: FocusPayload): string {
  return digest(canonicalJson({ projectId, intent }));
}

function projectFocus(db: Database, project: Uint8Array) {
  return db.selectFrom("research_focus_revisions").selectAll().where("project_id", "=", project);
}

function latestFocus(db: Database, project: Uint8Array) {
  return projectFocus(db, project).orderBy("revision", "desc").executeTakeFirst();
}

export async function focusRevision(db: Database, project: Uint8Array): Promise<number> {
  return (await latestFocus(db, project))?.revision ?? 0;
}

async function activeStage(
  db: Database,
  project: Uint8Array,
  stageId: ResearchStageId,
): Promise<FocusStageInput | null> {
  const decision = await latestDecision(db, project, stageId);
  return decision && decision.kind !== "complete"
    ? { stageId, decisionId: identifier(decision.id), revision: decision.revision }
    : null;
}

async function suggestionStage(db: Database, project: Uint8Array): Promise<FocusStageInput | null> {
  const entry = await latestEntry(db, project);
  const eligible = researchStages.filter(
    (stageId) => stageAction(stageId, "in-progress", "not-started") !== "workflow_unavailable",
  );
  const active = await Promise.all(eligible.map((stage) => activeStage(db, project, stage)));
  return (
    active.find((stage) => stage?.stageId === entry?.stage) ??
    active.find((stage) => stage !== null) ??
    null
  );
}

function record(row: FocusRow): ResearchFocus {
  const inputs: FocusInputs = {
    profileRevisionId: row.profile_revision_id && identifier(row.profile_revision_id),
    stage:
      row.stage && row.stage_decision_id && row.stage_revision
        ? {
            stageId: row.stage,
            decisionId: identifier(row.stage_decision_id),
            revision: row.stage_revision,
          }
        : null,
  };
  const intent = {
    expectedRevision: row.revision - 1,
    action: row.action,
    inputs,
    suggestion: row.suggestion_action_id
      ? {
          actionId: row.suggestion_action_id,
          wording: row.suggestion_wording,
          locale: row.suggestion_locale,
          inputs,
        }
      : null,
  };
  if (!isFocusIntent(intent)) throw new Error("Invalid stored research focus.");
  return {
    ...intent,
    projectId: identifier(row.project_id),
    focusId: identifier(row.id),
    revision: row.revision,
    operationId: row.operation_id,
    actor: row.actor,
    observedAt: row.observed_at,
  };
}

/** Runs in the transaction that also records the matching command receipt. */
export async function selectFocus(
  db: Database,
  { projectId, intent }: FocusPayload,
  operationId: string,
  observedAt: string,
): Promise<Outcome<Buffer>> {
  const thesis = await confirmedThesis(db, projectId);
  if (!thesis.ok) return thesis;
  const project = thesis.value;
  const revision = await focusRevision(db, project);
  if (revision !== intent.expectedRevision) return staleRevision(revision);
  if (revision >= Number.MAX_SAFE_INTEGER) return failure("limit_reached");
  const { inputs, suggestion, action } = intent;
  const profile = await currentRevision(db, project);
  const fields = profile ? storedProfile(profile.content).fields : {};
  const actions = availableActions(fields);
  const scopedSuggestion =
    suggestion &&
    (isLocalFocusSuggestion(suggestion.actionId) || suggestion.actionId === continuedFocusId);
  if (
    inputs.profileRevisionId !== (profile ? identifier(profile.id) : null) ||
    !actions.includes(action)
  )
    return failure("input_changed");
  if (scopedSuggestion) {
    if (
      !sameFocusStage(inputs.stage, await suggestionStage(db, project)) ||
      suggestion.wording !== localFocusWording(suggestion.locale, suggestion.actionId, action)
    )
      return failure("input_changed");
    if (suggestion.actionId === continuedFocusId) {
      const current = await readFocus(db, { projectId, revision: null });
      const focus = current.ok ? current.value.focus : null;
      if (
        !current.ok ||
        !focus ||
        focus.action !== action ||
        (focus.suggestion && focus.suggestion.actionId !== continuedFocusId) ||
        current.value.changedFields.length ||
        current.value.stageChanged
      )
        return failure("input_changed");
    } else {
      const review =
        suggestion.actionId === "review_profile" && profile
          ? await latestReview(db, project)
          : undefined;
      const canReviewProfile =
        !!profile &&
        (!review || identifier(review.profile_revision_id) !== inputs.profileRevisionId);
      if (
        !localFocusSuggestions(fields, actions, canReviewProfile).some(
          (entry) => entry.id === suggestion.actionId && entry.action === action,
        )
      )
        return failure("input_changed");
    }
  } else if (
    inputs.stage &&
    !sameFocusStage(inputs.stage, await activeStage(db, project, inputs.stage.stageId))
  ) {
    return failure("input_changed");
  }
  const id = newId();
  await db
    .insertInto("research_focus_revisions")
    .values({
      id,
      project_id: project,
      revision: revision + 1,
      action,
      profile_revision_id:
        inputs.profileRevisionId === null ? null : bytes(inputs.profileRevisionId),
      stage: inputs.stage?.stageId ?? null,
      stage_decision_id: inputs.stage ? bytes(inputs.stage.decisionId) : null,
      stage_revision: inputs.stage?.revision ?? null,
      suggestion_action_id: suggestion?.actionId ?? null,
      suggestion_wording: suggestion?.wording ?? null,
      suggestion_locale: suggestion?.locale ?? null,
      actor: "researcher",
      observed_at: observedAt,
      operation_id: operationId,
    })
    .execute();
  return { ok: true, value: id };
}

export async function readFocus(
  db: Database,
  { projectId, revision }: Pick<ResearchInputs["focus.read"], "projectId" | "revision">,
): Promise<Outcome<FocusSnapshot>> {
  const thesis = await confirmedThesis(db, projectId);
  if (!thesis.ok) return thesis;
  const project = thesis.value;
  const row =
    revision === null
      ? await latestFocus(db, project)
      : await projectFocus(db, project).where("revision", "=", revision).executeTakeFirst();
  if (!row && revision !== null) return failure("record_not_found");
  const profile = await currentRevision(db, project);
  const currentProfileRevisionId = profile ? identifier(profile.id) : null;
  const focus = row ? record(row) : null;
  const after = profile ? storedProfile(profile.content).fields : {};
  let stageChanged = false;
  let changedFields: readonly ProfileField[] = [];
  if (focus) {
    const inputs = focus.inputs;
    stageChanged =
      !!inputs.stage &&
      !sameFocusStage(inputs.stage, await activeStage(db, project, inputs.stage.stageId));
    if (inputs.profileRevisionId !== currentProfileRevisionId) {
      const previous = inputs.profileRevisionId
        ? await exactRevision(db, project, inputs.profileRevisionId)
        : undefined;
      if (inputs.profileRevisionId && !previous)
        throw new Error("Invalid research focus profile reference.");
      // A suggestion records the profile revision as a whole. Direct choices use only the
      // fields needed by the chosen local activity.
      const fields = focus.suggestion ? Object.keys(profileFieldTypes) : focusFields[focus.action];
      if (fields.length && profile) {
        const changes = await sql<{ field: ProfileField }>`
          SELECT DISTINCT changed.value AS field
          FROM thesis_profile_revisions AS revision, json_each(revision.changed_fields) AS changed
          WHERE revision.project_id = ${project}
            AND revision.revision > ${previous?.revision ?? 0}
            AND revision.revision <= ${profile.revision}
            AND changed.value IN (${sql.join(fields)})
        `.execute(db);
        changedFields = changes.rows.map(({ field }) => field).sort();
      }
    }
  }
  return {
    ok: true,
    value: {
      projectId,
      currentProfileRevisionId,
      focus,
      changedFields,
      stageChanged,
      availableActions: availableActions(after),
    },
  };
}

export async function focusWrite(
  db: Database,
  operationId: string,
  id: Uint8Array,
): Promise<FocusWrite> {
  const row = await db
    .selectFrom("research_focus_revisions")
    .selectAll()
    .where("id", "=", id)
    .where("operation_id", "=", operationId)
    .executeTakeFirstOrThrow();
  const focus = record(row);
  return { resultId: focus.focusId, focus };
}

export async function readFocusReceipt(
  db: Database,
  input: ResearchInputs["focus.receipt"],
): Promise<Outcome<FocusReceipt>> {
  const { projectId, operationId } = input;
  const thesis = await confirmedThesis(db, projectId);
  if (!thesis.ok) return thesis;
  const row = await db
    .selectFrom("command_receipts")
    .selectAll()
    .where("operation_id", "=", operationId)
    .executeTakeFirst();
  if (!row) return { ok: true, value: { projectId, operationId, receipt: null } };
  if (
    row.command !== "focus.select" ||
    Buffer.from(row.payload_sha256).toString("hex") !== focusHash(input)
  )
    return failure("operation_conflict");
  const receipt = await focusWrite(db, operationId, row.result_id);
  if (receipt.focus.projectId !== projectId) return failure("operation_conflict");
  return { ok: true, value: { projectId, operationId, receipt } };
}
