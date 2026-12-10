import { isIdentifier, utf8Size, type InterfaceLocale } from "./port.js";
import { isInterfaceLocale } from "./locale.js";
import { isDiagnosticTime } from "./diagnostics.js";
import { isUnicodeText } from "./canonical-json.js";
import { researchFocusActions, type ResearchFocusAction } from "./research-focus.js";
import { isResearchId } from "./research-port.js";

export const researchStages = [
  "onboarding",
  "topic_problem",
  "literature",
  "methodology",
  "investigate",
  "describe",
  "interpret",
] as const;

export type ResearchStageId = (typeof researchStages)[number];

/** A point in a project type's workflow that has no activities, focus, entry or reopening. */
export const workflowMilestones = ["delivery"] as const;
export type WorkflowMilestoneId = (typeof workflowMilestones)[number];
export type WorkflowStep =
  | { readonly kind: "stage"; readonly id: ResearchStageId }
  | { readonly kind: "milestone"; readonly id: WorkflowMilestoneId };

/**
 * Each project type's ordered workflow. The order is the position in the list, identifiers are
 * unique within a type, and a step is identified by its project type and identifier.
 */
export const projectWorkflows: Readonly<Record<"thesis", readonly WorkflowStep[]>> = Object.freeze({
  thesis: Object.freeze([
    ...researchStages.map((id): WorkflowStep => Object.freeze({ kind: "stage", id })),
    Object.freeze({ kind: "milestone", id: "delivery" }),
  ]),
});
export type ResearchStageState = "not-started" | "in-progress" | "done";
export type StageActionAvailability = "available" | "workflow_unavailable" | "wrong_state";

export interface StageArtifactVersion {
  readonly artifact: "conversation_message";
  readonly id: string;
  readonly revision: 1;
}

export interface StageReference {
  readonly stageId: ResearchStageId;
  readonly decisionId: string;
  readonly revision: number;
}

export interface StageSnapshot {
  readonly projectId: string;
  readonly stageId: ResearchStageId;
  readonly state: ResearchStageState;
  readonly revision: number;
  readonly decisionId: string | null;
  readonly profileRevisionId: string | null;
  readonly enter: StageActionAvailability;
  readonly reopen: StageActionAvailability;
  readonly latestEntry: StageReference | null;
  readonly completion: OnboardingCompletionReview | null;
}

export type StageTransition =
  | { readonly kind: "enter" }
  | {
      readonly kind: "reopen";
      readonly reviewedDecisionId: string;
      readonly nextReviewCondition: string;
    };

export interface StageTransitionPayload {
  readonly projectId: string;
  readonly stageId: ResearchStageId;
  readonly expectedRevision: number;
  readonly decision: StageTransitionDetails;
}

export interface OnboardingReferences {
  readonly profileReviewId: string;
  readonly focusId: string;
  readonly focusRevision: number;
}

export type OnboardingCompletionReview =
  | { readonly status: "profile_review_required" | "feasible_focus_required" }
  | {
      readonly status: "ready";
      readonly references: OnboardingReferences;
      readonly profileRevision: number;
      readonly profileReviewSequence: number;
      readonly focusAction: ResearchFocusAction;
      readonly focusSuggestion: {
        readonly wording: string;
        readonly locale: InterfaceLocale;
      } | null;
      readonly remainingConditions: readonly string[];
    };

export interface StageCompletionPayload {
  readonly projectId: string;
  readonly stageId: "onboarding";
  readonly expectedRevision: number;
  readonly completion: Omit<StageTransitionDetails, "transition"> & {
    readonly profileRevisionId: string;
    readonly references: OnboardingReferences;
  };
}

export interface StageTransitionDetails {
  readonly profileRevisionId: string | null;
  readonly reason: string;
  readonly artifacts: readonly StageArtifactVersion[];
  readonly remainingConditions: readonly string[];
  readonly transition: StageTransition;
}

export type StageDecision = StageReference & {
  readonly projectId: string;
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly observedAt: string;
  readonly actor: "researcher";
  readonly profileRevisionId: string | null;
  readonly reason: string;
  readonly artifacts: readonly StageArtifactVersion[];
  readonly remainingConditions: readonly string[];
} & (
    | {
        readonly kind: "enter";
        readonly precedingState: "not-started";
        readonly state: "in-progress";
      }
    | {
        readonly kind: "complete";
        readonly precedingState: "in-progress";
        readonly state: "done";
        readonly references?: OnboardingReferences;
      }
    | {
        readonly kind: "reopen";
        readonly precedingState: "done";
        readonly state: "in-progress";
        readonly reviewedDecisionId: string;
        readonly affectedProfileRevisionId: string | null;
        readonly affectedOutputs: readonly StageArtifactVersion[];
        readonly nextReviewCondition: string;
      }
  );

