import { useId, useSyncExternalStore, type MouseEvent } from "react";
import {
  formatDate,
  formatNumber,
  message,
  type InterfaceLocale,
  type SimpleMessageKey,
} from "@ohtia/contracts";
import { ErrorSummary } from "./controls.js";
import { LucideGlyph } from "./iconography.js";
import {
  noteLength,
  noteLimits,
  notePending,
  type NoteDocument,
  type NoteField,
  type NoteNotice,
  type PrivateNotesController,
} from "./private-notes-controller.js";
import "./private-note.css";

const notices = {
  conflict: "privateNote.conflict",
  saveFailed: "privateNote.saveFailed",
  uncertain: "privateNote.uncertain",
} as const satisfies Partial<Record<NoteNotice, string>>;

function Count({
  id,
  locale,
  value,
  maximum,
}: {
  readonly id: string;
  readonly locale: InterfaceLocale;
  readonly value: string;
  readonly maximum: number;
}) {
  const count = noteLength(value);
  return (
    <span id={id} className={count > maximum ? "private-note-over" : "profile-origin"}>
      {message(locale, "privateNote.count", {
        count: formatNumber(locale, count),
        max: formatNumber(locale, maximum),
      })}
    </span>
  );
}

function SavedValue({
  locale,
  value,
  multiline,
}: {
  readonly locale: InterfaceLocale;
  readonly value: string;
  readonly multiline?: boolean;
}) {
  return (
    <div className="profile-saved-compare">
      <span className="profile-saved-label">{message(locale, "privateNote.savedValue")}</span>
      <span className={multiline ? "private-note-saved-body" : "private-note-saved-title"}>
        {value}
      </span>
    </div>
  );
}

/**
 * A pointer press on Save or Discard keeps focus in the field. Leaving the field would validate
 * it and insert its error first, moving the button away before the click lands.
 */
function keepFieldFocus(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault();
}

