import { isUnicodeText } from "./canonical-json.js";
import { isDiagnosticTime } from "./diagnostics.js";
import { isInterfaceLocale } from "./locale.js";
import { isIdentifier, utf8Size, type InterfaceLocale } from "./port.js";
import { isResearchId } from "./research-port.js";
import { isResearchStage, type ResearchStageId } from "./research-stage.js";
import { isProfileField, type ProfileField } from "./thesis-profile.js";

export const researchFocusActions = [
  "capture_context",
  "clarify_question",
  "review_existing_work",
  "take_notes",
  "write_manuscript",
] as const;
export type ResearchFocusAction = (typeof researchFocusActions)[number];

export interface FocusStageInput {
  readonly stageId: ResearchStageId;
  readonly revision: number;
  readonly decisionId: string;
}

export interface FocusInputs {
  readonly profileRevisionId: string | null;
  readonly stage: FocusStageInput | null;
}

export interface FocusSuggestion {
  readonly actionId: string;
  readonly wording: string;
  readonly locale: InterfaceLocale;
  readonly inputs: FocusInputs;
}

export interface FocusIntent {
  readonly expectedRevision: number;
  readonly action: ResearchFocusAction;
  readonly inputs: FocusInputs;
  readonly suggestion: FocusSuggestion | null;
}

export interface FocusPayload {
  readonly projectId: string;
  readonly intent: FocusIntent;
}

export interface ResearchFocus extends FocusIntent {
  readonly projectId: string;
  readonly focusId: string;
  readonly revision: number;
  readonly operationId: string;
  readonly actor: "researcher";
  readonly observedAt: string;
}

export interface FocusSnapshot {
  readonly projectId: string;
  readonly currentProfileRevisionId: string | null;
  readonly focus: ResearchFocus | null;
  readonly changedFields: readonly ProfileField[];
  readonly stageChanged: boolean;
  readonly availableActions: readonly ResearchFocusAction[];
}

export interface FocusWrite {
  readonly resultId: string;
  readonly focus: ResearchFocus;
}

export interface FocusReceipt {
  readonly projectId: string;
  readonly operationId: string;
  readonly receipt: FocusWrite | null;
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

function revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function stageInput(value: unknown): value is FocusStageInput {
  return (
    exact(value, ["stageId", "revision", "decisionId"]) &&
    isResearchStage(value.stageId) &&
    revision(value.revision) &&
    value.revision > 0 &&
    isResearchId(value.decisionId)
  );
}

function focusInputs(value: unknown): value is FocusInputs {
  return (
    exact(value, ["profileRevisionId", "stage"]) &&
    (value.profileRevisionId === null || isResearchId(value.profileRevisionId)) &&
    (value.stage === null || stageInput(value.stage))
  );
}

export function sameFocusStage(a: FocusStageInput | null, b: FocusStageInput | null): boolean {
  return a === null || b === null
    ? a === b
    : a.stageId === b.stageId && a.revision === b.revision && a.decisionId === b.decisionId;
}

function suggestion(value: unknown, inputs: FocusInputs): value is FocusSuggestion {
  return (
    exact(value, ["actionId", "wording", "locale", "inputs"]) &&
    isIdentifier(value.actionId) &&
    isInterfaceLocale(value.locale) &&
    typeof value.wording === "string" &&
    value.wording.length > 0 &&
    value.wording.trim() === value.wording &&
    isUnicodeText(value.wording) &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value.wording) &&
    utf8Size(value.wording) <= 512 &&
    focusInputs(value.inputs) &&
    value.inputs.profileRevisionId === inputs.profileRevisionId &&
    sameFocusStage(value.inputs.stage, inputs.stage)
  );
}

export function isFocusIntent(value: unknown): value is FocusIntent {
  return (
    exact(value, ["expectedRevision", "action", "inputs", "suggestion"]) &&
    revision(value.expectedRevision) &&
    researchFocusActions.some((action) => action === value.action) &&
    focusInputs(value.inputs) &&
    (value.suggestion === null || suggestion(value.suggestion, value.inputs))
  );
}

function isResearchFocus(value: unknown): value is ResearchFocus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const {
    projectId,
    focusId,
    revision: number,
    operationId,
    actor,
    observedAt,
    ...intent
  } = value as Record<string, unknown>;
  return (
    isResearchId(projectId) &&
    isResearchId(focusId) &&
    isIdentifier(operationId) &&
    actor === "researcher" &&
    isDiagnosticTime(observedAt) &&
    isFocusIntent(intent) &&
    revision(number) &&
    number === intent.expectedRevision + 1
  );
}

export function isFocusWrite(value: unknown): value is FocusWrite {
  return (
    exact(value, ["resultId", "focus"]) &&
    isResearchFocus(value.focus) &&
    value.resultId === value.focus.focusId
  );
}

export function isFocusSnapshot(value: unknown): value is FocusSnapshot {
  return (
    exact(value, [
      "projectId",
      "currentProfileRevisionId",
      "focus",
      "changedFields",
      "stageChanged",
      "availableActions",
    ]) &&
    isResearchId(value.projectId) &&
    (value.currentProfileRevisionId === null || isResearchId(value.currentProfileRevisionId)) &&
    Array.isArray(value.changedFields) &&
    value.changedFields.every(
      (field: unknown, index: number, fields: unknown[]) =>
        isProfileField(field) && (index === 0 || String(fields[index - 1]) < field),
    ) &&
    typeof value.stageChanged === "boolean" &&
    Array.isArray(value.availableActions) &&
    value.availableActions.length <= researchFocusActions.length &&
    value.availableActions.every(
      (action: unknown, index: number, actions: unknown[]) =>
        researchFocusActions.some((known) => known === action) && actions.indexOf(action) === index,
    ) &&
    (value.focus === null
      ? value.changedFields.length === 0 && !value.stageChanged
      : isResearchFocus(value.focus) &&
        value.focus.projectId === value.projectId &&
        (value.focus.inputs.profileRevisionId !== value.currentProfileRevisionId ||
          value.changedFields.length === 0) &&
        (!value.stageChanged || value.focus.inputs.stage !== null))
  );
}
