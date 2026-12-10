import {
  canonicalJson,
  failure,
  isStageDecision,
  isStageCompletionResult,
  stageAction,
  staleRevision,
  type Outcome,
  type ResearchInputs,
  type ResearchStageId,
  type ResearchStageState,
  type StageArtifactVersion,
  type StageDecision,
  type StageReference,
  type StageSnapshot,
  type StageTransitionPayload,
  type StageCompletionPayload,
  type OnboardingCompletionReview,
  type StageTransitionResult,
  type StageCompletionResult,
  type StageReceiptResult,
} from "@ohtia/contracts";
import type { Kysely } from "kysely";
import { bytes, identifier, newId, type ResearchSchema } from "./research.js";
import { readFocus } from "./research-focus.js";
import { readProfileReview } from "./profile-reviews.js";
import { digest } from "./research-text.js";
import {
  confirmedThesis,
  currentProfileIdentity,
  messageArtifactExists,
} from "./thesis-profile.js";

export interface StageDecisionRow {
  id: Uint8Array;
  project_id: Uint8Array;
  stage: ResearchStageId;
  revision: number;
  project_order: number;
  kind: StageDecision["kind"];
  preceding_state: ResearchStageState;
  previous_decision_id: Uint8Array | null;
  profile_revision_id: Uint8Array | null;
  operation_id: string;
  actor: "researcher";
  observed_at: string;
  reason: string;
  remaining_conditions: string;
  next_review_condition: string | null;
}

export interface ResearchStageSchema {
  onboarding_completion_inputs: {
    decision_id: Uint8Array;
    project_id: Uint8Array;
    stage: "onboarding";
    profile_review_id: Uint8Array;
    focus_revision: number;
  };
  research_stage_decisions: StageDecisionRow;
  research_stage_artifacts: {
    decision_id: Uint8Array;
    position: number;
    message_id: Uint8Array;
  };
}

type Database = Kysely<ResearchSchema>;

export function stageTransitionPayload(
  input: ResearchInputs["stage.transition"],
): StageTransitionPayload {
  const { projectId, stageId, expectedRevision, decision } = input;
  return { projectId, stageId, expectedRevision, decision };
}

export function stageCompletionPayload(
  input: ResearchInputs["stage.complete"],
): StageCompletionPayload {
  const { projectId, stageId, expectedRevision, completion } = input;
  return { projectId, stageId, expectedRevision, completion };
}

export function stageTransitionHash(
  payload: StageTransitionPayload | StageCompletionPayload,
): string {
  return digest(canonicalJson(payload));
}

function stageDecisions(db: Database, project: Uint8Array, stage: ResearchStageId) {
  return db
    .selectFrom("research_stage_decisions")
    .where("project_id", "=", project)
    .where("stage", "=", stage);
}

export function latestDecision(db: Database, project: Uint8Array, stage: ResearchStageId) {
  return stageDecisions(db, project, stage)
    .selectAll()
    .orderBy("revision", "desc")
    .executeTakeFirst();
}

function reference(row: Pick<StageDecisionRow, "id" | "stage" | "revision">): StageReference {
  return { stageId: row.stage, decisionId: identifier(row.id), revision: row.revision };
}

function stateOf(row: StageDecisionRow | undefined): ResearchStageState {
  return row ? (row.kind === "complete" ? "done" : "in-progress") : "not-started";
}

export async function stageProjectOrder(db: Database, project: Uint8Array): Promise<number> {
  const row = await db
    .selectFrom("research_stage_decisions")
    .select("project_order")
    .where("project_id", "=", project)
    .orderBy("project_order", "desc")
    .executeTakeFirst();
  return row?.project_order ?? 0;
}

async function artifactVersions(
  db: Database,
  decisionId: Uint8Array,
): Promise<StageArtifactVersion[]> {
  const artifacts = await db
    .selectFrom("research_stage_artifacts")
    .select("message_id")
    .where("decision_id", "=", decisionId)
    .orderBy("position")
    .execute();
  return artifacts.map(({ message_id }) => ({
    artifact: "conversation_message",
    id: identifier(message_id),
    revision: 1,
  }));
}

