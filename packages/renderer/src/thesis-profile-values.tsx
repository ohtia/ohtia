import {
  formatDate,
  formatNumber,
  message,
  type InterfaceLocale,
  type ProfileField,
  type ProfileOrigin,
} from "@ohtia/contracts";
import { LucideGlyph } from "./iconography.js";
import type { FieldState, SavedFact } from "./thesis-profile-fields.js";

export function Origin({ locale, origin }: { locale: InterfaceLocale; origin: ProfileOrigin }) {
  return (
    <span className="profile-origin">
      {message(locale, `profile.origin.${origin.kind}`)}
      {origin.kind === "artifact_version" && (
        <>
          {" "}
          · <bdi>{origin.id}</bdi> ·{" "}
          {message(locale, "profile.savedVersion", { number: origin.revision })}
        </>
      )}
      {origin.kind === "adopted_proposal" && (
        <>
          {" "}
          · Virgilio · <bdi>{origin.proposalId}</bdi> · <bdi>{origin.attemptId}</bdi>
        </>
      )}
      {origin.kind === "described_material" && (
        <>
          {" · "}
          <bdi lang="">{origin.description}</bdi>
        </>
      )}
    </span>
  );
}

function StateMark({ locale, state }: { locale: InterfaceLocale; state: FieldState }) {
  return (
    <span className="profile-state" data-state={state}>
      {state === "pending" && <LucideGlyph name="circle-dashed" size={16} />}
      {message(locale, `profile.state.${state}`)}
    </span>
  );
}

export function SavedValue({
  locale,
  field,
  fact,
  today,
}: {
  locale: InterfaceLocale;
  field: ProfileField;
  fact: SavedFact | undefined;
  today?: string;
}) {
  if (fact?.state !== "known")
    return <StateMark locale={locale} state={fact?.state ?? "pending"} />;
  const values = "items" in fact ? fact.items : [fact];
  if (!values.length)
    return <span className="profile-empty">{message(locale, "profile.emptyList")}</span>;
  const date = (value: string) =>
    formatDate(locale, new Date(`${value}T00:00:00Z`), { dateStyle: "medium", timeZone: "UTC" });
  return (
    <ul className="profile-values" role="list">
      {values.map(({ value, origin }, index) => (
        <li key={index} data-done={typeof value === "object" && value.done ? "true" : undefined}>
          <span className="profile-value">
            {typeof value === "object" ? (
              <>
                <bdi lang="">{value.title}</bdi>
                {value.date && <> · {date(value.date)}</>}
              </>
            ) : typeof value === "number" ? (
              formatNumber(locale, value)
            ) : field === "deadline" ? (
              date(value)
            ) : (
              <bdi lang="">{value}</bdi>
            )}
          </span>
          {typeof value === "object" && value.done && (
            <span className="profile-state" data-state="done">
              {message(locale, "profile.milestoneDone")}
            </span>
          )}
          {typeof value === "object" &&
            !value.done &&
            value.date &&
            today &&
            value.date < today && (
              <span className="profile-state" data-state="late">
                {message(locale, "profile.datePassed")}
              </span>
            )}
          <Origin locale={locale} origin={origin} />
        </li>
      ))}
    </ul>
  );
}
