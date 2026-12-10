import { isUnicodeText } from "./canonical-json.js";
import { isDiagnosticTime } from "./diagnostics.js";
import { isInterfaceLocale } from "./locale.js";
import { isIdentifier, utf8Size, type InterfaceLocale } from "./port.js";
import { isResearchId } from "./research-port.js";
import { isProfileField, type ProfileField } from "./thesis-profile.js";

export const profileReviewDecisions = ["confirmed", "rejected", "unresolved"] as const;
export const profileReviewConditionLimit = 8;
export const profileReviewConditionBytes = 256;
export type ProfileReviewDecision = (typeof profileReviewDecisions)[number];

/** The whole saved profile is the evidence scope of the version 1 local synthesis. */
export interface ProfileReviewIntent {
  readonly profileRevisionId: string;
  readonly expectedReviewId: string | null;
  readonly locale: InterfaceLocale;
  readonly decision: ProfileReviewDecision;
  readonly remainingConditions: readonly string[];
}

export interface ProfileReviewPayload {
  readonly projectId: string;
  readonly intent: ProfileReviewIntent;
}

export interface ProfileReview extends ProfileReviewIntent {
  readonly projectId: string;
  readonly reviewId: string;
  readonly profileRevision: number;
  readonly sequence: number;
  readonly actor: "researcher";
  readonly observedAt: string;
  readonly operationId: string;
  readonly scope: "whole-profile";
  readonly synthesisVersion: 1;
}

export interface ProfileReviewWrite {
  readonly resultId: string;
  readonly profileReview: ProfileReview;
}

export interface ProfileReviewReceipt {
  readonly projectId: string;
  readonly operationId: string;
  readonly receipt: ProfileReviewWrite | null;
}

export interface ProfileReviewSnapshot {
  readonly projectId: string;
  readonly currentProfileRevisionId: string | null;
  readonly review: ProfileReview | null;
  readonly changedFields: readonly ProfileField[];
}

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

export function isProfileReviewIntent(value: unknown): value is ProfileReviewIntent {
  return (
    exact(value, [
      "profileRevisionId",
      "expectedReviewId",
      "locale",
      "decision",
      "remainingConditions",
    ]) &&
    isResearchId(value.profileRevisionId) &&
    (value.expectedReviewId === null || isResearchId(value.expectedReviewId)) &&
    isInterfaceLocale(value.locale) &&
    profileReviewDecisions.some((decision) => decision === value.decision) &&
    Array.isArray(value.remainingConditions) &&
    value.remainingConditions.length <= profileReviewConditionLimit &&
    (value.decision !== "unresolved" || value.remainingConditions.length > 0) &&
    value.remainingConditions.every(
      (line: unknown) =>
        typeof line === "string" &&
        isUnicodeText(line) &&
        line.length > 0 &&
        line.trim() === line &&
        !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(line) &&
        utf8Size(line) <= profileReviewConditionBytes,
    ) &&
    new Set(value.remainingConditions).size === value.remainingConditions.length
  );
}

function isProfileReview(value: unknown): value is ProfileReview {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const {
    projectId,
    reviewId,
    profileRevision,
    sequence,
    actor,
    observedAt,
    operationId,
    scope,
    synthesisVersion,
    ...intent
  } = value as Record<string, unknown>;
  return (
    isResearchId(projectId) &&
    isResearchId(reviewId) &&
    typeof profileRevision === "number" &&
    Number.isSafeInteger(profileRevision) &&
    profileRevision > 0 &&
    typeof sequence === "number" &&
    Number.isSafeInteger(sequence) &&
    sequence > 0 &&
    actor === "researcher" &&
    isDiagnosticTime(observedAt) &&
    isIdentifier(operationId) &&
    scope === "whole-profile" &&
    synthesisVersion === 1 &&
    isProfileReviewIntent(intent) &&
    (sequence === 1
      ? intent.expectedReviewId === null
      : intent.expectedReviewId !== null && intent.expectedReviewId !== reviewId)
  );
}

export function isProfileReviewWrite(value: unknown): value is ProfileReviewWrite {
  return (
    exact(value, ["resultId", "profileReview"]) &&
    isProfileReview(value.profileReview) &&
    value.resultId === value.profileReview.reviewId
  );
}

export function isProfileReviewSnapshot(value: unknown): value is ProfileReviewSnapshot {
  return (
    exact(value, ["projectId", "currentProfileRevisionId", "review", "changedFields"]) &&
    isResearchId(value.projectId) &&
    (value.currentProfileRevisionId === null || isResearchId(value.currentProfileRevisionId)) &&
    (value.review === null ||
      (isProfileReview(value.review) &&
        value.review.projectId === value.projectId &&
        value.currentProfileRevisionId !== null)) &&
    Array.isArray(value.changedFields) &&
    value.changedFields.every(
      (field: unknown, index: number, fields: unknown[]) =>
        isProfileField(field) && (index === 0 || String(fields[index - 1]) < field),
    ) &&
    ((value.review !== null && value.review.profileRevisionId !== value.currentProfileRevisionId) ||
      value.changedFields.length === 0)
  );
}