async function decision(db: Database, row: StageDecisionRow): Promise<StageDecision> {
  const reviewed =
    row.kind === "reopen" && row.previous_decision_id
      ? await db
          .selectFrom("research_stage_decisions")
          .select(["id", "profile_revision_id"])
          .where("id", "=", row.previous_decision_id)
          .executeTakeFirstOrThrow()
      : undefined;
  const inputs =
    row.kind === "complete"
      ? await db
          .selectFrom("onboarding_completion_inputs as inputs")
          .innerJoin("research_focus_revisions as focus", (join) =>
            join
              .onRef("focus.project_id", "=", "inputs.project_id")
              .onRef("focus.revision", "=", "inputs.focus_revision"),
          )
          .select(["inputs.profile_review_id", "inputs.focus_revision", "focus.id as focus_id"])
          .where("inputs.decision_id", "=", row.id)
          .executeTakeFirst()
      : undefined;
  const value = {
    ...reference(row),
    projectId: identifier(row.project_id),
    operationId: row.operation_id,
    expectedRevision: row.revision - 1,
    observedAt: row.observed_at,
    actor: row.actor,
    profileRevisionId: row.profile_revision_id && identifier(row.profile_revision_id),
    reason: row.reason,
    artifacts: await artifactVersions(db, row.id),
    remainingConditions: JSON.parse(row.remaining_conditions) as unknown,
    kind: row.kind,
    precedingState: row.preceding_state,
    state: stateOf(row),
    ...(inputs && {
      references: {
        profileReviewId: identifier(inputs.profile_review_id),
        focusId: identifier(inputs.focus_id),
        focusRevision: inputs.focus_revision,
      },
    }),
    ...(reviewed && {
      reviewedDecisionId: identifier(reviewed.id),
      affectedProfileRevisionId:
        reviewed.profile_revision_id && identifier(reviewed.profile_revision_id),
      affectedOutputs: await artifactVersions(db, reviewed.id),
      nextReviewCondition: row.next_review_condition,
    }),
  };
  if (!isStageDecision(value)) throw new Error("Invalid stored research stage decision.");
  return value;
}

export async function applyStageTransition(
  db: Database,
  input: StageTransitionPayload | StageCompletionPayload,
  operationId: string,
  observedAt: string,
): Promise<Outcome<Buffer>> {
  const complete = "completion" in input;
  const { projectId, stageId, expectedRevision } = input;
  const { profileRevisionId, artifacts, reason, remainingConditions } = complete
    ? input.completion
    : input.decision;
  const transition = complete ? { kind: "complete" as const } : input.decision.transition;
  const thesis = await confirmedThesis(db, input.projectId);
  if (!thesis.ok) return thesis;
  const project = thesis.value;
  const prior = await latestDecision(db, project, stageId);
  const revision = prior?.revision ?? 0;
  if (expectedRevision !== revision) return staleRevision(revision);
  const precedingState = stateOf(prior);
  const availability = stageAction(
    stageId,
    precedingState,
    transition.kind === "enter"
      ? "not-started"
      : transition.kind === "complete"
        ? "in-progress"
        : "done",
  );
  if (availability === "workflow_unavailable") return failure("stage_unavailable");
  if (availability === "wrong_state") return failure("stage_state_changed");

  const priorId = prior?.id ?? null;
  if (transition.kind === "reopen") {
    if (!prior || identifier(prior.id) !== transition.reviewedDecisionId)
      return failure("input_changed");
    await decision(db, prior);
  }
  if (profileRevisionId !== (await currentProfileIdentity(db, project)))
    return failure("input_changed");
  if (complete) {
    const review = await onboardingCompletion(db, projectId, profileRevisionId);
    const { references } = input.completion;
    if (
      review.status !== "ready" ||
      review.references.profileReviewId !== references.profileReviewId ||
      review.references.focusId !== references.focusId ||
      review.references.focusRevision !== references.focusRevision ||
      !review.remainingConditions.every((condition) => remainingConditions.includes(condition))
    )
      return failure("input_changed");
  }
  for (const artifact of artifacts) {
    if (!(await messageArtifactExists(db, project, artifact.id)))
      return failure("record_not_found");
  }
  const order = await stageProjectOrder(db, project);
  if (order >= Number.MAX_SAFE_INTEGER) return failure("limit_reached");
  const id = newId();
  await db
    .insertInto("research_stage_decisions")
    .values({
      id,
      project_id: project,
      stage: stageId,
      revision: revision + 1,
      project_order: order + 1,
      kind: transition.kind,
      preceding_state: precedingState,
      previous_decision_id: priorId,
      profile_revision_id: profileRevisionId === null ? null : bytes(profileRevisionId),
      operation_id: operationId,
      actor: "researcher",
      observed_at: observedAt,
      reason,
      remaining_conditions: canonicalJson(remainingConditions),
      next_review_condition: transition.kind === "reopen" ? transition.nextReviewCondition : null,
    })
    .execute();
  if (complete) {
    await db
      .insertInto("onboarding_completion_inputs")
      .values({
        decision_id: id,
        project_id: project,
        stage: input.stageId,
        profile_review_id: bytes(input.completion.references.profileReviewId),
        focus_revision: input.completion.references.focusRevision,
      })
      .execute();
  }
  if (artifacts.length) {
    await db
      .insertInto("research_stage_artifacts")
      .values(
        artifacts.map((artifact, index) => ({
          decision_id: id,
          position: index + 1,
          message_id: bytes(artifact.id),
        })),
      )
      .execute();
  }
  return { ok: true, value: id };
}