export interface StageTransitionResult {
  readonly resultId: string;
  readonly stageDecision: Extract<StageDecision, { kind: "enter" | "reopen" }>;
}

export type StageCompletionResult = {
  readonly resultId: string;
  readonly stageDecision: Extract<StageDecision, { kind: "complete" }> & {
    readonly stageId: "onboarding";
    readonly profileRevisionId: string;
    readonly references: OnboardingReferences;
  };
};

export interface StageReceiptResult {
  readonly projectId: string;
  readonly stageId: ResearchStageId;
  readonly operationId: string;
  readonly receipt: StageTransitionResult | StageCompletionResult | null;
}

function shape(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function number(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function text(value: unknown, max: number): boolean {
  return (
    isUnicodeText(value) &&
    value.trim().length > 0 &&
    !value.includes("\0") &&
    utf8Size(value) <= max
  );
}

function optionalId(value: unknown): boolean {
  return value === null || isResearchId(value);
}

export function isResearchStage(value: unknown): value is ResearchStageId {
  return researchStages.some((stage) => stage === value);
}

function artifacts(value: unknown): value is readonly StageArtifactVersion[] {
  return (
    Array.isArray(value) &&
    value.length <= 16 &&
    value.every(
      (item) =>
        shape(item, ["artifact", "id", "revision"]) &&
        item.artifact === "conversation_message" &&
        isResearchId(item.id) &&
        item.revision === 1,
    ) &&
    new Set(value.map((item: StageArtifactVersion) => item.id)).size === value.length
  );
}

export function isStageConditions(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= 8 && value.every((item) => text(item, 256));
}

export function isStageReason(value: unknown): value is string {
  return text(value, 1024);
}

function onboardingReferences(value: unknown): value is OnboardingReferences {
  return (
    shape(value, ["profileReviewId", "focusId", "focusRevision"]) &&
    isResearchId(value.profileReviewId) &&
    isResearchId(value.focusId) &&
    number(value.focusRevision, 1)
  );
}

function completionReview(value: unknown, profileRevisionId: unknown): boolean {
  return (
    (shape(value, ["status"]) &&
      (value.status === "profile_review_required" || value.status === "feasible_focus_required")) ||
    (shape(value, [
      "status",
      "references",
      "profileRevision",
      "profileReviewSequence",
      "focusAction",
      "focusSuggestion",
      "remainingConditions",
    ]) &&
      value.status === "ready" &&
      isResearchId(profileRevisionId) &&
      onboardingReferences(value.references) &&
      number(value.profileRevision, 1) &&
      number(value.profileReviewSequence, 1) &&
      researchFocusActions.some((action) => action === value.focusAction) &&
      (value.focusSuggestion === null ||
        (shape(value.focusSuggestion, ["wording", "locale"]) &&
          text(value.focusSuggestion.wording, 512) &&
          isInterfaceLocale(value.focusSuggestion.locale))) &&
      isStageConditions(value.remainingConditions))
  );
}

export function isStageCompletion(
  value: unknown,
  extraKeys: readonly string[] = [],
): value is StageCompletionPayload {
  return (
    shape(value, ["projectId", "stageId", "expectedRevision", "completion", ...extraKeys]) &&
    isResearchId(value.projectId) &&
    value.stageId === "onboarding" &&
    number(value.expectedRevision, 0) &&
    shape(value.completion, [
      "profileRevisionId",
      "reason",
      "artifacts",
      "remainingConditions",
      "references",
    ]) &&
    isResearchId(value.completion.profileRevisionId) &&
    isStageReason(value.completion.reason) &&
    artifacts(value.completion.artifacts) &&
    isStageConditions(value.completion.remainingConditions) &&
    onboardingReferences(value.completion.references)
  );
}

function reopenFields(value: Record<string, unknown>): boolean {
  return isResearchId(value.reviewedDecisionId) && text(value.nextReviewCondition, 512);
}

function transition(value: unknown): value is StageTransition {
  return (
    (shape(value, ["kind"]) && value.kind === "enter") ||
    (shape(value, ["kind", "reviewedDecisionId", "nextReviewCondition"]) &&
      value.kind === "reopen" &&
      reopenFields(value))
  );
}

const payloadKeys = ["projectId", "stageId", "expectedRevision", "decision"] as const;

export function isStageTransition(
  value: unknown,
  extraKeys: readonly string[] = [],
): value is StageTransitionPayload {
  return (
    shape(value, [...payloadKeys, ...extraKeys]) &&
    isResearchId(value.projectId) &&
    isResearchStage(value.stageId) &&
    number(value.expectedRevision, 0) &&
    shape(value.decision, [
      "profileRevisionId",
      "reason",
      "artifacts",
      "remainingConditions",
      "transition",
    ]) &&
    optionalId(value.decision.profileRevisionId) &&
    text(value.decision.reason, 1024) &&
    artifacts(value.decision.artifacts) &&
    isStageConditions(value.decision.remainingConditions) &&
    transition(value.decision.transition)
  );
}

function reference(value: Record<string, unknown>): boolean {
  return (
    isResearchStage(value.stageId) && isResearchId(value.decisionId) && number(value.revision, 1)
  );
}

export function stageAction(
  stageId: ResearchStageId,
  state: ResearchStageState,
  required: ResearchStageState,
): StageActionAvailability {
  if (stageId !== "onboarding") return "workflow_unavailable";
  return state === required ? "available" : "wrong_state";
}

export function isStageSnapshot(value: unknown): value is StageSnapshot {
  return (
    shape(value, [
      "projectId",
      "stageId",
      "state",
      "revision",
      "decisionId",
      "profileRevisionId",
      "enter",
      "reopen",
      "latestEntry",
      "completion",
    ]) &&
    isResearchId(value.projectId) &&
    isResearchStage(value.stageId) &&
    (value.state === "not-started" || value.state === "in-progress" || value.state === "done") &&
    (value.state === "not-started"
      ? value.revision === 0 && value.decisionId === null
      : reference(value)) &&
    optionalId(value.profileRevisionId) &&
    value.enter === stageAction(value.stageId, value.state, "not-started") &&
    value.reopen === stageAction(value.stageId, value.state, "done") &&
    (value.latestEntry === null ||
      (shape(value.latestEntry, ["stageId", "decisionId", "revision"]) &&
        reference(value.latestEntry))) &&
    (value.stageId === "onboarding" && value.state === "in-progress"
      ? completionReview(value.completion, value.profileRevisionId)
      : value.completion === null)
  );
}

export function isStageDecision(value: unknown): value is StageDecision {
  const keys = [
    "stageId",
    "decisionId",
    "revision",
    "projectId",
    "operationId",
    "expectedRevision",
    "observedAt",
    "actor",
    "profileRevisionId",
    "reason",
    "artifacts",
    "remainingConditions",
    "kind",
    "precedingState",
    "state",
  ];
  return (
    (shape(value, keys) ||
      shape(value, [...keys, "references"]) ||
      shape(value, [
        ...keys,
        "reviewedDecisionId",
        "affectedProfileRevisionId",
        "affectedOutputs",
        "nextReviewCondition",
      ])) &&
    reference(value) &&
    isResearchId(value.projectId) &&
    isIdentifier(value.operationId) &&
    number(value.expectedRevision, 0) &&
    value.revision === value.expectedRevision + 1 &&
    isDiagnosticTime(value.observedAt) &&
    value.actor === "researcher" &&
    optionalId(value.profileRevisionId) &&
    text(value.reason, 1024) &&
    artifacts(value.artifacts) &&
    isStageConditions(value.remainingConditions) &&
    (value.kind === "reopen"
      ? Object.hasOwn(value, "reviewedDecisionId") &&
        value.precedingState === "done" &&
        value.state === "in-progress" &&
        value.revision >= 3 &&
        reopenFields(value) &&
        optionalId(value.affectedProfileRevisionId) &&
        artifacts(value.affectedOutputs)
      : !Object.hasOwn(value, "reviewedDecisionId") &&
        (value.kind === "enter"
          ? !Object.hasOwn(value, "references") &&
            value.precedingState === "not-started" &&
            value.state === "in-progress" &&
            value.revision === 1
          : value.kind === "complete" &&
            value.precedingState === "in-progress" &&
            value.state === "done" &&
            value.revision >= 2 &&
            (!Object.hasOwn(value, "references") ||
              (value.stageId === "onboarding" &&
                isResearchId(value.profileRevisionId) &&
                onboardingReferences(value.references)))))
  );
}

export function isStageCompletionResult(value: unknown): value is StageCompletionResult {
  return (
    shape(value, ["resultId", "stageDecision"]) &&
    isStageDecision(value.stageDecision) &&
    value.stageDecision.kind === "complete" &&
    value.stageDecision.references !== undefined &&
    value.resultId === value.stageDecision.decisionId
  );
}

export function isStageTransitionResult(value: unknown): value is StageTransitionResult {
  return (
    shape(value, ["resultId", "stageDecision"]) &&
    isStageDecision(value.stageDecision) &&
    value.stageDecision.kind !== "complete" &&
    value.resultId === value.stageDecision.decisionId
  );
}
