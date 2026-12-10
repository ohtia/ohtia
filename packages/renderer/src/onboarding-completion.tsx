import { useEffect, useId, useRef, useState, type MouseEvent, type RefObject } from "react";
import { message, type InterfaceLocale, type StageSnapshot } from "@ohtia/contracts";
import {
  completionMatches,
  type NavigatorCompletionState,
  type NavigatorController,
} from "./navigator-controller.js";

export type OnboardingCompletionActions = Pick<
  NavigatorController,
  | "reviewCompletion"
  | "editCompletion"
  | "cancelCompletion"
  | "confirmCompletion"
  | "reconcileCompletion"
>;

export function OnboardingCompletion({
  locale,
  stage,
  state,
  reading,
  fallbackFocus,
  actions,
  openProfile,
}: {
  readonly locale: InterfaceLocale;
  readonly stage: StageSnapshot | undefined;
  readonly state: NavigatorCompletionState;
  readonly reading: boolean;
  readonly fallbackFocus: RefObject<HTMLHeadingElement | null>;
  readonly actions: OnboardingCompletionActions;
  readonly openProfile: () => void;
}) {
  const id = useId();
  const reason = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const profileAction = useRef<HTMLButtonElement>(null);
  const focusRequired = useRef<HTMLParagraphElement>(null);
  const [openerFocused, setOpenerFocused] = useState(false);
  const focusTarget = useRef<"reason" | "opener" | null>(null);
  const { draft, saving, notice } = state;
  useEffect(() => {
    if (draft && focusTarget.current === "reason") reason.current?.focus();
    else if (!draft && focusTarget.current === "opener")
      (
        opener.current ??
        profileAction.current ??
        focusRequired.current ??
        fallbackFocus.current
      )?.focus();
    else if (notice === "saved" || notice === "invalid") status.current?.focus();
    focusTarget.current = null;
  }, [draft, notice, fallbackFocus]);
  if (!stage?.completion && !draft && !notice && !openerFocused) return null;
  const ready = stage?.completion?.status === "ready";
  const available = !reading && ready;
  const stale = draft && (notice === "stale" || (!reading && !completionMatches(draft, stage)));
  const refresh = stale && !draft.pending;
  const actionDisabled =
    saving || (refresh ? !available : !draft?.pending && (reading || !!draft?.blocked));
  const review = (event: MouseEvent<HTMLButtonElement>) => {
    // Refresh reuses the focused button, which becomes a submit control after the render.
    event.preventDefault();
    if (!available) return;
    setOpenerFocused(false);
    focusTarget.current = "reason";
    actions.reviewCompletion();
  };
  return (
    <div className="navigator-completion">
      {!draft && (ready || openerFocused) && (
        <button
          type="button"
          className="primitive-button"
          ref={opener}
          aria-disabled={!available}
          onFocus={() => {
            setOpenerFocused(true);
          }}
          onBlur={() => {
            setOpenerFocused(false);
          }}
          onClick={review}
        >
          {message(locale, "navigator.completion.review")}
        </button>
      )}
      {!reading && stage?.completion?.status === "profile_review_required" && (
        <p>
          <button
            type="button"
            className="primitive-button primitive-quiet profile-link"
            ref={profileAction}
            onClick={openProfile}
          >
            {message(locale, "navigator.completion.profile")}
          </button>
        </p>
      )}
      {!reading && stage?.completion?.status === "feasible_focus_required" && (
        <p ref={focusRequired} tabIndex={-1}>
          {message(locale, "navigator.completion.focus")}
        </p>
      )}
      {draft && (
        <form
          className="navigator-completion-form"
          aria-labelledby={id}
          onSubmit={(event) => {
            event.preventDefault();
            if (actionDisabled || refresh) return;
            if (draft.pending) actions.reconcileCompletion();
            else actions.confirmCompletion();
          }}
        >
          <h4 id={id}>{message(locale, "navigator.completion.review")}</h4>
          <p>
            {message(locale, "navigator.completion.versions", {
              profile: draft.review.profileRevision,
              review: draft.review.profileReviewSequence,
              focus: draft.review.references.focusRevision,
            })}
          </p>
          <p>
            <strong lang={draft.review.focusSuggestion?.locale} dir="auto">
              {draft.review.focusSuggestion?.wording ??
                message(locale, `navigator.focus.action.${draft.review.focusAction}`)}
            </strong>
          </p>
          <div>
            <button
              type="button"
              className="primitive-button primitive-quiet profile-link"
              onClick={openProfile}
            >
              {message(locale, "profile.review.title")}
            </button>
          </div>
          {draft.review.remainingConditions.length > 0 && (
            <div>
              <p>{message(locale, "profile.review.conditions")}</p>
              <ul>
                {draft.review.remainingConditions.map((condition) => (
                  <li key={condition} lang="" dir="auto">
                    {condition}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <fieldset disabled={!!draft.pending || saving}>
            <label>
              {message(locale, "navigator.completion.reason")}
              <textarea
                ref={reason}
                dir="auto"
                lang=""
                rows={2}
                aria-invalid={notice === "invalid" || undefined}
                value={draft.reason}
                required={!draft.pending}
                maxLength={1024}
                onChange={(event) => {
                  actions.editCompletion({ reason: event.currentTarget.value });
                }}
              />
            </label>
            <label>
              {message(locale, "navigator.completion.questions")}
              <textarea
                dir="auto"
                lang=""
                rows={2}
                aria-invalid={notice === "invalid" || undefined}
                value={draft.questions}
                maxLength={2055}
                onChange={(event) => {
                  actions.editCompletion({ questions: event.currentTarget.value });
                }}
              />
            </label>
            <label className="navigator-completion-blocker">
              <input
                type="checkbox"
                checked={draft.blocked}
                onChange={(event) => {
                  actions.editCompletion({ blocked: event.currentTarget.checked });
                }}
              />
              {message(locale, "navigator.completion.blocker")}
            </label>
          </fieldset>
          <div className="navigator-stage-actions">
            <button
              type={refresh ? "button" : "submit"}
              className="primitive-button"
              aria-disabled={actionDisabled}
              onClick={refresh ? review : undefined}
            >
              {message(
                locale,
                draft.pending
                  ? "navigator.focus.check"
                  : refresh
                    ? "navigator.completion.refresh"
                    : "navigator.completion.confirm",
              )}
            </button>
            {!draft.pending && (
              <button
                type="button"
                className="primitive-button primitive-quiet"
                onClick={() => {
                  focusTarget.current = "opener";
                  actions.cancelCompletion();
                }}
              >
                {message(locale, "profile.cancelEdit")}
              </button>
            )}
          </div>
        </form>
      )}
      <p ref={status} tabIndex={-1} role="status" className="profile-hint">
        {saving
          ? message(locale, "navigator.completion.saving")
          : notice
            ? message(locale, `navigator.completion.${notice}`)
            : stale && !draft.pending
              ? message(locale, "navigator.completion.stale")
              : null}
      </p>
    </div>
  );
}
