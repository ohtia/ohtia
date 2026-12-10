import { useId, useLayoutEffect, useRef } from "react";
import {
  continuedFocusId,
  localFocusSuggestions,
  localFocusWording,
  recordedFocusWorkFields,
  message,
  type FocusIntent,
  type FocusSnapshot,
  type InterfaceLocale,
  type LocalFocusSuggestionId,
  type ProfileFields,
  type SimpleMessageKey,
  type StageSnapshot,
} from "@ohtia/contracts";
import { focusStageInput } from "./navigator-controller.js";
import { WeeklyActions, type WeeklyAction } from "./research-presentation.js";
import type { ProfileSection } from "./thesis-profile-fields.js";

const details = {
  capture_interests: { section: "research", input: "profile.field.interests", rank: 1 },
  report_question: { section: "research", input: "profile.field.questions", rank: 1 },
  report_constraint: { section: "requirements", input: "profile.field.restrictions", rank: 2 },
  clarify_deadline: { section: "schedule", input: "profile.field.deadline", rank: 2 },
  review_profile: { section: undefined, input: "profile.title", rank: 1 },
} as const satisfies Record<
  LocalFocusSuggestionId,
  {
    section: ProfileSection | undefined;
    input: SimpleMessageKey;
    rank: number;
  }
>;

interface WeeklyContext {
  readonly fields: ProfileFields;
  readonly snapshot: FocusSnapshot;
  readonly stage: StageSnapshot | undefined;
  readonly reviewAvailable: boolean;
  readonly reviewLoading: boolean;
  readonly reviewed: boolean;
}

function weeklyCandidates({ fields, snapshot, reviewAvailable, reviewed }: WeeklyContext) {
  const focus = snapshot.focus;
  const current =
    focus &&
    snapshot.changedFields.length === 0 &&
    !snapshot.stageChanged &&
    snapshot.availableActions.includes(focus.action)
      ? focus
      : null;
  const candidates = localFocusSuggestions(
    fields,
    snapshot.availableActions,
    reviewAvailable && !reviewed,
  );
  const preferred = candidates.find(
    ({ id, action }) => current?.suggestion?.actionId === id && current.action === action,
  );
  const ranked = candidates.map(({ id, action }) => ({
    id,
    action,
    rank: id === preferred?.id ? 0 : details[id].rank,
  }));
  const ordered = ranked.sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1));
  return current &&
    !preferred &&
    (!current.suggestion || current.suggestion.actionId === continuedFocusId)
    ? [{ id: continuedFocusId, action: current.action } as const, ...ordered].slice(0, 5)
    : ordered.slice(0, 5);
}

export function NavigatorWeekly({
  locale,
  context,
  status,
  choose,
  retry,
  openProfile,
}: {
  readonly locale: InterfaceLocale;
  readonly context: WeeklyContext | undefined;
  readonly status:
    "loading" | "profileFailed" | "stageFailed" | "focusFailed" | "refresh" | undefined;
  readonly retry: (() => void) | undefined;
  readonly choose: ((intent: FocusIntent) => void) | undefined;
  readonly openProfile: (section?: ProfileSection) => void;
}) {
  const heading = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const lastControl = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (
      lastControl.current &&
      !lastControl.current.isConnected &&
      document.activeElement === document.body
    )
      headingRef.current?.focus();
  });
  const statusMessage = {
    loading: "profile.loading",
    profileFailed: "profile.readFailed",
    stageFailed: "navigator.stagesFailed",
    focusFailed: "navigator.focus.readFailed",
    refresh: "navigator.weekly.refresh",
  } as const;
  const text = (key: SimpleMessageKey) => message(locale, key);
  const actions: WeeklyAction[] = context
    ? weeklyCandidates(context).map(({ id, action }, index) => {
        const continuing = id === continuedFocusId;
        const metadata = continuing ? undefined : details[id];
        const wording = localFocusWording(locale, id, action);
        const recorded = (value: string) => ({ text: value, language: locale });
        const inputs = {
          profileRevisionId: context.snapshot.currentProfileRevisionId,
          stage: focusStageInput(context.stage),
        };
        return {
          id,
          what: recorded(wording),
          why: recorded(text(`navigator.weekly.${continuing ? "continue" : id}.why`)),
          done: recorded(text(`navigator.weekly.${continuing ? "continue" : id}.done`)),
          time: undefined,
          session: index === 0 ? text("navigator.weekly.session") : undefined,
          details: [
            {
              label: text("navigator.weekly.objective"),
              value: text(
                metadata && context.stage
                  ? `workflow.thesis.${context.stage.stageId}.output`
                  : "navigator.weekly.goal",
              ),
            },
            {
              label: text("navigator.weekly.input"),
              value: text(metadata?.input ?? "navigator.focus.title"),
            },
            {
              label: text("navigator.weekly.prerequisite"),
              value: text(`navigator.weekly.${continuing ? "continue" : id}.prerequisite`),
            },
            {
              label: text("navigator.weekly.obstacle"),
              value: text(`navigator.weekly.${continuing ? "continue" : id}.obstacle`),
            },
          ],
          open: choose
            ? {
                label: message(locale, "navigator.weekly.choose", { action: wording }),
                onPress: () => {
                  choose({
                    action,
                    expectedRevision: context.snapshot.focus?.revision ?? 0,
                    inputs,
                    suggestion: { actionId: id, wording, locale, inputs },
                  });
                },
              }
            : undefined,
          artifact: metadata
            ? {
                label: message(locale, "navigator.weekly.openArtifact", {
                  name: metadata.section
                    ? text(`profile.section.${metadata.section}`)
                    : text("profile.title"),
                }),
                onPress: () => {
                  openProfile(metadata.section);
                },
              }
            : undefined,
        };
      })
    : [];
  const shortReason =
    context && actions.length < 3
      ? context.snapshot.availableActions.length === 0
        ? "noCapability"
        : !recordedFocusWorkFields.some((field) => context.fields[field]?.state === "known")
          ? "noWork"
          : context.reviewLoading
            ? undefined
            : !context.reviewAvailable
              ? "reviewUnavailable"
              : "covered"
      : undefined;
  return (
    <section
      className="navigator-weekly"
      aria-labelledby={heading}
      onFocusCapture={(event) => {
        lastControl.current = event.target;
      }}
      onBlurCapture={(event) => {
        if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget))
          lastControl.current = null;
      }}
    >
      <h3 id={heading} ref={headingRef} tabIndex={-1}>
        {text("navigator.weekly.title")}
      </h3>
      <p
        role="status"
        className={!status || status === "loading" ? "primitive-announcement" : undefined}
      >
        {status && status !== "loading" ? text(statusMessage[status]) : null}
      </p>
      {(status === "loading" || (context?.reviewLoading && actions.length < 3)) && (
        <p>{text(status === "loading" ? "profile.loading" : "navigator.weekly.reviewLoading")}</p>
      )}
      {retry && (
        <div>
          <button type="button" className="primitive-button" onClick={retry}>
            {text("retry")}
          </button>
        </div>
      )}
      {shortReason && <p>{text(`navigator.weekly.${shortReason}`)}</p>}
      <WeeklyActions
        locale={locale}
        label={text("navigator.weekly.title")}
        actions={actions}
        labels={{
          why: text("navigator.weekly.why"),
          done: text("navigator.weekly.done"),
          time: text("navigator.weekly.time"),
          unknownTime: text("navigator.weekly.unknown"),
          proposal: text("navigator.weekly.proposal"),
        }}
      />
    </section>
  );
}
