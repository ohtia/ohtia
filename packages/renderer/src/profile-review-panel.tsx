import { useId } from "react";
import {
  canonicalJson,
  formatDate,
  message,
  profileReviewDecisions,
  type InterfaceLocale,
  type ProfileField,
  type ProfileFields,
} from "@ohtia/contracts";
import type { ThesisProfileController } from "./thesis-profile-controller.js";
import { profileFields, profileSectionIds, profileSections } from "./thesis-profile-fields.js";
import { SavedValue } from "./thesis-profile-values.js";

const actions = {
  confirmed: "profile.review.confirm",
  rejected: "profile.review.reject",
  unresolved: "profile.review.leaveOpen",
} as const;

function FieldNames({
  locale,
  fields,
}: {
  locale: InterfaceLocale;
  fields: readonly ProfileField[];
}) {
  return new Intl.ListFormat(locale).format(
    fields.map((field) => message(locale, `profile.field.${field}`)),
  );
}

function Synthesis({ locale, fields }: { locale: InterfaceLocale; fields: ProfileFields }) {
  const unresolved = profileFields.filter(
    (field) => fields[field] === undefined || fields[field].state === "unknown",
  );
  const compare = profileFields.filter((field) => {
    const fact = fields[field];
    return (
      fact?.state === "known" &&
      "items" in fact &&
      new Set(fact.items.map((item) => canonicalJson(item.origin))).size > 1
    );
  });
  return (
    <div lang={locale} className="profile-review-synthesis">
      {unresolved.length > 0 && (
        <p>
          <strong>{message(locale, "profile.review.openFields")}</strong>
          {" · "}
          <FieldNames locale={locale} fields={unresolved} />
        </p>
      )}
      {compare.length > 0 && (
        <p>
          <strong>{message(locale, "profile.review.compareOrigins")}</strong>
          {" · "}
          <FieldNames locale={locale} fields={compare} />
        </p>
      )}
      {profileSectionIds.map((section) => (
        <div key={section}>
          <h4>{message(locale, `profile.section.${section}`)}</h4>
          <dl className="profile-facts">
            {profileSections[section].map((field) => (
              <div className="profile-fact" key={field}>
                <dt>{message(locale, `profile.field.${field}`)}</dt>
                <dd>
                  <SavedValue locale={locale} field={field} fact={fields[field]} />
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </div>
  );
}

export function ProfileReviewPanel({
  controller,
  state,
  locale,
  unavailable,
  edits,
}: {
  controller: ThesisProfileController;
  state: ReturnType<ThesisProfileController["snapshot"]>;
  locale: InterfaceLocale;
  unavailable: boolean;
  edits: number;
}) {
  const id = useId();
  const { review, saved } = state;
  const { snapshot, notice, intent, busy } = review;
  const last = snapshot?.review;
  const historical = last && last.profileRevisionId !== snapshot.currentProfileRevisionId;
  const canReview =
    !!saved &&
    !unavailable &&
    !review.loading &&
    !review.readFailed &&
    !busy &&
    !intent &&
    !state.busy &&
    !state.intent &&
    !state.reading &&
    !state.readFailed &&
    !state.conflict &&
    snapshot?.currentProfileRevisionId === saved.revision.revisionId;
  return (
    <section className="profile-section profile-review" aria-labelledby={id}>
      <h3 id={id}>{message(locale, "profile.review.title")}</h3>
      <div role="status" aria-atomic="true">
        {(unavailable || !snapshot || review.readFailed) && (
          <p>
            {message(
              locale,
              review.loading && !unavailable ? "profile.loading" : "profile.review.unavailable",
            )}
          </p>
        )}
        {last ? (
          <p>{message(locale, "profile.review.latest", { number: last.profileRevision })}</p>
        ) : snapshot && !review.readFailed && !unavailable ? (
          <p>{message(locale, saved ? "profile.review.none" : "profile.unset")}</p>
        ) : null}
        {last && (
          <p>
            {message(locale, `profile.review.decision.${last.decision}`)}
            {" · "}
            {formatDate(locale, new Date(last.observedAt), {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </p>
        )}
        {historical && <p>{message(locale, "profile.review.historical")}</p>}
        {edits > 0 && <p>{message(locale, "profile.review.unsaved")}</p>}
      </div>
      {last && last.remainingConditions.length > 0 && (
        <>
          <p>{message(locale, "profile.review.conditions")}</p>
          <ul>
            {last.remainingConditions.map((line) => (
              <li key={line}>
                <bdi lang="">{line}</bdi>
              </li>
            ))}
          </ul>
        </>
      )}
      {historical && snapshot.changedFields.length > 0 && (
        <p>
          <strong>{message(locale, "profile.review.changed")}</strong>
          {" · "}
          <FieldNames locale={locale} fields={snapshot.changedFields} />
        </p>
      )}
      {historical && (
        <details
          onToggle={(event) => {
            if (event.currentTarget.open) void controller.inspectPreviousReview();
          }}
          key={last.reviewId}
        >
          <summary>{message(locale, "profile.review.previous")}</summary>
          {review.previous ? (
            <Synthesis locale={last.locale} fields={review.previous.fields} />
          ) : (
            <p role="status">
              {message(
                locale,
                review.previousFailed ? "profile.review.unavailable" : "profile.loading",
              )}
            </p>
          )}
          {review.previousFailed && (
            <button
              type="button"
              className="primitive-button"
              onClick={() => {
                void controller.inspectPreviousReview();
              }}
            >
              {message(locale, "taskNotice.tryAgain")}
            </button>
          )}
        </details>
      )}
      {saved && (
        <details>
          <summary>
            {message(locale, "profile.review.inspect", { number: saved.revision.revision })}
          </summary>
          <p>{message(locale, "profile.review.scope")}</p>
          <Synthesis locale={locale} fields={saved.fields} />
          <div className="profile-input-row">
            <label htmlFor={`${id}-conditions`}>
              {message(locale, "profile.review.conditions")}
            </label>
            <textarea
              id={`${id}-conditions`}
              rows={3}
              dir="auto"
              lang=""
              maxLength={2055}
              aria-invalid={notice === "invalid" || undefined}
              aria-describedby={`${id}-hint`}
              value={review.text}
              readOnly={!!intent}
              onChange={(event) => {
                controller.editReview(event.currentTarget.value);
              }}
            />
            <p id={`${id}-hint`}>{message(locale, "profile.review.conditionHint")}</p>
          </div>
          <div className="profile-actions">
            {profileReviewDecisions.map((decision) => (
              <button
                key={decision}
                type="button"
                className={
                  decision === "confirmed"
                    ? "primitive-button primitive-primary"
                    : "primitive-button"
                }
                aria-disabled={!canReview}
                onClick={() => {
                  if (canReview) void controller.decideReview(decision, locale);
                }}
              >
                {message(locale, actions[decision])}
              </button>
            ))}
          </div>
        </details>
      )}
      <p role="status" aria-atomic="true">
        {notice ? message(locale, `profile.review.notice.${notice}`) : ""}
      </p>
      <div className="profile-actions">
        {intent && (
          <button
            type="button"
            className="primitive-button"
            aria-disabled={busy || unavailable}
            onClick={() => {
              if (!busy && !unavailable) void controller.reconcileReview();
            }}
          >
            {message(locale, "profile.review.check")}
          </button>
        )}
        {(!snapshot || review.readFailed) && !unavailable && !review.loading && (
          <button
            type="button"
            className="primitive-button"
            onClick={() => {
              void controller.refreshReview();
            }}
          >
            {message(locale, "taskNotice.tryAgain")}
          </button>
        )}
      </div>
    </section>
  );
}
