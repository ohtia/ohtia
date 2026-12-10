import { message } from "./catalogs.js";
import type { InterfaceLocale } from "./port.js";
import type { ResearchFocusAction } from "./research-focus.js";
import type { ProfileFields } from "./thesis-profile.js";

const actions = {
  capture_interests: "capture_context",
  report_question: "clarify_question",
  report_constraint: "capture_context",
  clarify_deadline: "capture_context",
  review_profile: "review_existing_work",
} as const satisfies Record<string, ResearchFocusAction>;

export const recordedFocusWorkFields = [
  "bibliography",
  "corpus",
  "data",
  "decisions",
  "methods",
  "passages",
  "questions",
  "working_point",
] as const;

export type LocalFocusSuggestionId = keyof typeof actions;
export const continuedFocusId = "continue_current_focus";

export function isLocalFocusSuggestion(id: string): id is LocalFocusSuggestionId {
  return Object.hasOwn(actions, id);
}

export function localFocusWording(
  locale: InterfaceLocale,
  id: LocalFocusSuggestionId | typeof continuedFocusId,
  action: ResearchFocusAction,
): string {
  return id === continuedFocusId
    ? message(locale, `navigator.focus.action.${action}`)
    : message(locale, `navigator.weekly.${id}.what`);
}

/** Eligibility uses saved context and the scoped focus capability, with no provider work. */
export function localFocusSuggestions(
  fields: ProfileFields,
  available: readonly ResearchFocusAction[],
  canReviewProfile: boolean,
) {
  const hasDirection = [fields.topic, fields.questions].some(
    (fact) => fact !== undefined && fact.state === "known",
  );
  const hasWork = recordedFocusWorkFields.some((field) => fields[field]?.state === "known");
  const hasContext = hasDirection || fields.interests?.state === "known" || hasWork;
  const captureInterests =
    available.includes(actions.capture_interests) &&
    !hasDirection &&
    fields.interests?.state !== "known" &&
    fields.interests?.state !== "inapplicable";
  const addQuestion =
    available.includes(actions.report_question) &&
    (hasContext || !captureInterests) &&
    fields.questions?.state !== "known" &&
    fields.questions?.state !== "inapplicable";
  const eligible: Record<LocalFocusSuggestionId, boolean> = {
    capture_interests: captureInterests,
    report_question: addQuestion,
    report_constraint:
      (hasContext || (!captureInterests && !addQuestion)) &&
      fields.restrictions?.state !== "known" &&
      fields.restrictions?.state !== "inapplicable",
    clarify_deadline:
      fields.deadline?.state === "unknown" || (fields.deadline === undefined && hasContext),
    review_profile: hasWork && canReviewProfile,
  };
  return (Object.keys(actions) as LocalFocusSuggestionId[]).flatMap((id) =>
    eligible[id] && available.includes(actions[id]) ? [{ id, action: actions[id] }] : [],
  );
}
