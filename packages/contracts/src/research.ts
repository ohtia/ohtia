import type { UsagePauseConnection } from "./connections.js";
import type { ReplaceAgentPreference } from "./connections.js";
import type { ConversationAgent, ReplyAgent } from "./research-port.js";

/** Internal data-service contract. Window exposure belongs to STORY-003-010. */
export interface ProjectRecord {
  readonly id: string;
  readonly projectType: "thesis";
  readonly title: string | null;
  /** Optional subtitle of a setup-confirmed thesis; it shares the title revision. */
  readonly subtitle: string | null;
  readonly titleRevision: number;
  readonly documentLanguage: string | null;
  readonly isDevelopment: boolean;
  readonly setupConfirmedAt: string | null;
  readonly createdAt: string;
  readonly lastOpenedAt: string;
  readonly updatedAt: string;
}
export interface ConversationRecord {
  readonly id: string;
  readonly projectId: string;
  readonly agentId: ReplyAgent;
  readonly ownerRevision: number;
  readonly title: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: number;
}
/** The same persisted name rules apply to researcher edits and generated suggestions. */
export function validConversationTitle(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 400 &&
    Array.from(value).length <= 200 &&
    value.trim() === value &&
    !/^\p{White_Space}|\p{White_Space}$/u.test(value) &&
    !/[\0\uD800-\uDFFF]/u.test(value)
  );
}
export function projectTitleError(title: string) {
  if (!title) return "title_empty";
  if (title.trim() !== title || /^\p{White_Space}|\p{White_Space}$/u.test(title))
    return "title_whitespace";
  if (Array.from(title).length > 200) return "title_too_long";
  if (/[\0\uD800-\uDFFF]/u.test(title)) return "title_invalid";
  return null;
}
export interface MessageRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly position: number;
  readonly authorKind: "researcher" | "agent";
  readonly agentId: string | null;
  readonly taskId: string | null;
  readonly content: string;
  readonly ending: "complete" | "partial" | null;
  readonly createdAt: string;
}
export const planInvalidReasons = [
  "multiple_calls",
  "plan_unfinished",
  "empty_plan",
  "too_few_contributions",
  "plan_too_large",
  "limit_reached",
  "purpose_empty",
  "purpose_too_long",
  "shared_context_too_large",
  "request_empty",
  "request_too_large",
  "reason_empty",
  "reason_too_long",
  "plan_key_invalid",
  "plan_key_duplicate",
  "duplicate_contribution",
  "unknown_prerequisite",
  "self_dependency",
  "cycle",
  "agent_unavailable",
] as const;
export type PlanInvalidReason = (typeof planInvalidReasons)[number];

export const planChangeInvalidReasons = [
  "multiple_calls",
  "too_many_changes",
  "empty_change",
  "unknown_contribution",
  "contribution_completed",
  "dependency_removed",
  "agent_not_authorized",
  "empty_plan",
  "plan_too_large",
  "limit_reached",
  "unknown_prerequisite",
  "self_dependency",
  "cycle",
  "duplicate_contribution",
  "plan_key_invalid",
  "plan_key_duplicate",
  "request_empty",
  "request_too_large",
  "purpose_empty",
  "purpose_too_long",
  "shared_context_too_large",
  "reason_empty",
  "reason_too_long",
  "plan_moved_on",
] as const;
export type PlanChangeInvalidReason = (typeof planChangeInvalidReasons)[number];
export const planChangeLimit = 8;

export interface PlanContributionRequest {
  readonly planKey: string;
  readonly agent: string;
  readonly request: string;
  readonly reason: string;
  readonly required?: boolean;
  readonly prerequisites: readonly string[];
}
export type AddContributionsPayload = (
  | {
      readonly conversationId: string;
      readonly expectedGraphVersion: 0;
      readonly purpose: string;
      readonly sharedContext: string;
    }
  | { readonly planId: string; readonly expectedGraphVersion: number }
) & { readonly contributions: readonly PlanContributionRequest[] };
export const planOutcomes = ["complete", "partial", "failed", "cancelled"] as const;
export type PlanOutcome = (typeof planOutcomes)[number];

export const handoffInvalidReasons = [
  "note_empty",
  "note_too_large",
  "reason_empty",
  "reason_too_long",
  "agent_unavailable",
  "conversation_busy",
  "multiple_calls",
] as const;
export type HandoffInvalidReason = (typeof handoffInvalidReasons)[number];
export const conversationBusyReasons = [
  "reply_active",
  "plan_unfinished",
  "consultation_unfinished",
] as const;
export type ConversationBusyReason = (typeof conversationBusyReasons)[number];