export function latestEntry(db: Kysely<ResearchSchema>, project: Uint8Array) {
  return db
    .selectFrom("research_stage_decisions")
    .select(["id", "stage", "revision"])
    .where("project_id", "=", project)
    .where("kind", "in", ["enter", "reopen"])
    .orderBy("project_order", "desc")
    .executeTakeFirst();
}

async function onboardingCompletion(
  db: Database,
  projectId: string,
  profileRevisionId: string | null,
): Promise<OnboardingCompletionReview> {
  const reviewed = await readProfileReview(db, { projectId, reviewId: null });
  const review = reviewed.ok ? reviewed.value.review : null;
  if (!review || review.decision !== "confirmed" || review.profileRevisionId !== profileRevisionId)
    return { status: "profile_review_required" };
  const selected = await readFocus(db, { projectId, revision: null });
  if (!selected.ok || !selected.value.focus) return { status: "feasible_focus_required" };
  const { focus, changedFields, stageChanged, availableActions } = selected.value;
  if (
    stageChanged ||
    changedFields.length > 0 ||
    !availableActions.includes(focus.action) ||
    focus.suggestion?.actionId === "review_profile"
  )
    return { status: "feasible_focus_required" };
  return {
    status: "ready",
    references: {
      profileReviewId: review.reviewId,
      focusId: focus.focusId,
      focusRevision: focus.revision,
    },
    profileRevision: review.profileRevision,
    profileReviewSequence: review.sequence,
    focusAction: focus.action,
    focusSuggestion: focus.suggestion && {
      wording: focus.suggestion.wording,
      locale: focus.suggestion.locale,
    },
    remainingConditions: review.remainingConditions,
  };
}

export async function readStage(
  db: Database,
  input: ResearchInputs["stage.read"],
): Promise<Outcome<StageSnapshot>> {
  const { projectId, stageId } = input;
  const thesis = await confirmedThesis(db, projectId);
  if (!thesis.ok) return thesis;
  const project = thesis.value;
  const current = await latestDecision(db, project, stageId);
  const latest = await latestEntry(db, project);
  const state = stateOf(current);
  const profileRevisionId = await currentProfileIdentity(db, project);
  return {
    ok: true,
    value: {
      projectId,
      stageId,
      state,
      revision: current?.revision ?? 0,
      decisionId: current ? identifier(current.id) : null,
      profileRevisionId,
      completion:
        stageId === "onboarding" && state === "in-progress"
          ? await onboardingCompletion(db, projectId, profileRevisionId)
          : null,
      enter: stageAction(stageId, state, "not-started"),
      reopen: stageAction(stageId, state, "done"),
      latestEntry: latest ? reference(latest) : null,
    },
  };
}

export async function readStageHistory(
  db: Database,
  input: ResearchInputs["stage.history"],
): Promise<Outcome<StageDecision>> {
  const thesis = await confirmedThesis(db, input.projectId);
  if (!thesis.ok) return thesis;
  const row = await stageDecisions(db, thesis.value, input.stageId)
    .selectAll()
    .where("revision", "=", input.revision)
    .executeTakeFirst();
  return row ? { ok: true, value: await decision(db, row) } : failure("record_not_found");
}

export async function stageReceiptResult(
  db: Database,
  operationId: string,
  id: Uint8Array,
): Promise<StageTransitionResult | StageCompletionResult> {
  const row = await db
    .selectFrom("research_stage_decisions")
    .selectAll()
    .where("id", "=", id)
    .where("operation_id", "=", operationId)
    .executeTakeFirstOrThrow();
  const stageDecision = await decision(db, row);
  const receipt = { resultId: stageDecision.decisionId, stageDecision };
  if (stageDecision.kind !== "complete") return { ...receipt, stageDecision };
  if (!isStageCompletionResult(receipt)) throw new Error("Invalid completion receipt.");
  return receipt;
}

export async function readStageReceipt(
  db: Database,
  input: ResearchInputs["stage.receipt"],
): Promise<Outcome<StageReceiptResult>> {
  const { projectId, stageId, operationId } = input;
  const thesis = await confirmedThesis(db, projectId);
  if (!thesis.ok) return thesis;
  const row = await db
    .selectFrom("command_receipts")
    .selectAll()
    .where("operation_id", "=", operationId)
    .executeTakeFirst();
  if (!row) return { ok: true, value: { projectId, stageId, operationId, receipt: null } };
  const complete = "completion" in input;
  const payload = complete ? stageCompletionPayload(input) : stageTransitionPayload(input);
  if (
    row.command !== (complete ? "stage.complete" : "stage.transition") ||
    Buffer.from(row.payload_sha256).toString("hex") !== stageTransitionHash(payload)
  )
    return failure("operation_conflict");
  const receipt = await stageReceiptResult(db, operationId, row.result_id);
  if (receipt.stageDecision.projectId !== projectId || receipt.stageDecision.stageId !== stageId)
    return failure("operation_conflict");
  return { ok: true, value: { projectId, stageId, operationId, receipt } };
}
