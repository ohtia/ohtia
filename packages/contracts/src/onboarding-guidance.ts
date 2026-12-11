import { portLimits, utf8Size } from "./port.js";
import { isResearchId } from "./research-port.js";
import { isProfileField, type ProfileField } from "./thesis-profile.js";
import { researchFocusActions, type ResearchFocusAction } from "./research-focus.js";

export const onboardingGuidanceVersion = 1;
export const onboardingFactLimit = 8;
export const onboardingContextBytes = 16 * 1024;
export const onboardingQuestionBytes = 4096;
export const onboardingAdjustmentFields = [
  "topic",
  "working_point",
  "approach",
  "discipline",
] as const;
export type OnboardingAdjustment = {
  readonly grounds: string;
  readonly unknowns: string;
} & (
  | { readonly target: (typeof onboardingAdjustmentFields)[number]; readonly value: string }
  | { readonly target: "focus"; readonly value: ResearchFocusAction }
);

export function isOnboardingAdjustment(value: unknown): value is OnboardingAdjustment {
  return (
    object(value) &&
    Object.keys(value).sort().join(",") === "grounds,target,unknowns,value" &&
    [value.value, value.grounds, value.unknowns].every(
      (text) =>
        typeof text === "string" &&
        text.trim().length > 0 &&
        utf8Size(text) <= 2048 &&
        !/[\0\uD800-\uDFFF]/u.test(text),
    ) &&
    (value.target === "focus"
      ? researchFocusActions.some((action) => action === value.value)
      : onboardingAdjustmentFields.some((field) => field === value.target))
  );
}

export interface OnboardingSelection {
  readonly fields: readonly ProfileField[];
  readonly includeReview: boolean;
  readonly includeFocus: boolean;
}

export interface OnboardingRequest {
  readonly projectId: string;
  readonly conversationId: string;
  readonly selection: OnboardingSelection;
  readonly question: string;
}

export interface OnboardingConfirmation extends OnboardingRequest {
  readonly previewHash: string;
}

export interface OnboardingPreview {
  readonly projectId: string;
  readonly conversationId: string;
  readonly previewHash: string;
  readonly connection: string;
  readonly availableFields: readonly ProfileField[];
  readonly context: readonly string[];
  readonly messages: readonly string[];
}

export function isOnboardingSelection(value: unknown): value is OnboardingSelection {
  return (
    object(value) &&
    Object.keys(value).length === 3 &&
    profileFields(value.fields) &&
    value.fields.length <= onboardingFactLimit &&
    typeof value.includeReview === "boolean" &&
    typeof value.includeFocus === "boolean"
  );
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function profileFields(value: unknown): value is ProfileField[] {
  return (
    Array.isArray(value) && value.every(isProfileField) && new Set(value).size === value.length
  );
}

export function isOnboardingQuestion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    utf8Size(value) <= onboardingQuestionBytes &&
    !/[\0\uD800-\uDFFF]/u.test(value)
  );
}

export function isOnboardingHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function isOnboardingPreview(value: unknown): value is OnboardingPreview {
  return (
    object(value) &&
    Object.keys(value).length === 7 &&
    isResearchId(value.projectId) &&
    isResearchId(value.conversationId) &&
    isOnboardingHash(value.previewHash) &&
    typeof value.connection === "string" &&
    profileFields(value.availableFields) &&
    Array.isArray(value.context) &&
    value.context.every((part) => typeof part === "string") &&
    utf8Size(value.context.join("")) <= onboardingContextBytes &&
    Array.isArray(value.messages) &&
    value.messages.length <= portLimits.container_items &&
    value.messages.every(isResearchId) &&
    new Set(value.messages).size === value.messages.length
  );
}