export interface ResearchPayloads {
  readonly "profile.review": import("./profile-review.js").ProfileReviewPayload;
  readonly "profile.save": {
    readonly projectId: string;
    readonly expectedRevision: number;
    readonly patch: string;
  };
  readonly "agentPreference.replace": ReplaceAgentPreference;
  readonly "handoff.accept": {
    readonly proposalId: string;
    readonly expectedOwnerRevision: number;
  };
  readonly "handoff.decline": { readonly proposalId: string };
  readonly "handoff.return": {
    readonly conversationId: string;
    readonly expectedOwnerRevision: number;
    readonly selection: string;
  };
  readonly "plan.addContributions": AddContributionsPayload;
  readonly "plan.cancel": { readonly planId: string };
  readonly "plan.finish": { readonly planId: string };
  readonly "conversation.stop": { readonly conversationId: string };
  readonly "task.stop": { readonly taskId: string };
  readonly "plan.accept": {
    readonly planId: string;
    readonly connections: Readonly<Partial<Record<ReplyAgent, string>>>;
  };
  readonly "memory.add": {
    readonly projectId: string;
    readonly kind: string;
    readonly text: string;
    readonly sourceMessageId?: string;
  };
  readonly "memory.edit": {
    readonly entryId: string;
    readonly expectedVersion: number;
    readonly kind: string;
    readonly text: string;
  };
  readonly "memory.withdraw": { readonly entryId: string; readonly expectedVersion: number };
  readonly "memory.undo": { readonly taskId: string };
  readonly "planChange.apply": { readonly proposalId: string };
  readonly "planChange.decline": { readonly proposalId: string };
  readonly "plan.decline": { readonly planId: string };
  readonly "consultation.accept": { readonly proposalId: string; readonly connection: string };
  readonly "consultation.decline": { readonly proposalId: string };
  /** Taskless destination refusals are addressed by contribution ID. */
  readonly "contribution.tryAgain":
    ResearchPayloads["task.tryAgain"] | { readonly contributionId: string };
  readonly "contribution.startAgain": ResearchPayloads["task.startAgain"];
  readonly "task.tryAgain": { readonly taskId: string };
  /** Invoking this human command acknowledges possible duplicate charges. */
  readonly "task.startAgain": { readonly taskId: string };
  readonly "usagePause.resume": { readonly connection: UsagePauseConnection };
  readonly "task.continueAll": Record<string, never>;
  readonly "task.cancelAll": Record<string, never>;
  readonly "synthesis.tryAgain": ResearchPayloads["task.startAgain"];
  readonly "development.runPlan": { readonly projectId: string };
  readonly "development.createProject": Record<string, never>;
  readonly "development.sendToJosefa": ResearchPayloads["message.append"];
  readonly "project.create": Record<string, never>;
  readonly "project.open": { readonly projectId: string };
  readonly "project.rename": {
    readonly projectId: string;
    readonly title: string;
    /** `null` removes the subtitle. */
    readonly subtitle: string | null;
    readonly expectedTitleRevision: number;
  };
  readonly "manuscript.create": import("./manuscript.js").ManuscriptCreatePayload;
  readonly "manuscript.save": import("./manuscript.js").ManuscriptSavePayload;
  readonly "privateNote.create": import("./private-note.js").PrivateNoteCreatePayload;
  readonly "privateNote.save": import("./private-note.js").PrivateNoteSavePayload;
  readonly "focus.select": import("./research-focus.js").FocusPayload;
  readonly "stage.complete": import("./research-stage.js").StageCompletionPayload;
  readonly "stage.transition": import("./research-stage.js").StageTransitionPayload;
  readonly "project.confirmSetup": { readonly proposalId: string };
  readonly "project.rejectSetup": { readonly proposalId: string };
  readonly "conversation.start": {
    readonly projectId: string;
    readonly agentId?: ConversationAgent;
    readonly content: string;
  };
  readonly "conversation.rename": {
    readonly conversationId: string;
    readonly title: string;
    readonly expectedUpdatedAt: string;
  };
  readonly "message.append": { readonly conversationId: string; readonly content: string };
  readonly "onboarding.confirm": import("./onboarding-guidance.js").OnboardingConfirmation & {
    readonly subscriptionId: string;
  };
}
export type ResearchCommandName = keyof ResearchPayloads;
export type ResearchCommand = {
  [K in ResearchCommandName]: {
    readonly command: K;
    readonly operationId: string;
    readonly payload: ResearchPayloads[K];
  };
}[ResearchCommandName];
/** A stable receipt result; read records separately so replay never returns newer content as the old result. */
export interface ResearchResult {
  readonly resultId: string;
  readonly outcome?: PlanOutcome;
  readonly titleChange?: ProjectTitleChange;
  readonly focus?: import("./research-focus.js").ResearchFocus;
  readonly profileReview?: import("./profile-review.js").ProfileReview;
  readonly profileChange?: import("./thesis-profile.js").ProfileChange;
  readonly manuscriptChange?: import("./manuscript.js").ManuscriptWriteResult["manuscriptChange"];
  readonly stageDecision?: import("./research-stage.js").StageDecision;
  readonly privateNoteChange?: import("./private-note.js").PrivateNoteWriteResult["privateNoteChange"];
}
interface ProjectTitleChange {
  readonly title: string;
  readonly subtitle: string | null;
  readonly titleRevision: number;
}
export interface RenameProjectResult extends ResearchResult {
  readonly titleChange: ProjectTitleChange;
}
export interface FinishPlanResult extends ResearchResult {
  readonly outcome: PlanOutcome;
}
export const researchCommands = [
  "agentPreference.replace",
  "handoff.accept",
  "handoff.decline",
  "handoff.return",
  "plan.addContributions",
  "plan.finish",
  "plan.cancel",
  "conversation.stop",
  "task.stop",
  "task.startAgain",
  "task.tryAgain",
  "plan.accept",
  "plan.decline",
  "memory.add",
  "memory.edit",
  "memory.withdraw",
  "memory.undo",
  "planChange.apply",
  "planChange.decline",
  "consultation.accept",
  "consultation.decline",
  "contribution.tryAgain",
  "contribution.startAgain",
  "usagePause.resume",
  "task.continueAll",
  "task.cancelAll",
  "synthesis.tryAgain",
  "development.runPlan",
  "development.createProject",
  "development.sendToJosefa",
  "project.create",
  "project.open",
  "project.rename",
  "profile.save",
  "profile.review",
  "manuscript.create",
  "manuscript.save",
  "privateNote.create",
  "privateNote.save",
  "stage.transition",
  "stage.complete",
  "focus.select",
  "project.confirmSetup",
  "project.rejectSetup",
  "conversation.start",
  "conversation.rename",
  "message.append",
  "onboarding.confirm",
] as const satisfies readonly ResearchCommandName[];
