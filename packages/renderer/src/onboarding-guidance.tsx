import {
  canonicalJson,
  decodeProfileContent,
  defaultProviderConnections,
  isOnboardingQuestion,
  message,
  onboardingFactLimit,
  onboardingQuestionBytes,
  profileSchemaVersion,
  utf8Size,
  type InterfaceLocale,
  type OnboardingRequest,
  type OnboardingSelection,
  type ProfileField,
  type ProfileReviewDecision,
  type ResearchFocusAction,
  type ResearchStageState,
  type StageReference,
  type TimelineTask,
} from "@ohtia/contracts";
import { useEffect, useId, useRef, useState } from "react";
import type { ConversationController } from "./conversation-controller.js";
import { Dialog } from "./layers.js";
import { SavedValue } from "./thesis-profile-values.js";

type Controller = Pick<
  ConversationController,
  "previewOnboarding" | "confirmOnboarding" | "pendingOnboarding"
>;
type Preview = Extract<Awaited<ReturnType<Controller["previewOnboarding"]>>, { ok: true }>["value"];
const emptySelection: OnboardingSelection = {
  fields: [],
  includeReview: false,
  includeFocus: false,
};
const stageLabels = {
  "not-started": "navigator.state.notStarted",
  "in-progress": "navigator.state.inProgress",
  done: "navigator.state.done",
} as const;

export function OnboardingProposal({
  task,
  locale,
}: {
  task: TimelineTask;
  locale: InterfaceLocale;
}) {
  const proposal = task.onboardingAdjustment;
  if (!proposal) return null;
  const { adjustment } = proposal;
  return (
    <section className="task-notice">
      <h3>{message(locale, "onboardingGuidance.proposal")}</h3>
      <p>
        {adjustment.target === "focus" ? (
          message(locale, `navigator.focus.action.${adjustment.value}`)
        ) : (
          <>
            {message(locale, `profile.field.${adjustment.target}`)} ·{" "}
            <bdi lang={task.language ?? ""}>{adjustment.value}</bdi>
          </>
        )}
      </p>
      <p dir="auto" lang={task.language ?? ""}>
        {adjustment.grounds}
      </p>
      <p dir="auto" lang={task.language ?? ""}>
        {adjustment.unknowns}
      </p>
    </section>
  );
}

