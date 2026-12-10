import { useId, useRef, useState, type ReactNode, type Ref } from "react";
import {
  formatDate,
  message,
  researchFocusActions,
  sameFocusStage,
  type InterfaceLocale,
  type ProfileFields,
  type ResearchFocusAction,
  type ResearchStageId,
  type SimpleMessageKey,
  type WorkflowStep,
} from "@ohtia/contracts";
import { StageStatus, type Stage } from "./research-presentation.js";
import {
  focusStageInput,
  type NavigatorController,
  type NavigatorFocusState,
  type NavigatorState,
} from "./navigator-controller.js";
import { OnboardingCompletion, type OnboardingCompletionActions } from "./onboarding-completion.js";
import { NavigatorWeekly } from "./navigator-weekly.js";
import { profileSectionIds, unanswered, type ProfileSection } from "./thesis-profile-fields.js";
import "./thesis-profile.css";
import "./navigator.css";

/** The saved profile as the Navigator reads it; pending edits never reach it. */
export interface NavigatorProfile {
  /** `undefined` while reading, `null` before the first save. */
  readonly saved:
    { readonly fields: ProfileFields; readonly revisionId?: string } | null | undefined;
  readonly reading?: boolean;
  readonly reviewAvailable?: boolean;
  readonly reviewLoading?: boolean;
  readonly reviewed?: boolean;
  readonly readFailed: boolean;
  readonly retry: () => void;
}

type Milestone = { readonly title: string; readonly date?: string; readonly done: boolean };
const shownMilestones = 3;

/** Not-done milestones: dated ones from the earliest date, then undated ones in profile order. */
export function upcomingMilestones(fields: ProfileFields | undefined): {
  readonly recorded: number;
  readonly pending: readonly Milestone[];
} {
  const fact = fields?.milestones;
  const items = fact?.state === "known" ? fact.items.map((item) => item.value) : [];
  const pending = items.filter((item) => !item.done);
  const dated = pending
    .filter((item) => item.date !== undefined)
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
  return {
    recorded: items.length,
    pending: [...dated, ...pending.filter((item) => item.date === undefined)],
  };
}

function calendarDate(locale: InterfaceLocale, value: string, style: "medium" | "long"): string {
  // A profile date is a calendar date; UTC keeps it from shifting with the time zone.
  return formatDate(locale, new Date(`${value}T00:00:00Z`), { dateStyle: style, timeZone: "UTC" });
}

