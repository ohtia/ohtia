import { useId, useRef, useSyncExternalStore, type RefObject } from "react";
import {
  message,
  projectTitleError,
  type FoundationPort,
  type InterfaceLocale,
  type ResearchInputs,
} from "@ohtia/contracts";
import { Dialog } from "./layers.js";

type Scope = Pick<ResearchInputs["manuscript.create"], "projectId" | "subscriptionId">;
type CreationPort = Pick<FoundationPort, "createManuscript" | "readManuscriptReceipt">;
export type CreationNotice = "invalid" | "failed" | "uncertain" | "notCreated";

/** One project's pending creation: the typed name and, while unconfirmed, the name it sent. */
export interface CreationDraft {
  readonly projectId: string;
  readonly name: string;
  readonly sent: string | undefined;
  readonly busy: boolean;
  readonly notice: CreationNotice | undefined;
}

const uncertainCodes = [
  "uncertain",
  "invalid_service_result",
  "stale_generation",
  "service_unavailable",
  "cancelled",
  "timeout",
  "disposed",
];

const noticeKeys = {
  invalid: "manuscript.createInvalid",
  failed: "manuscript.createFailed",
  uncertain: "manuscript.createUncertain",
  notCreated: "manuscript.createNotCreated",
} as const;

/** The stable per-project creation identity: a lost acknowledgement replays the same operation. */
export function creationOperation(projectId: string) {
  return `primary-manuscript-${projectId}`;
}

/**
 * Whether a confirmed creation opens its manuscript. Only its own project may open it: during the
 * visit that submitted it, or when a dialog reopened in the current visit waits on it. `waiting`
 * says that this result consumes that dialog's wait; another project's result never does.
 */
export function createdOpening(
  result: { readonly projectId: string; readonly visit: number },
  current: {
    readonly projectId: string | undefined;
    readonly visit: number;
    readonly dialogVisit: number | undefined;
  },
) {
  const live = current.projectId === result.projectId;
  const waiting = live && current.dialogVisit === current.visit;
  return { waiting, opens: live && (current.visit === result.visit || waiting) };
}

/** The submitted workspace label: trimmed, then held to the project-setup bounds. */
export function creationLabel(name: string) {
  const label = name.trim();
  return projectTitleError(label) ? undefined : label;
}

/** A new manuscript's suggested name: the project's title when it is a valid label, else the fallback. */
export function defaultManuscriptName(projectTitle: string | undefined, fallback: string) {
  // A single-line input strips CR and LF. Keep word boundaries in the suggested label.
  const singleLine = projectTitle?.replace(/\r\n|[\r\n]/g, " ");
  return (singleLine === undefined ? undefined : creationLabel(singleLine)) ?? fallback;
}

/**
 * Creates a project's one manuscript under its stable identity. Names are kept per project, so a
 * rejected or unconfirmed creation keeps the typed name. While a creation is unconfirmed, the name
 * stays locked: only a receipt that shows nothing was created lets it change. A receipt under the
 * stable identity for another name means the one manuscript already exists.
 */