/** One private note in its own documents tab: plain title and text with explicit saves. */
export function PrivateNoteView({
  locale,
  controller,
  noteKey,
  subscriptionId,
}: {
  readonly locale: InterfaceLocale;
  readonly controller: PrivateNotesController;
  readonly noteKey: string;
  readonly subscriptionId: string | undefined;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const document = state.documents.find((entry) => entry.key === noteKey);
  const id = useId();
  if (!document) return null;
  const text = (key: SimpleMessageKey) => message(locale, key);
  const loaded = document.saved !== undefined;
  const pending = notePending(document);
  const locked = !subscriptionId || document.busy || !!document.intent;
  const field = (name: NoteField) => ({
    onChange: (value: string) => {
      controller.edit(noteKey, name, value);
    },
    onBlur: () => {
      controller.validate(noteKey, name);
    },
  });
  const latest = document.latest;
  const saved = document.saved;
  return (
    <article className="private-note" aria-labelledby={`${id}-heading`}>
      <header className="private-note-header">
        <h2 id={`${id}-heading`} className="profile-eyebrow">
          {text("privateNote.eyebrow")}
        </h2>
        <p className="private-note-privacy">
          <LucideGlyph name="info" size={16} />
          {text("privateNote.privacy")}
        </p>
      </header>
      {!loaded &&
        (document.readFailed ? (
          <div className="conversation-notice danger" role="alert">
            <LucideGlyph name="octagon-alert" size={16} />
            <div className="private-note-notice">
              <p>{text("privateNote.readFailed")}</p>
              <button
                type="button"
                className="primitive-button"
                disabled={!subscriptionId || document.reading}
                onClick={() => {
                  void controller.reread(noteKey);
                }}
              >
                {text("taskNotice.tryAgain")}
              </button>
            </div>
          </div>
        ) : (
          <p role="status">{text("privateNote.loading")}</p>
        ))}
      {loaded && (
        <>
          <ErrorSummary
            title={text("privateNote.invalid")}
            errors={
              document.notice === "invalid"
                ? document.invalid.map((name) => ({
                    fieldId: `${id}-${name}`,
                    message: text(
                      name === "title" ? "privateNote.titleInvalid" : "privateNote.bodyInvalid",
                    ),
                  }))
                : []
            }
            submission={document.attempts}
          />
          <div className="private-note-field primitive-field">
            <label htmlFor={`${id}-title`}>{text("privateNote.titleLabel")}</label>
            {latest && latest.revision.title !== document.title && (
              <SavedValue locale={locale} value={latest.revision.title} />
            )}
            <input
              id={`${id}-title`}
              className="private-note-title"
              value={document.title}
              readOnly={locked}
              aria-invalid={document.invalid.includes("title") || undefined}
              aria-describedby={`${id}-title-count${
                document.invalid.includes("title") ? ` ${id}-title-error` : ""
              }`}
              onChange={(event) => {
                field("title").onChange(event.currentTarget.value);
              }}
              onBlur={field("title").onBlur}
            />
            <Count
              id={`${id}-title-count`}
              locale={locale}
              value={document.title}
              maximum={noteLimits.titleCodePoints}
            />
            {document.invalid.includes("title") && (
              <span id={`${id}-title-error`} className="primitive-error">
                <LucideGlyph name="triangle-alert" size={16} /> {text("privateNote.titleInvalid")}
              </span>
            )}
          </div>
          <div className="private-note-field private-note-body-field primitive-field">
            <label htmlFor={`${id}-body`}>{text("privateNote.bodyLabel")}</label>
            {latest && latest.body !== document.body && (
              <SavedValue locale={locale} value={latest.body} multiline />
            )}
            <textarea
              id={`${id}-body`}
              className="private-note-body"
              value={document.body}
              readOnly={locked}
              aria-invalid={document.invalid.includes("body") || undefined}
              aria-describedby={`${id}-body-count${
                document.invalid.includes("body") ? ` ${id}-body-error` : ""
              }`}
              onChange={(event) => {
                field("body").onChange(event.currentTarget.value);
              }}
              onBlur={field("body").onBlur}
            />
            <Count
              id={`${id}-body-count`}
              locale={locale}
              value={document.body}
              maximum={noteLimits.bodyCodePoints}
            />
            {document.invalid.includes("body") && (
              <span id={`${id}-body-error`} className="primitive-error">
                <LucideGlyph name="triangle-alert" size={16} /> {text("privateNote.bodyInvalid")}
              </span>
            )}
          </div>
          {(document.notice === "saveFailed" ||
            document.notice === "uncertain" ||
            document.notice === "conflict") && (
            <div
              className={`conversation-notice${document.notice === "saveFailed" ? " danger" : ""}`}
              role={document.notice === "saveFailed" ? "alert" : "status"}
            >
              <LucideGlyph
                name={
                  document.notice === "saveFailed"
                    ? "octagon-alert"
                    : document.notice === "conflict"
                      ? "git-compare"
                      : "triangle-alert"
                }
                size={16}
              />
              <div className="private-note-notice">
                <p>{text(notices[document.notice])}</p>
                {document.notice === "saveFailed" && (
                  <button
                    type="button"
                    className="primitive-button"
                    disabled={!subscriptionId}
                    onClick={() => {
                      void controller.save(noteKey);
                    }}
                  >
                    {text("taskNotice.tryAgain")}
                  </button>
                )}
                {document.notice === "uncertain" && (
                  <button
                    type="button"
                    className="primitive-button"
                    disabled={!subscriptionId || document.busy}
                    onClick={() => {
                      void controller.reconcile(noteKey, true);
                    }}
                  >
                    {text("privateNote.check")}
                  </button>
                )}
                {document.notice === "conflict" && (
                  <button
                    type="button"
                    className="primitive-button"
                    disabled={!subscriptionId || document.reading}
                    onClick={() => {
                      void controller.loadLatest(noteKey);
                    }}
                  >
                    {text("privateNote.loadLatest")}
                  </button>
                )}
              </div>
            </div>
          )}
          <div className="private-note-bar">
            <SaveState locale={locale} document={document} pending={pending} />
            {saved && (
              <p className="profile-origin">
                {message(locale, "privateNote.revisionMeta", {
                  number: formatNumber(locale, saved.revision.sequence),
                  date: formatDate(locale, new Date(saved.revision.savedAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </p>
            )}
            {pending && !document.intent && (
              <div className="private-note-actions">
                <button
                  type="button"
                  className="primitive-button primitive-primary"
                  aria-disabled={
                    !subscriptionId || document.busy || document.reading || document.conflict
                  }
                  aria-busy={document.busy || undefined}
                  onMouseDown={keepFieldFocus}
                  onClick={() => {
                    void controller.save(noteKey);
                  }}
                >
                  {text("privateNote.save")}
                </button>
                <button
                  type="button"
                  className="primitive-button"
                  disabled={document.busy || document.reading}
                  onMouseDown={keepFieldFocus}
                  onClick={() => {
                    controller.discard(noteKey);
                  }}
                >
                  {text("privateNote.discard")}
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </article>
  );
}

function SaveState({
  locale,
  document,
  pending,
}: {
  readonly locale: InterfaceLocale;
  readonly document: NoteDocument;
  readonly pending: boolean;
}) {
  const saved = document.saved;
  // Only the confirmed save is announced; editing changes the visible state silently.
  if (document.busy)
    return (
      <p className="private-note-state">
        <LucideGlyph name="circle-dashed" size={16} />
        {message(locale, "privateNote.saving")}
      </p>
    );
  if (pending)
    return (
      <p className="private-note-state private-note-unsaved">
        <LucideGlyph name="circle-dashed" size={16} />
        {message(locale, "privateNote.unsaved")}
      </p>
    );
  return (
    <p className="private-note-state" role="status" aria-atomic="true">
      {saved ? (
        <>
          <LucideGlyph name="check" size={16} />
          {message(locale, "privateNote.savedRevision", {
            number: formatNumber(locale, saved.revision.sequence),
          })}
        </>
      ) : (
        message(locale, "privateNote.notSaved")
      )}
    </p>
  );
}
