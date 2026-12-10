import {
  canonicalJson,
  failure,
  isProfileReviewIntent,
  profileFieldTypes,
  staleRevision,
  type Outcome,
  type ProfileField,
  type ProfileReview,
  type ProfileReviewPayload,
  type ProfileReviewReceipt,
  type ProfileReviewSnapshot,
  type ProfileReviewWrite,
  type ResearchInputs,
} from "@ohtia/contracts";
import type { Kysely } from "kysely";
import { bytes, identifier, newId, type ResearchSchema } from "./research.js";
import { digest } from "./research-text.js";
import {
  confirmedThesis,
  currentRevision,
  exactRevision,
  storedProfile,
} from "./thesis-profile.js";

export interface ProfileReviewRow {
  id: Uint8Array;
  project_id: Uint8Array;
  profile_revision_id: Uint8Array;
  sequence: number;
  previous_review_id: Uint8Array | null;
  actor: ProfileReview["actor"];
  scope: ProfileReview["scope"];
  synthesis_version: ProfileReview["synthesisVersion"];
  decision: ProfileReview["decision"];
  locale: ProfileReview["locale"];
  conditions: string;
  observed_at: string;
  operation_id: string;
}

export interface ProfileReviewSchema {
  thesis_profile_reviews: ProfileReviewRow;
}

export function profileReviewHash({ projectId, intent }: ProfileReviewPayload): string {
  return digest(canonicalJson({ projectId, intent }));
}

function projectReviews(db: Kysely<ResearchSchema>, project: Uint8Array) {
  return db.selectFrom("thesis_profile_reviews").selectAll().where("project_id", "=", project);
}

export function latestReview(db: Kysely<ResearchSchema>, project: Uint8Array) {
  return projectReviews(db, project).orderBy("sequence", "desc").limit(1).executeTakeFirst();
}

export async function profileReviewSequence(db: Kysely<ResearchSchema>, project: Uint8Array) {
  return (await latestReview(db, project))?.sequence ?? 0;
}

function reviewRecord(row: ProfileReviewRow, profileRevision: number): ProfileReview {
  const intent = {
    profileRevisionId: identifier(row.profile_revision_id),
    expectedReviewId: row.previous_review_id && identifier(row.previous_review_id),
    locale: row.locale,
    decision: row.decision,
    remainingConditions: JSON.parse(row.conditions) as unknown,
  };
  if (!isProfileReviewIntent(intent)) throw new Error("Invalid stored thesis profile review.");
  return {
    ...intent,
    projectId: identifier(row.project_id),
    reviewId: identifier(row.id),
    profileRevision,
    sequence: row.sequence,
    actor: row.actor,
    observedAt: row.observed_at,
    operationId: row.operation_id,
    scope: row.scope,
    synthesisVersion: row.synthesis_version,
  };
}

/** The caller owns the transaction that appends the review and the matching command receipt. */
export async function recordProfileReview(
  db: Kysely<ResearchSchema>,
  input: ProfileReviewPayload,
  operationId: string,
  now: string,
): Promise<Outcome<Uint8Array>> {
  if (!isProfileReviewIntent(input.intent)) return failure("invalid_message");
  const project = await confirmedThesis(db, input.projectId);
  if (!project.ok) return project;
  const { intent } = input;
  const reviewed = await exactRevision(db, project.value, intent.profileRevisionId);
  if (!reviewed) return failure("record_not_found");
  const current = await currentRevision(db, project.value);
  if (current?.revision !== reviewed.revision) return staleRevision(current?.revision ?? 0);
  const previous = await latestReview(db, project.value);
  if (intent.expectedReviewId !== (previous ? identifier(previous.id) : null))
    return failure("input_changed");
  const sequence = (previous?.sequence ?? 0) + 1;
  if (!Number.isSafeInteger(sequence)) return failure("limit_reached");
  const id = newId();
  await db
    .insertInto("thesis_profile_reviews")
    .values({
      id,
      project_id: project.value,
      profile_revision_id: reviewed.id,
      sequence,
      previous_review_id: previous?.id ?? null,
      decision: intent.decision,
      actor: "researcher",
      scope: "whole-profile",
      synthesis_version: 1,
      locale: intent.locale,
      conditions: canonicalJson(intent.remainingConditions),
      observed_at: now,
      operation_id: operationId,
    })
    .execute();
  return { ok: true, value: id };
}

export async function readProfileReview(
  db: Kysely<ResearchSchema>,
  { projectId, reviewId }: Pick<ResearchInputs["profile.reviewRead"], "projectId" | "reviewId">,
): Promise<Outcome<ProfileReviewSnapshot>> {
  const project = await confirmedThesis(db, projectId);
  if (!project.ok) return project;
  const [current, row] = await Promise.all([
    currentRevision(db, project.value),
    reviewId === null
      ? latestReview(db, project.value)
      : projectReviews(db, project.value).where("id", "=", bytes(reviewId)).executeTakeFirst(),
  ]);
  if (!row && reviewId !== null) return failure("record_not_found");
  const currentProfileRevisionId = current ? identifier(current.id) : null;
  let review: ProfileReview | null = null;
  let changedFields: ProfileField[] = [];
  if (row) {
    const reviewed = await exactRevision(db, project.value, identifier(row.profile_revision_id));
    if (!reviewed || !current) throw new Error("Invalid thesis profile review reference.");
    review = reviewRecord(row, reviewed.revision);
    if (review.profileRevisionId !== currentProfileRevisionId) {
      const before = storedProfile(reviewed.content).fields;
      const after = storedProfile(current.content).fields;
      changedFields = (Object.keys(profileFieldTypes) as ProfileField[])
        .sort()
        .filter(
          (field) => canonicalJson(before[field] ?? null) !== canonicalJson(after[field] ?? null),
        );
    }
  }
  return { ok: true, value: { projectId, currentProfileRevisionId, review, changedFields } };
}

export async function profileReviewWrite(
  db: Kysely<ResearchSchema>,
  operationId: string,
  id: Uint8Array,
): Promise<ProfileReviewWrite> {
  const row = await db
    .selectFrom("thesis_profile_reviews as review")
    .innerJoin("thesis_profile_revisions as profile", "profile.id", "review.profile_revision_id")
    .selectAll("review")
    .select("profile.revision as profileRevision")
    .where("review.operation_id", "=", operationId)
    .where("review.id", "=", id)
    .executeTakeFirstOrThrow();
  return { resultId: identifier(row.id), profileReview: reviewRecord(row, row.profileRevision) };
}

export async function readProfileReviewReceipt(
  db: Kysely<ResearchSchema>,
  input: ResearchInputs["profile.reviewReceipt"],
): Promise<Outcome<ProfileReviewReceipt>> {
  const { projectId, operationId } = input;
  const project = await confirmedThesis(db, projectId);
  if (!project.ok) return project;
  const row = await db
    .selectFrom("command_receipts")
    .selectAll()
    .where("operation_id", "=", operationId)
    .executeTakeFirst();
  if (!row) return { ok: true, value: { projectId, operationId, receipt: null } };
  if (
    row.command !== "profile.review" ||
    Buffer.from(row.payload_sha256).toString("hex") !== profileReviewHash(input)
  )
    return failure("operation_conflict");
  const receipt = await profileReviewWrite(db, operationId, row.result_id);
  if (receipt.profileReview.projectId !== projectId) return failure("operation_conflict");
  return { ok: true, value: { projectId, operationId, receipt } };
}