function Schedule({
  locale,
  profile,
  today,
  openSchedule,
}: {
  readonly locale: InterfaceLocale;
  readonly profile: NavigatorProfile;
  readonly today: string;
  readonly openSchedule: () => void;
}) {
  const id = useId();
  const text = (key: SimpleMessageKey) => message(locale, key);
  const saved = profile.saved;
  const fields = saved?.fields;
  const deadline = fields?.deadline;
  const { recorded, pending } = upcomingMilestones(fields);
  return (
    <section className="navigator-schedule" aria-labelledby={`${id}-heading`}>
      <div className="navigator-section-heading">
        <h3 id={`${id}-heading`}>{text("profile.section.schedule")}</h3>
        <button type="button" className="primitive-button" onClick={openSchedule}>
          {text("profile.openSchedule")}
        </button>
      </div>
      {profile.readFailed ? (
        <div className="navigator-failure">
          <p>{text("navigator.scheduleFailed")}</p>
          <button type="button" className="primitive-button" onClick={profile.retry}>
            {text("retry")}
          </button>
        </div>
      ) : saved === undefined ? (
        <p className="profile-hint">{text("profile.loading")}</p>
      ) : (
        <>
          <p className="navigator-deadline">
            <span className="navigator-label">{text("profile.field.deadline")}</span>{" "}
            {deadline?.state === "known" ? (
              <strong>{calendarDate(locale, deadline.value, "long")}</strong>
            ) : (
              <span className="profile-state" data-state={deadline ? deadline.state : "pending"}>
                {text(
                  deadline?.state === "unknown"
                    ? "navigator.deadline.unknown"
                    : deadline?.state === "inapplicable"
                      ? "navigator.deadline.inapplicable"
                      : "navigator.deadline.pending",
                )}
              </span>
            )}
          </p>
          <div className="navigator-milestones">
            <span className="navigator-label" id={`${id}-milestones`}>
              {text("navigator.upcoming")}
            </span>
            {pending.length ? (
              <>
                <ul aria-labelledby={`${id}-milestones`}>
                  {pending.slice(0, shownMilestones).map((item, index) => (
                    <li key={index}>
                      <bdi lang="">{item.title}</bdi>
                      {item.date && (
                        <span className="profile-hint">
                          {calendarDate(locale, item.date, "medium")}
                        </span>
                      )}
                      {item.date && item.date < today && (
                        <span className="profile-state" data-state="late">
                          {text("profile.datePassed")}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                {pending.length > shownMilestones && (
                  <p className="profile-hint">
                    {message(locale, "navigator.moreMilestones", {
                      count: pending.length - shownMilestones,
                    })}
                  </p>
                )}
              </>
            ) : (
              <p>{text(recorded ? "navigator.noPendingMilestones" : "navigator.noMilestones")}</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

type FocusActions = Pick<
  NavigatorController,
  "chooseFocus" | "chooseSuggestion" | "confirmFocus" | "refreshFocus" | "reconcileFocus"
>;

function FocusControls({
  locale,
  state,
  actions,
  stageId,
  stageName,
  linkedStageName,
  stageBusy,
  proposalReady,
  proposalNotice,
  confirmRef,
}: {
  readonly locale: InterfaceLocale;
  readonly state: NavigatorFocusState;
  readonly actions: FocusActions;
  readonly stageId: ResearchStageId | undefined;
  readonly stageName: string | undefined;
  readonly linkedStageName: string | undefined;
  readonly stageBusy: boolean;
  readonly proposalReady: boolean;
  readonly proposalNotice: SimpleMessageKey | undefined;
  readonly confirmRef: Ref<HTMLButtonElement>;
}) {
  const id = useId();
  const text = (key: SimpleMessageKey) => message(locale, key);
  const label = (action: ResearchFocusAction) => text(`navigator.focus.action.${action}`);
  const { snapshot, draft, reading, readFailed, saving, notice } = state;
  const focus = snapshot?.focus;
  const needsReview = !!snapshot && (snapshot.changedFields.length > 0 || snapshot.stageChanged);
  const available = snapshot?.availableActions ?? [];
  const selectionAvailable = !!draft && available.includes(draft.action);
  const proposal = draft?.proposed?.suggestion;
  const confirmDisabled = draft?.pending
    ? saving
    : !selectionAvailable || reading || readFailed || stageBusy || (!!proposal && !proposalReady);
  return (
    <section className="navigator-focus" aria-labelledby={id}>
      <h3 id={id}>{text("navigator.focus.title")}</h3>
      {focus?.suggestion ? (
        <p className="navigator-focus-current" lang={focus.suggestion.locale} dir="auto">
          {focus.suggestion.wording}
        </p>
      ) : (
        <p className="navigator-focus-current">
          {focus ? label(focus.action) : snapshot ? text("navigator.focus.empty") : null}
        </p>
      )}
      <p role="status" id={`${id}-status`}>
        {saving
          ? text("navigator.focus.saving")
          : proposalNotice && !draft?.pending
            ? text(proposalNotice)
            : notice
              ? text(`navigator.focus.notice.${notice}`)
              : !snapshot && !readFailed
                ? text("navigator.focus.loading")
                : null}
      </p>
      {needsReview && (
        <div>
          <p>{text("navigator.focus.review")}</p>
          <ul>
            {snapshot.changedFields.map((field) => (
              <li key={field}>{text(`profile.field.${field}`)}</li>
            ))}
            {snapshot.stageChanged && linkedStageName && <li>{linkedStageName}</li>}
          </ul>
        </div>
      )}
      {readFailed && (
        <div className="navigator-failure">
          <p>{text("navigator.focus.readFailed")}</p>
          <button
            type="button"
            className="primitive-button"
            onClick={() => void actions.refreshFocus()}
          >
            {text("retry")}
          </button>
        </div>
      )}
      {snapshot && (
        <div className="navigator-focus-controls primitive-field">
          <label htmlFor={`${id}-activity`}>{text("navigator.focus.activity")}</label>
          <select
            id={`${id}-activity`}
            value={draft?.action ?? ""}
            disabled={saving || !!draft?.pending}
            aria-describedby={stageName ? `${id}-scope` : undefined}
            onChange={(event) => {
              actions.chooseFocus(
                researchFocusActions.find((action) => action === event.currentTarget.value),
              );
            }}
          >
            <option value="">{text("navigator.focus.choose")}</option>
            {available.map((action) => (
              <option key={action} value={action}>
                {label(action)}
              </option>
            ))}
            {draft && !selectionAvailable && (
              <option value={draft.action} disabled>
                {label(draft.action)}
              </option>
            )}
          </select>
          {stageName && (
            <p id={`${id}-scope`}>
              {message(locale, "navigator.focus.scope", { stage: stageName })}
            </p>
          )}
          {proposal && (
            <p id={`${id}-proposal`}>
              <bdi lang={proposal.locale}>{proposal.wording}</bdi>
            </p>
          )}
          {draft && !selectionAvailable && <p>{text("navigator.focus.activityUnavailable")}</p>}
        </div>
      )}
      {(snapshot || draft?.pending) && (
        <button
          type="button"
          className="primitive-button"
          ref={confirmRef}
          aria-disabled={confirmDisabled}
          aria-describedby={
            draft?.pending
              ? undefined
              : [
                  stageName && `${id}-scope`,
                  proposal && `${id}-proposal`,
                  proposalNotice && `${id}-status`,
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
          }
          onClick={() => {
            if (confirmDisabled) return;
            if (draft?.pending) actions.reconcileFocus();
            else actions.confirmFocus(stageId);
          }}
        >
          {text(draft?.pending ? "navigator.focus.check" : "navigator.focus.confirm")}
        </button>
      )}
    </section>
  );
}

export interface NavigatorViewProps {
  readonly locale: InterfaceLocale;
  readonly title: string;
  readonly subtitle: string | null;
  readonly projectType: "thesis";
  readonly steps: readonly WorkflowStep[];
  readonly stages: NavigatorState;
  readonly retryStages: () => void;
  readonly focusActions?: FocusActions | undefined;
  readonly completionActions?: OnboardingCompletionActions | undefined;
  readonly profile: NavigatorProfile;
  readonly openProfile: (section?: ProfileSection) => void;
  /** Eligible controls for a stage, or `null` when there are none; the area is then absent. */
  readonly stageActions?: (step: WorkflowStep) => ReactNode;
  readonly today: string;
}

/** The project overview: schedule, the project type's workflow and the selected stage's detail. */
export function NavigatorView({
  locale,
  title,
  subtitle,
  projectType,
  steps,
  stages,
  retryStages,
  focusActions,
  completionActions,
  profile,
  openProfile,
  stageActions,
  today,
}: NavigatorViewProps) {
  const id = useId();
  // Workflow keys are composed from the project type and step; the catalog test covers them.
  const text = (key: string) => message(locale, key as SimpleMessageKey);
  const name = (step: WorkflowStep) => text(`workflow.${projectType}.${step.id}.name`);
  const views = stages.stages;
  const latestEntry = views && [...views.values()][0]?.snapshot.latestEntry;
  const [chosen, choose] = useState<string>();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const stageHeading = useRef<HTMLHeadingElement>(null);
  const selectedId = chosen ?? latestEntry?.stageId ?? steps[0]?.id;
  const selected = steps.find((step) => step.id === selectedId) ?? steps[0];
  const items: Stage[] = views
    ? steps.map((step) =>
        step.kind === "milestone"
          ? { id: step.id, kind: "milestone", name: name(step), state: "pending" }
          : {
              id: step.id,
              name: name(step),
              focus: stages.focus?.snapshot?.focus?.inputs.stage?.stageId === step.id,
              state: views.get(step.id)?.snapshot.state ?? "not-started",
            },
      )
    : [];
  const view = selected?.kind === "stage" ? views?.get(selected.id) : undefined;
  const focusStageId = stages.focus?.snapshot?.focus?.inputs.stage?.stageId;
  const linkedStage = steps.find((step) => step.kind === "stage" && step.id === focusStageId);
  const latest = view?.latest;
  const activeFocusSteps = steps.filter(
    (step): step is Extract<WorkflowStep, { kind: "stage" }> => {
      if (step.kind !== "stage") return false;
      const stage = views?.get(step.id)?.snapshot;
      return stage?.state === "in-progress" && stage.enter !== "workflow_unavailable";
    },
  );
  const focusStage =
    activeFocusSteps.find((step) => step.id === latestEntry?.stageId) ?? activeFocusSteps[0];
  const actions = selected ? stageActions?.(selected) : undefined;
  const hasActions =
    actions !== undefined &&
    actions !== null &&
    typeof actions !== "boolean" &&
    !(Array.isArray(actions) && actions.length === 0);
  const fields = profile.saved?.fields;
  const questions = fields?.questions?.state === "known" ? fields.questions.items : [];
  const focus = stages.focus;
  const snapshot = focus?.snapshot;
  const stage = focusStage && views?.get(focusStage.id)?.snapshot;
  const profileRevisionId = profile.saved === null ? null : profile.saved?.revisionId;
  const status = profile.readFailed
    ? "profileFailed"
    : stages.readFailed
      ? "stageFailed"
      : focus?.readFailed
        ? "focusFailed"
        : !snapshot ||
            !views ||
            profile.saved === undefined ||
            profile.reading ||
            stages.reading ||
            focus.reading
          ? "loading"
          : profileRevisionId !== snapshot.currentProfileRevisionId
            ? "refresh"
            : undefined;
  const proposed = focus?.draft?.proposed;
  const proposesReview = proposed?.suggestion?.actionId === "review_profile";
  const proposalStale =
    !!proposed &&
    (focus.notice === "stale" ||
      (!status &&
        (proposed.expectedRevision !== (snapshot?.focus?.revision ?? 0) ||
          proposed.inputs.profileRevisionId !== profileRevisionId ||
          !sameFocusStage(proposed.inputs.stage, focusStageInput(stage)) ||
          (proposesReview && profile.reviewed === true))));
  const proposalReady =
    !status &&
    !!proposed &&
    !proposalStale &&
    (!proposesReview || profile.reviewAvailable === true);
  const proposalNotice = proposalStale
    ? "navigator.weekly.reselect"
    : proposesReview && !profile.reviewAvailable
      ? profile.reviewLoading
        ? "navigator.weekly.reviewLoading"
        : "navigator.weekly.reviewUnavailable"
      : undefined;
  const projectId = stages.projectId;
  return (
    <article className="navigator" aria-labelledby={`${id}-title`}>
      <header className="navigator-header">
        <h2 id={`${id}-title`} className="profile-thesis-title" lang="" dir="auto">
          {title}
        </h2>
        {subtitle && (
          <p className="profile-subtitle-text" lang="" dir="auto">
            {subtitle}
          </p>
        )}
      </header>
      {stages.focus && focusActions && (
        <FocusControls
          locale={locale}
          state={stages.focus}
          actions={focusActions}
          stageId={focusStage?.id}
          stageName={focusStage && name(focusStage)}
          linkedStageName={linkedStage && name(linkedStage)}
          stageBusy={!views || stages.reading || stages.readFailed}
          proposalReady={proposalReady}
          proposalNotice={proposalNotice}
          confirmRef={confirmRef}
        />
      )}
      <Schedule
        locale={locale}
        profile={profile}
        today={today}
        openSchedule={() => {
          openProfile("schedule");
        }}
      />
      {stages.readFailed ? (
        <div className="navigator-failure">
          <p>{text("navigator.stagesFailed")}</p>
          <button type="button" className="primitive-button" onClick={retryStages}>
            {text("retry")}
          </button>
        </div>
      ) : !views ? (
        <p className="profile-hint">{text("navigator.stagesLoading")}</p>
      ) : (
        <div className="navigator-workflow">
          <StageStatus
            label={text("navigator.stages")}
            stages={items}
            labels={{
              focus: text("navigator.focus.marker"),
              state: {
                "not-started": text("navigator.state.notStarted"),
                "in-progress": text("navigator.state.inProgress"),
                done: text("navigator.state.done"),
              },
              milestone: {
                pending: text("navigator.milestone.pending"),
                reached: text("navigator.milestone.reached"),
              },
            }}
            selected={selected?.id}
            onSelect={choose}
          />
          {selected && (
            <section className="navigator-stage" aria-labelledby={`${id}-stage`}>
              <h3
                id={`${id}-stage`}
                ref={stageHeading}
                tabIndex={selected.id === "onboarding" ? -1 : undefined}
              >
                {name(selected)}
              </h3>
              {selected.kind === "milestone" ? (
                <p>{text("navigator.milestone.notReached")}</p>
              ) : (
                <>
                  <dl className="navigator-facts">
                    <dt>{text("navigator.purpose")}</dt>
                    <dd>{text(`workflow.${projectType}.${selected.id}.purpose`)}</dd>
                    <dt>{text("navigator.output")}</dt>
                    <dd>{text(`workflow.${projectType}.${selected.id}.output`)}</dd>
                  </dl>
                  {latest ? (
                    <>
                      <p>
                        {message(
                          locale,
                          latest.state === "done"
                            ? "navigator.since.done"
                            : "navigator.since.inProgress",
                          {
                            date: formatDate(locale, new Date(latest.observedAt), {
                              dateStyle: "medium",
                            }),
                          },
                        )}
                      </p>
                      {latest.remainingConditions.length > 0 && (
                        <div>
                          <h4>{text("navigator.conditions")}</h4>
                          <ul>
                            {latest.remainingConditions.map((condition, index) => (
                              <li key={index} lang="" dir="auto">
                                {condition}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="profile-hint">{text("navigator.notStarted")}</p>
                  )}
                  {view?.snapshot.enter === "workflow_unavailable" ? (
                    <p className="profile-hint">{text("navigator.laterStage")}</p>
                  ) : (
                    <p className="profile-hint">{text("navigator.searchUnavailable")}</p>
                  )}
                  <div>
                    <h4>{text("navigator.have")}</h4>
                    {profile.readFailed || profile.saved === undefined ? (
                      <p className="profile-hint">
                        {text(profile.readFailed ? "navigator.scheduleFailed" : "profile.loading")}
                      </p>
                    ) : (
                      <ul className="navigator-sections">
                        {profileSectionIds.map((section) => {
                          const count = unanswered(fields, section);
                          return (
                            <li key={section}>
                              <button
                                type="button"
                                className="primitive-button primitive-quiet profile-link"
                                onClick={() => {
                                  openProfile(section);
                                }}
                              >
                                {text(`profile.section.${section}`)}
                              </button>
                              <span className="profile-hint">
                                {count
                                  ? message(locale, "profile.sectionUnanswered", { count })
                                  : text("profile.sectionComplete")}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {!profile.readFailed && questions.length > 0 && (
                      <div>
                        <h4>{text("navigator.questions")}</h4>
                        <ul>
                          {questions.map((question, index) => (
                            <li key={index} lang="" dir="auto">
                              {question.value}
                            </li>
                          ))}
                        </ul>
                        <button
                          type="button"
                          className="primitive-button primitive-quiet profile-link"
                          onClick={() => {
                            openProfile("research");
                          }}
                        >
                          {text("navigator.openQuestions")}
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
              {selected.id === "onboarding" && completionActions && stages.completion && (
                <OnboardingCompletion
                  locale={locale}
                  stage={view?.snapshot}
                  state={stages.completion}
                  reading={stages.reading}
                  fallbackFocus={stageHeading}
                  actions={completionActions}
                  openProfile={() => {
                    openProfile();
                  }}
                />
              )}
              {hasActions && <div className="navigator-stage-actions">{actions}</div>}
            </section>
          )}
        </div>
      )}
      <NavigatorWeekly
        locale={locale}
        status={status}
        retry={
          status === "refresh"
            ? () => {
                profile.retry();
                void focusActions?.refreshFocus();
              }
            : undefined
        }
        context={
          !status && snapshot
            ? {
                fields: fields ?? {},
                snapshot,
                stage,
                reviewAvailable: profile.reviewAvailable === true,
                reviewLoading: profile.reviewLoading === true,
                reviewed: profile.reviewed === true,
              }
            : undefined
        }
        choose={
          focusActions && projectId && !focus?.saving && !focus?.draft?.pending
            ? (intent) => {
                if (focusActions.chooseSuggestion(projectId, intent)) confirmRef.current?.focus();
              }
            : undefined
        }
        openProfile={openProfile}
      />
    </article>
  );
}