export class ManuscriptCreation {
  private readonly drafts = new Map<string, CreationDraft>();
  /** Projects whose stored name is still the untouched suggestion. */
  private readonly suggested = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  constructor(
    private readonly port: CreationPort,
    private readonly defaultName: (projectId: string) => string,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = () => this.version;

  draft(projectId: string): CreationDraft {
    return (
      this.drafts.get(projectId) ?? {
        projectId,
        name: this.defaultName(projectId),
        sent: undefined,
        busy: false,
        notice: undefined,
      }
    );
  }

  /**
   * Fix the name a dialog opens with, so the name shown is the name sent. An untouched suggestion
   * is taken again from the current default each time a dialog opens; a typed name or a pending
   * creation is kept.
   */
  begin(projectId: string) {
    const kept = this.drafts.get(projectId);
    if (kept && !(this.suggested.has(projectId) && !kept.busy && kept.sent === undefined)) return;
    this.suggested.add(projectId);
    this.update(projectId, { name: this.defaultName(projectId), notice: undefined });
  }

  edit(projectId: string, name: string) {
    const draft = this.draft(projectId);
    if (draft.busy || draft.sent !== undefined) return;
    this.suggested.delete(projectId);
    this.update(projectId, { name, notice: undefined });
  }

  /** Forget a project's creation once its manuscript exists. */
  settle(projectId: string) {
    this.suggested.delete(projectId);
    if (!this.drafts.delete(projectId)) return;
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  /** Create, or check an unconfirmed creation. Resolves true when the manuscript exists. */
  async submit(scope: Scope): Promise<boolean> {
    const draft = this.draft(scope.projectId);
    if (draft.busy) return false;
    if (draft.sent !== undefined) return this.check(scope, draft.sent);
    const title = creationLabel(draft.name);
    if (title === undefined) {
      this.update(scope.projectId, { notice: "invalid" });
      return false;
    }
    this.update(scope.projectId, { busy: true, notice: undefined });
    let outcome;
    try {
      outcome = await this.port.createManuscript(creationOperation(scope.projectId), {
        ...scope,
        title,
      }).result;
    } catch {
      return this.unconfirmed(scope, title);
    }
    // A conflicting receipt under the stable identity means the project's manuscript already exists.
    if (outcome.ok || outcome.error.code === "operation_conflict")
      return this.created(scope.projectId);
    if (uncertainCodes.includes(outcome.error.code)) return this.unconfirmed(scope, title);
    this.update(scope.projectId, {
      busy: false,
      notice: outcome.error.code === "name_invalid" ? "invalid" : "failed",
    });
    return false;
  }

  private async unconfirmed(scope: Scope, title: string) {
    this.update(scope.projectId, { busy: false, sent: title, notice: "uncertain" });
    return this.check(scope, title);
  }

  private async check(scope: Scope, title: string): Promise<boolean> {
    this.update(scope.projectId, { busy: true });
    let receipt;
    try {
      receipt = await this.port.readManuscriptReceipt({
        ...scope,
        operationId: creationOperation(scope.projectId),
        intent: { kind: "create", title },
      }).result;
    } catch {
      this.update(scope.projectId, { busy: false, notice: "uncertain" });
      return false;
    }
    if (receipt.ok && receipt.value.receipt) return this.created(scope.projectId);
    if (receipt.ok) {
      this.update(scope.projectId, { busy: false, sent: undefined, notice: "notCreated" });
      return false;
    }
    if (receipt.error.code === "operation_conflict") return this.created(scope.projectId);
    if (["record_not_found", "project_in_setup"].includes(receipt.error.code))
      this.update(scope.projectId, { busy: false, sent: undefined, notice: "failed" });
    else this.update(scope.projectId, { busy: false, notice: "uncertain" });
    return false;
  }

  private created(projectId: string) {
    this.settle(projectId);
    return true;
  }

  private update(projectId: string, change: Partial<Omit<CreationDraft, "projectId">>) {
    this.drafts.set(projectId, { ...this.draft(projectId), ...change });
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

export function ManuscriptCreateDialog({
  creation,
  projectId,
  language,
  locale,
  onClose,
  onSubmit,
  returnFocusRef,
}: {
  creation: ManuscriptCreation;
  projectId: string | undefined;
  language: string | null | undefined;
  locale: InterfaceLocale;
  onClose: () => void;
  onSubmit: () => void;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  useSyncExternalStore(creation.subscribe, creation.snapshot);
  const field = useId();
  const notice = useId();
  const composition = useRef<"idle" | "active" | "ended">("idle");
  const confirming = useRef(false);
  const draft = projectId ? creation.draft(projectId) : undefined;
  const locked = !!draft && (draft.busy || draft.sent !== undefined);
  const action = draft?.sent !== undefined ? "workspace.check" : "manuscript.createConfirm";
  return (
    <Dialog
      open={draft !== undefined}
      title={message(locale, "manuscript.create")}
      closeLabel={message(locale, "manuscript.createCancel")}
      closePlacement="footer"
      closeDisabled={draft?.busy ?? false}
      initialFocus="safe"
      onClose={onClose}
      returnFocusRef={returnFocusRef}
      className="manuscript-create"
      footer={
        <button
          type="button"
          className="primitive-button primitive-primary"
          aria-disabled={draft?.busy ?? false}
          onClick={() => {
            if (!draft?.busy) onSubmit();
          }}
        >
          {message(locale, action)}
        </button>
      }
    >
      {draft && (
        <form
          className="primitive-field manuscript-create-form"
          aria-busy={draft.busy || undefined}
          onSubmit={(event) => {
            event.preventDefault();
          }}
        >
          <label htmlFor={field}>{message(locale, "manuscript.name")}</label>
          <input
            key={draft.projectId}
            required
            data-safe
            id={field}
            dir="auto"
            lang={language ?? locale}
            value={draft.name}
            readOnly={locked}
            aria-invalid={draft.notice === "invalid" || undefined}
            aria-describedby={draft.notice ? notice : undefined}
            onFocus={(event) => {
              event.currentTarget.select();
            }}
            onChange={(event) => {
              creation.edit(draft.projectId, event.currentTarget.value);
            }}
            onCompositionStart={() => {
              composition.current = "active";
              confirming.current = false;
            }}
            onCompositionEnd={() => {
              composition.current = "ended";
            }}
            onBlur={() => {
              composition.current = "idle";
              confirming.current = false;
            }}
            onKeyUp={() => {
              if (composition.current === "ended") composition.current = "idle";
              confirming.current = false;
            }}
            onKeyDown={(event) => {
              const phase = composition.current;
              if (
                phase === "active" ||
                event.nativeEvent.isComposing ||
                // eslint-disable-next-line @typescript-eslint/no-deprecated -- IME confirmation can report 229.
                event.keyCode === 229
              ) {
                if (event.key === "Enter" || event.code === "Enter") confirming.current = true;
                return;
              }
              if (phase === "ended") composition.current = "idle";
              if (event.key !== "Enter") return;
              event.preventDefault();
              // IBus can send the keydown after compositionend. Process and Enter may share a keyup.
              if (phase === "ended" || confirming.current || event.repeat || draft.busy) return;
              onSubmit();
            }}
          />
          {draft.notice && (
            <p id={notice} role="status">
              {message(locale, noticeKeys[draft.notice])}
            </p>
          )}
        </form>
      )}
    </Dialog>
  );
}