export function OnboardingGuidance({
  projectId,
  conversationId,
  locale,
  controller,
}: {
  projectId: string;
  conversationId: string;
  locale: InterfaceLocale;
  controller: Controller;
}) {
  const field = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const live = useRef(0);
  const busyRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState("");
  const [selection, setSelection] = useState(emptySelection);
  const [available, setAvailable] = useState<readonly ProfileField[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [operation, setOperation] = useState(() => controller.pendingOnboarding(conversationId));
  const [notice, setNotice] = useState<
    "changed" | "unavailable" | "tooLarge" | "uncertain" | "replyActive"
  >();
  useEffect(
    () => () => {
      live.current++;
    },
    [],
  );
  const input: OnboardingRequest = { projectId, conversationId, selection, question };
  const revise = () => {
    setPreview(undefined);
    setNotice(undefined);
  };
  const close = () => {
    if (operation && busyRef.current) return;
    live.current++;
    busyRef.current = false;
    setBusy(false);
    setOpen(false);
    revise();
  };
  const send = async () => {
    if (busyRef.current || !isOnboardingQuestion(question)) return;
    const epoch = live.current;
    busyRef.current = true;
    setBusy(true);
    setNotice(undefined);
    if (preview || operation) {
      const pending =
        operation ??
        (preview && {
          operationId: crypto.randomUUID(),
          input: { ...input, previewHash: preview.preview.previewHash },
        });
      if (!pending) return;
      setOperation(pending);
      const result = await controller.confirmOnboarding(pending.operationId, pending.input);
      if (live.current !== epoch) return;
      if (result.ok) {
        setOpen(false);
        setQuestion("");
        setSelection(emptySelection);
        setPreview(undefined);
        setOperation(undefined);
      } else if (
        result.error.code === "uncertain" ||
        controller.pendingOnboarding(conversationId)
      ) {
        setNotice("uncertain");
      } else {
        setOperation(undefined);
        setPreview(undefined);
        setNotice(
          result.error.code === "conversation_busy"
            ? "replyActive"
            : result.error.code === "input_too_large"
              ? "tooLarge"
              : result.error.code === "input_changed"
                ? "changed"
                : "unavailable",
        );
      }
    } else {
      const result = await controller.previewOnboarding(input);
      if (live.current !== epoch) return;
      if (result.ok) {
        setAvailable(result.value.preview.availableFields);
        setPreview(result.value);
      } else {
        if (result.error.code === "input_changed") {
          setAvailable([]);
          setSelection(emptySelection);
        }
        setNotice(
          result.error.code === "input_too_large"
            ? "tooLarge"
            : result.error.code === "input_changed"
              ? "changed"
              : "unavailable",
        );
      }
    }
    busyRef.current = false;
    setBusy(false);
  };
  return (
    <>
      <button
        type="button"
        className="primitive-button"
        ref={trigger}
        onClick={() => {
          const pending = controller.pendingOnboarding(conversationId);
          if (pending) {
            setOperation(pending);
            setQuestion(pending.input.question);
            setSelection(pending.input.selection);
            setNotice("uncertain");
          }
          setOpen(true);
        }}
      >
        {message(locale, "onboardingGuidance.ask")}
      </button>
      <Dialog
        open={open}
        title={message(locale, "onboardingGuidance.ask")}
        closeLabel={message(locale, "profile.cancelEdit")}
        closePlacement="footer"
        closeDisabled={busy && operation !== undefined}
        onClose={close}
        returnFocusRef={trigger}
        initialFocus="safe"
        footer={
          <button
            type="button"
            className="primitive-button primitive-primary"
            disabled={busy || !isOnboardingQuestion(question)}
            onClick={() => void send()}
          >
            {message(
              locale,
              operation
                ? "workspace.check"
                : preview
                  ? "onboardingGuidance.send"
                  : "manuscript.preview",
            )}
          </button>
        }
      >
        <div className="primitive-field" aria-busy={busy}>
          <label htmlFor={field}>{message(locale, "onboardingGuidance.question")}</label>
          <textarea
            id={field}
            data-safe
            dir="auto"
            lang=""
            rows={4}
            value={question}
            readOnly={busy || operation !== undefined}
            onChange={(event) => {
              setQuestion(event.currentTarget.value);
              revise();
            }}
          />
          {available.length > 0 && (
            <fieldset disabled={busy || operation !== undefined}>
              <legend>
                {message(locale, "profile.title")} · {selection.fields.length}/{onboardingFactLimit}
              </legend>
              {available.map((name) => (
                <div key={name}>
                  <label>
                    <input
                      type="checkbox"
                      checked={selection.fields.includes(name)}
                      disabled={
                        !selection.fields.includes(name) &&
                        selection.fields.length >= onboardingFactLimit
                      }
                      onChange={(event) => {
                        const fields = event.currentTarget.checked
                          ? [...selection.fields, name].sort()
                          : selection.fields.filter((candidate) => candidate !== name);
                        setSelection({ ...selection, fields });
                        revise();
                      }}
                    />
                    {message(locale, `profile.field.${name}`)}
                  </label>
                </div>
              ))}
            </fieldset>
          )}
          <fieldset disabled={busy || operation !== undefined}>
            <legend>{message(locale, "navigator.stages")}</legend>
            <label>
              <input
                type="checkbox"
                checked={selection.includeReview}
                onChange={(event) => {
                  setSelection({ ...selection, includeReview: event.currentTarget.checked });
                  revise();
                }}
              />
              {message(locale, "profile.review.title")}
            </label>
            <label>
              <input
                type="checkbox"
                checked={selection.includeFocus}
                onChange={(event) => {
                  setSelection({ ...selection, includeFocus: event.currentTarget.checked });
                  revise();
                }}
              />
              {message(locale, "navigator.focus.title")}
            </label>
          </fieldset>
          {preview && <PreviewContext preview={preview} selection={selection} locale={locale} />}
          <p role="status">
            {utf8Size(question) > onboardingQuestionBytes
              ? message(locale, "composer.inputTooLarge", { agent: "Virgilio" })
              : notice === "uncertain"
                ? message(locale, "composer.uncertain")
                : notice === "replyActive"
                  ? message(locale, "handoff.reply_active")
                  : notice
                    ? message(locale, `onboardingGuidance.${notice}`)
                    : ""}
          </p>
        </div>
      </Dialog>
    </>
  );
}

function PreviewContext({
  preview,
  selection,
  locale,
}: {
  preview: Preview;
  selection: OnboardingSelection;
  locale: InterfaceLocale;
}) {
  const context = JSON.parse(preview.preview.context.join("")) as {
    documentLanguage: string;
    facts: unknown;
    stage: { state: ResearchStageState; latestEntry: StageReference | null };
    profile: { revision: number } | null;
    review: { sequence: number; decision?: ProfileReviewDecision } | null;
    focus: { revision: number; action?: ResearchFocusAction } | null;
  };
  const profile = decodeProfileContent(
    canonicalJson({ schemaVersion: profileSchemaVersion, fields: context.facts }),
  );
  return (
    <section>
      <h3>{message(locale, "manuscript.preview")}</h3>
      <dl className="profile-facts">
        <dt>{message(locale, "replyDetails.connection")}</dt>
        <dd>
          <bdi>
            {defaultProviderConnections.find(({ id }) => id === preview.preview.connection)
              ?.displayName ?? preview.preview.connection}
          </bdi>
        </dd>
        <dt>{message(locale, "profile.documentLanguage")}</dt>
        <dd>
          <bdi>{context.documentLanguage}</bdi>
        </dd>
        <dt>{message(locale, "workflow.thesis.onboarding.name")}</dt>
        <dd>{message(locale, stageLabels[context.stage.state])}</dd>
        {context.stage.latestEntry && context.stage.latestEntry.stageId !== "onboarding" && (
          <>
            <dt>{message(locale, "navigator.stages")}</dt>
            <dd>{message(locale, `workflow.thesis.${context.stage.latestEntry.stageId}.name`)}</dd>
          </>
        )}
        <dt>{message(locale, "profile.title")}</dt>
        <dd>
          {context.profile
            ? message(locale, "profile.savedVersion", { number: context.profile.revision })
            : message(locale, "profile.unset")}
        </dd>
        {selection.fields.map((name) => (
          <div key={name}>
            <dt>{message(locale, `profile.field.${name}`)}</dt>
            <dd>
              <SavedValue locale={locale} field={name} fact={profile?.fields[name]} />
            </dd>
          </div>
        ))}
        {context.review && (
          <>
            <dt>{message(locale, "profile.review.title")}</dt>
            <dd>
              {message(locale, "profile.savedVersion", { number: context.review.sequence })}
              {context.review.decision && (
                <> · {message(locale, `profile.review.decision.${context.review.decision}`)}</>
              )}
            </dd>
          </>
        )}
        {context.focus && (
          <>
            <dt>{message(locale, "navigator.focus.title")}</dt>
            <dd>
              {message(locale, "profile.savedVersion", { number: context.focus.revision })}
              {context.focus.action && (
                <> · {message(locale, `navigator.focus.action.${context.focus.action}`)}</>
              )}
            </dd>
          </>
        )}
      </dl>
      <p>{message(locale, "onboardingGuidance.omissions")}</p>
      {preview.entries.length > 0 && (
        <ol>
          {preview.entries.map((entry) => (
            <li key={entry.id}>
              <strong>
                {entry.author === "researcher" ? message(locale, "conversation.you") : "Virgilio"}
              </strong>
              <div
                dir="auto"
                lang={entry.language ?? ""}
                style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
              >
                {entry.content}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
