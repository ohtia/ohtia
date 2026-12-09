import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from "react";
import {
  failure,
  message,
  utf8Size,
  type ManuscriptIntent,
  type ManuscriptWriteResult,
  type CanonicalManuscript,
  type FoundationPort,
  type InterfaceLocale,
  type ManuscriptPage,
  type ManuscriptRevision,
  type ManuscriptSaveReason,
  type ManuscriptSummary,
  type Outcome,
  type PortCall,
  type ResearchInputs,
} from "@ohtia/contracts";
import { parseManuscript, serializeManuscript } from "@ohtia/domain";
import { LucideGlyph } from "./iconography.js";
import {
  manuscriptBlocks,
  manuscriptHeadingType,
  mountManuscriptEditor,
  type ManuscriptEditor,
} from "./manuscript-editor.js";
import { ManuscriptBreadcrumbs } from "./manuscript-breadcrumbs.js";
import type { ManuscriptOutline } from "./manuscript-outline.js";
import { stagedCommand } from "./staged-command.js";
import type { ProjectCollections } from "./project-controller.js";

type Scope = Pick<ResearchInputs["manuscript.read"], "projectId" | "subscriptionId">;
type ManuscriptPort = Pick<
  FoundationPort,
  "listManuscripts" | "readManuscript" | "readManuscriptPart"
>;
type Status = "loading" | "ready" | "failed" | "unavailable";
export interface ManuscriptContent {
  readonly revision: ManuscriptRevision;
  readonly document: CanonicalManuscript;
}

interface ProjectOwner {
  readonly projectId: string;
}
interface ProjectAccess {
  readonly project: ProjectOwner;
}
interface CollectionState {
  readonly owner: ProjectOwner;
  readonly scope: Scope;
  readonly status: Status;
  readonly listed:
    | {
        readonly access: ProjectAccess;
        readonly scope: Scope;
        readonly rows: readonly ManuscriptSummary[];
      }
    | undefined;
}
const noCollection = () => undefined;
const noSubscription = () => () => {};
const emptyRows: readonly ManuscriptSummary[] = [];

async function currentResult<T>(call: PortCall<T>, signal: AbortSignal) {
  const cancel = () => {
    call.cancel();
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await call.result;
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function failureStatus(code: string): "failed" | "unavailable" {
  return ["disposed", "service_unavailable", "record_not_found", "project_in_setup"].includes(code)
    ? "unavailable"
    : "failed";
}

export function useManuscripts(
  port: ManuscriptPort | undefined,
  collections: ProjectCollections | undefined,
  projectId: string | undefined,
  enabled: boolean,
  confirmed: boolean,
) {
  const current = useSyncExternalStore(
    collections?.subscribe ?? noSubscription,
    collections?.snapshot ?? noCollection,
  );
  const subscriptionId =
    current?.scope.projectId === projectId ? current?.subscriptionId : undefined;
  const project = useMemo(() => (port && projectId ? { projectId } : undefined), [port, projectId]);
  const access = useMemo(
    () => (enabled && confirmed && project ? { project } : undefined),
    [confirmed, enabled, project],
  );
  const scope = useMemo(
    () => (access && subscriptionId ? { ...access.project, subscriptionId } : undefined),
    [access, subscriptionId],
  );
  const [state, setState] = useState<CollectionState>();
  const [attempt, setAttempt] = useState(0);
  const retry = () => {
    setAttempt((previous) => previous + 1);
  };

  useEffect(() => {
    if (!access || !scope || !port || !collections) return;
    let request: AbortController | undefined;
    async function load(
      owner: ProjectCollections,
      source: ManuscriptPort,
      active: Scope,
      selectedAccess: ProjectAccess,
    ) {
      const selectedProject = selectedAccess.project;
      request?.abort();
      const { signal } = (request = new AbortController());
      const ownsScope = () =>
        !signal.aborted &&
        owner.snapshot().scope.projectId === active.projectId &&
        owner.snapshot().subscriptionId === active.subscriptionId;

      setState((previous) => ({
        owner: selectedProject,
        scope: active,
        status: "loading",
        listed: previous?.owner === selectedProject ? previous.listed : undefined,
      }));
      try {
        const rows: ManuscriptSummary[] = [];
        let after: string | null = null;
        do {
          const page: Outcome<ManuscriptPage> = await currentResult(
            source.listManuscripts({ ...active, after }),
            signal,
          );
          if (!ownsScope()) return;
          if (!page.ok) {
            setState((previous) => ({
              owner: selectedProject,
              scope: active,
              status: failureStatus(page.error.code),
              listed: previous?.owner === selectedProject ? previous.listed : undefined,
            }));
            return;
          }
          rows.push(...page.value.manuscripts);
          after = page.value.next;
        } while (after !== null);
        setState({
          owner: selectedProject,
          scope: active,
          status: "ready",
          listed: { access: selectedAccess, scope: active, rows },
        });
      } catch {
        if (ownsScope())
          setState((previous) => ({
            owner: selectedProject,
            scope: active,
            status: "failed",
            listed: previous?.owner === selectedProject ? previous.listed : undefined,
          }));
      }
    }

    const refresh = () => {
      if (collections.snapshot().subscriptionId === scope.subscriptionId)
        void load(collections, port, scope, access);
    };
    const stop = collections.observeManuscripts(scope.projectId, refresh);
    refresh();
    return () => {
      stop();
      request?.abort();
    };
  }, [access, attempt, collections, port, scope]);

  const admitted = state?.owner === project ? state : undefined;
  const status =
    (admitted?.scope === scope ? admitted?.status : undefined) ??
    (scope || (access && (current?.status === "loading" || current?.status === "ready"))
      ? "loading"
      : "unavailable");
  // Keep mounted tabs from this project while its storage authority is being reestablished.
  const listed = admitted?.listed;
  const verifiedScope = listed?.scope === scope ? scope : undefined;
  const canPresent = access !== undefined && listed?.access === access;
  return { scope, verifiedScope, canPresent, status, rows: listed?.rows ?? emptyRows, retry };
}

async function readContent(
  port: ManuscriptPort,
  scope: Scope,
  draftId: string,
  signal: AbortSignal,
): Promise<
  { readonly content: ManuscriptContent } | { readonly status: "failed" | "unavailable" }
> {
  const result = await currentResult(
    port.readManuscript({ ...scope, draftId, revisionId: null }),
    signal,
  );
  if (!result.ok) return { status: failureStatus(result.error.code) };
  const { revision, markdown } = result.value;
  let text = "";
  if (typeof markdown === "string") text = markdown;
  else {
    for (let index = 1; index <= markdown.parts; index++) {
      const part = await currentResult(
        port.readManuscriptPart({ ...scope, draftId, revisionId: revision.revisionId, index }),
        signal,
      );
      if (!part.ok) return { status: failureStatus(part.error.code) };
      text += part.value.text;
    }
  }
  const bytes = utf8Size(text);
  const hash = await manuscriptHash(text);
  if (hash !== revision.contentSha256 || (typeof markdown !== "string" && bytes !== markdown.bytes))
    return { status: "failed" };
  const document = parseManuscript(text, { draftId });
  return document.ok ? { content: { revision, document: document.value } } : { status: "failed" };
}

export type ManuscriptJump = { readonly draftId: string; readonly headingId?: string };
type SaveIntent = Extract<ManuscriptIntent, { kind: "save" }>;
interface SaveRequest {
  readonly operationId: string;
  readonly intent: SaveIntent;
  readonly text: string;
  readonly receiptRefused?: true;
}

export interface ManuscriptWork {
  readonly base: ManuscriptContent;
  readonly document: CanonicalManuscript;
  readonly request?: SaveRequest;
  readonly retryManually?: true;
}

/** Window-owned draft state shared with any view remounted for that document. */
export class ManuscriptDrafts {
  private readonly drafts = new Map<string, ManuscriptWork>();
  private readonly listeners = new Set<() => void>();
  private readonly saving = new Set<string>();

  get(draftId: string) {
    return this.drafts.get(draftId);
  }

  get pending() {
    return this.drafts.size > 0;
  }

  private entries(projectId?: string) {
    return [...this.drafts].filter(
      ([, work]) => projectId === undefined || work.base.revision.projectId === projectId,
    );
  }

  count(projectId?: string) {
    return projectId === undefined ? this.drafts.size : this.entries(projectId).length;
  }

  get canDiscard() {
    return this.canDiscardFor();
  }

  canDiscardFor(projectId?: string) {
    return this.entries(projectId).every(
      ([id, work]) => (!work.request || work.request.receiptRefused) && !this.saving.has(id),
    );
  }

  discard(projectId?: string) {
    if (!this.canDiscardFor(projectId)) return;
    for (const [id] of this.entries(projectId)) this.drafts.delete(id);
    for (const listener of this.listeners) listener();
  }

  isSaving(draftId: string) {
    return this.saving.has(draftId);
  }

  startSave(draftId: string) {
    if (this.isSaving(draftId)) return false;
    this.saving.add(draftId);
    for (const listener of this.listeners) listener();
    return true;
  }

  finishSave(draftId: string) {
    this.saving.delete(draftId);
    for (const listener of this.listeners) listener();
  }

  set(draftId: string, work: ManuscriptWork | undefined) {
    if (work) this.drafts.set(draftId, work);
    else this.drafts.delete(draftId);
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

async function manuscriptHash(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const autosaveIdleMs = 1_000;
const needsManuscriptReceipt = (code: string, reason: ManuscriptSaveReason) =>
  (code === "cancelled" && reason === "autosave") ||
  [
    "uncertain",
    "timeout",
    "duplicate_request",
    "disposed",
    "service_unavailable",
    "invalid_service_result",
  ].includes(code);

async function submitManuscript(
  port: FoundationPort,
  scope: Scope,
  request: SaveRequest,
  reconcile: boolean,
  isCurrent: () => boolean,
  maySend?: () => boolean,
): Promise<Outcome<ManuscriptWriteResult>> {
  const { operationId, intent, text } = request;
  if (reconcile) {
    const receipt = await port.readManuscriptReceipt({ ...scope, operationId, intent }).result;
    if (!receipt.ok) {
      // A definitive receipt refusal allows explicit discard while retaining the operation identity.
      const definite = [
        "operation_conflict",
        "record_not_found",
        "project_in_setup",
        "invalid_message",
        "unsupported_version",
        "policy_mismatch",
        "unauthorized",
      ].includes(receipt.error.code);
      return definite ? receipt : failure("uncertain");
    }
    if (receipt.value.receipt) return { ok: true, value: receipt.value.receipt };
  }
  if (!isCurrent()) return failure("uncertain");
  const { draftId, expectedRevisionId, saveReason } = intent;
  return stagedCommand(
    { sendTextPart: (id, part) => port.stageManuscriptPart(id, { ...scope, ...part }) },
    operationId,
    text,
    (markdown) =>
      port.saveManuscript(operationId, {
        ...scope,
        draftId,
        expectedRevisionId,
        saveReason,
        markdown,
      }),
    maySend,
  );
}

interface ViewState {
  readonly status: Status;
  readonly content?: ManuscriptContent | undefined;
}

export function ManuscriptView({
  locale,
  scope,
  waitingForCollection,
  canPresent,
  port,
  manuscript,
  visible,
  onCommit,
  onOutline,
  jump,
  drafts,
  onWriting,
  onSaveForClose,
  locked = false,
  autosavePaused = false,
}: {
  readonly locale: InterfaceLocale;
  readonly scope: Scope | undefined;
  readonly waitingForCollection: boolean;
  readonly canPresent: boolean;
  readonly port: FoundationPort;
  readonly manuscript: ManuscriptSummary;
  readonly visible: boolean;
  readonly onCommit: (revision: ManuscriptRevision | null) => void;
  readonly onOutline: (
    draftId: string,
    headings: ManuscriptOutline,
    activeHeading: string | undefined,
    language: string | undefined,
  ) => void;
  readonly jump: ManuscriptJump | undefined;
  readonly drafts: ManuscriptDrafts;
  readonly onWriting: (writing: boolean) => void;
  readonly onSaveForClose: (save: (() => Promise<boolean>) | undefined) => void;
  /** An ordinary quit is stopping services; editing and saving wait. */
  readonly locked?: boolean;
  readonly autosavePaused?: boolean;
}) {
  const [state, setState] = useState<ViewState>();
  const [attempt, setAttempt] = useState(0);
  const { draftId, currentRevisionId } = manuscript;
  const { content } = state ?? {};
  const status = scope
    ? (state?.status ?? "loading")
    : canPresent && content
      ? "ready"
      : waitingForCollection
        ? "loading"
        : "unavailable";

  useEffect(() => {
    if (!scope) return;
    const request = new AbortController();
    const { signal } = request;
    // A just-saved revision is already shown; refresh it quietly instead of announcing loading.
    setState((previous) =>
      previous?.content?.revision.draftId === draftId &&
      previous.content.revision.revisionId === currentRevisionId &&
      previous.status === "ready"
        ? previous
        : { ...previous, status: "loading" },
    );
    void readContent(port, scope, draftId, signal)
      .then((result) => {
        if (signal.aborted) return;
        if ("content" in result) setState({ status: "ready", content: result.content });
        else setState((previous) => ({ ...previous, status: result.status }));
      })
      .catch(() => {
        if (!signal.aborted) setState((previous) => ({ ...previous, status: "failed" }));
      });
    return () => {
      request.abort();
    };
  }, [attempt, draftId, currentRevisionId, port, scope]);

  return (
    <>
      <div className="workspace-manuscript-status" role="status">
        {status === "loading" && message(locale, "project.loading")}
        {status === "failed" && message(locale, "manuscript.readFailed")}
        {status === "unavailable" && message(locale, "manuscript.unavailable")}
      </div>
      {scope && (status === "failed" || status === "unavailable") && (
        <button
          type="button"
          className="primitive-button workspace-manuscript-retry"
          onClick={() => {
            setAttempt((previous) => previous + 1);
          }}
        >
          {message(locale, "taskNotice.tryAgain")}
        </button>
      )}
      {content && (
        <CommittedManuscript
          content={content}
          label={manuscript.title}
          locale={locale}
          visible={visible && canPresent}
          blocked={!canPresent}
          {...{ onCommit, onOutline, jump, drafts, port, scope, onWriting, onSaveForClose, locked }}
          autosavePaused={autosavePaused}
          onSaved={(next) => {
            setState((previous) =>
              previous?.content?.revision.revisionId === next.revision.parentRevisionId
                ? { status: "ready", content: next }
                : previous,
            );
          }}
        />
      )}
    </>
  );
}

function manuscriptViewport(content: HTMLDivElement | null) {
  // Short windows scroll the full tab so the controls and text share the available height.
  return content && getComputedStyle(content).overflowY === "visible"
    ? content.closest<HTMLElement>(".workspace-document-tabs")
    : content;
}

function CommittedManuscript({
  content,
  label,
  locale,
  visible,
  blocked,
  onCommit,
  onOutline,
  jump,
  drafts,
  port,
  scope,
  onWriting,
  onSaveForClose,
  onSaved,
  locked,
  autosavePaused,
}: {
  readonly content: ManuscriptContent;
  readonly label: string;
  readonly locale: InterfaceLocale;
  readonly visible: boolean;
  readonly blocked: boolean;
  readonly onCommit: (revision: ManuscriptRevision | null) => void;
  readonly onOutline: (
    draftId: string,
    headings: ManuscriptOutline,
    activeHeading: string | undefined,
    language: string | undefined,
  ) => void;
  readonly jump: ManuscriptJump | undefined;
  readonly drafts: ManuscriptDrafts;
  readonly port: FoundationPort;
  readonly scope: Scope | undefined;
  readonly onWriting: (writing: boolean) => void;
  readonly onSaveForClose: (save: (() => Promise<boolean>) | undefined) => void;
  readonly onSaved: (content: ManuscriptContent) => void;
  readonly locked: boolean;
  readonly autosavePaused: boolean;
}) {
  const { revision } = content;
  const { draftId } = revision;
  const [editing, setEditing] = useState(false);
  const [readingHeading, setReadingHeading] = useState<string>();
  const [editingHeading, setEditingHeading] = useState<string>();
  const readingJump = useRef<{ viewport: HTMLElement; top: number } | undefined>(undefined);
  const work = useSyncExternalStore(drafts.subscribe, () => drafts.get(draftId));
  const saving = useSyncExternalStore(drafts.subscribe, () => drafts.isSaving(draftId));
  const liveScope = useRef<Scope | undefined>(undefined);
  useLayoutEffect(() => {
    liveScope.current = scope;
    return () => {
      liveScope.current = undefined;
    };
  }, [scope]);
  const autosaveScope = visible && !blocked && !locked && !autosavePaused ? scope : undefined;
  const liveAutosave = useRef<Scope | undefined>(undefined);
  const idle = useRef<{ scope: Scope; deadline: number } | undefined>(undefined);
  const [composing, setComposing] = useState(false);
  const composingNow = useRef(false);
  const compositionQuietUntil = useRef(0);
  useLayoutEffect(() => {
    liveAutosave.current = autosaveScope;
    return () => {
      liveAutosave.current = undefined;
    };
  }, [autosaveScope]);
  const [pasteRefused, setPasteRefused] = useState(false);
  const [feedback, setFeedback] = useState<
    "invalid" | "failed" | "uncertain" | "conflict" | "saved"
  >();
  const editorHost = useRef<HTMLDivElement>(null);
  const modeButton = useRef<HTMLButtonElement>(null);
  const editor = useRef<ManuscriptEditor>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  const restore = useRef<{ id?: string | undefined; offset: number } | undefined>(undefined);
  const requested = useRef<ManuscriptJump | undefined>(undefined);
  const document = work?.document ?? content.document;
  const sections = document.sections ?? emptySections;
  const activeHeading = editing ? editingHeading : readingHeading;
  const blocks = useMemo(() => manuscriptBlocks(document), [document]);
  const current = useRef(content);
  const editorBase = useRef(content);
  const known = useRef(new Set<string>());
  useLayoutEffect(() => {
    current.current = content;
    for (const block of manuscriptBlocks(content.document)) known.current.add(block.id);
  }, [content]);
  const retired = useCallback(() => {
    const base = drafts.get(draftId)?.base ?? current.current;
    const kept = new Set(manuscriptBlocks(base.document).map((block) => block.id));
    return new Set([...known.current].filter((id) => !kept.has(id)));
  }, [draftId, drafts]);

  function change(next: ManuscriptWork | undefined) {
    drafts.set(draftId, next);
  }

  function mount() {
    if (!editorHost.current || editor.current) return;
    const pending = drafts.get(draftId);
    editorBase.current = pending?.base ?? current.current;
    editor.current = mountManuscriptEditor(
      editorHost.current,
      pending?.document ?? editorBase.current.document,
      label,
      (next, text, edited) => {
        setPasteRefused(false);
        const origin = liveScope.current;
        if (edited)
          idle.current = origin
            ? { scope: origin, deadline: performance.now() + autosaveIdleMs }
            : undefined;
        const pending = drafts.get(draftId);
        const base = pending?.base ?? editorBase.current;
        const saved = serializeManuscript(base.document, { draftId });
        // Text identical to its base is not pending work, e.g. after typing and deleting it again.
        // A save being prepared keeps its work so the newest text survives the save.
        if (
          !pending?.request &&
          !drafts.isSaving(draftId) &&
          text.ok &&
          saved.ok &&
          text.value === saved.value
        ) {
          change(undefined);
          setFeedback(undefined);
          return;
        }
        change({
          ...pending,
          base,
          document: next,
        });
        setFeedback((previous) =>
          previous === "saved" || previous === "invalid" ? undefined : previous,
        );
      },
      setEditingHeading,
      retired,
      {
        language: current.current.revision.language,
        onCompositionChange: (active) => {
          composingNow.current = active;
          if (!active) {
            compositionQuietUntil.current = performance.now() + autosaveIdleMs;
            if (idle.current && idle.current.scope === liveScope.current)
              idle.current = {
                scope: idle.current.scope,
                deadline: compositionQuietUntil.current,
              };
          }
          setComposing(active);
        },
        onPasteRefused: () => {
          setPasteRefused(true);
        },
      },
    );
    editor.current.refreshIdentities();
    editor.current.setEditable(!locked);
  }
  const lockFocus = useRef<HTMLElement | null>(null);
  const wasLocked = useRef(locked);
  const section = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const active = globalThis.document.activeElement;
    const locking = locked && !wasLocked.current;
    const released = wasLocked.current && !locked;
    wasLocked.current = locked;
    // Remember focus inside the view before the lock disables it; return there once editing resumes.
    if (locking)
      lockFocus.current =
        active instanceof HTMLElement && section.current?.contains(active) ? active : null;
    editor.current?.setEditable(!locked);
    if (!released) return;
    const target = lockFocus.current;
    lockFocus.current = null;
    const current = globalThis.document.activeElement;
    if (!target?.isConnected || (current && current !== globalThis.document.body)) return;
    if (editorHost.current?.contains(target)) editor.current?.focus();
    else target.focus();
  }, [locked]);

  useLayoutEffect(() => {
    if (visible) onCommit(revision);
  }, [onCommit, revision, visible]);
  useLayoutEffect(() => {
    if (!visible) return;
    return () => {
      onCommit(null);
    };
  }, [onCommit, visible]);

  useLayoutEffect(() => {
    onOutline(
      draftId,
      blocked ? emptySections : sections,
      blocked ? undefined : activeHeading,
      revision.language ?? undefined,
    );
  }, [activeHeading, blocked, draftId, onOutline, revision.language, sections]);
  useLayoutEffect(() => {
    onWriting(editing && visible);
    return () => {
      onWriting(false);
    };
  }, [editing, onWriting, visible]);
  useLayoutEffect(
    () => () => {
      editor.current?.destroy();
      editor.current = null;
    },
    [],
  );
  useLayoutEffect(() => {
    if (work || composing || !editor.current) return;
    const adoptContent = () => {
      if (!composingNow.current && !drafts.get(draftId) && editor.current) {
        editor.current.replace(content.document);
        editorBase.current = content;
      }
    };
    // Let native commit input reach the buffer before adopting a refreshed clean revision.
    const waiting = compositionQuietUntil.current - performance.now();
    if (waiting <= 0) adoptContent();
    else {
      const timer = setTimeout(adoptContent, Math.ceil(waiting));
      return () => {
        clearTimeout(timer);
      };
    }
  }, [composing, content, draftId, drafts, work]);
  const hadWork = useRef(!!work);
  useLayoutEffect(() => {
    const removed = hadWork.current && !work;
    hadWork.current = !!work;
    // Save and Discard disappear with the pending work; keep keyboard focus in the toolbar.
    const active = globalThis.document.activeElement;
    if (removed && visible && (!active || active === globalThis.document.body))
      modeButton.current?.focus();
  }, [visible, work]);

  function anchor() {
    const container = manuscriptViewport(scroll.current);
    const surface = editing ? editorHost.current : article.current;
    if (!container || !surface) return { offset: 0 };
    const top = container.getBoundingClientRect().top;
    const blocks = [...surface.querySelectorAll<HTMLElement>("[data-manuscript-block]")];
    const block = blocks.find((element) => element.getBoundingClientRect().bottom > top);
    return block
      ? { id: block.dataset.manuscriptBlock, offset: top - block.getBoundingClientRect().top }
      : { offset: 0 };
  }

  const followReading = useCallback(
    (event: { readonly target: EventTarget | null }) => {
      const viewport = manuscriptViewport(scroll.current);
      if (!viewport || event.target !== viewport || !article.current || editing) return;
      if (
        readingJump.current?.viewport === viewport &&
        readingJump.current.top === viewport.scrollTop
      )
        return;
      readingJump.current = undefined;
      const top = viewport.getBoundingClientRect().top + 1;
      const heading = Array.from(
        article.current.querySelectorAll<HTMLElement>(".manuscript-heading"),
      ).findLast((element) => element.getBoundingClientRect().top <= top);
      setReadingHeading(heading?.dataset.manuscriptBlock);
    },
    [editing],
  );

  useLayoutEffect(() => {
    const tabs = scroll.current?.closest(".workspace-document-tabs");
    tabs?.addEventListener("scroll", followReading);
    return () => tabs?.removeEventListener("scroll", followReading);
  }, [followReading]);

  function goToBlock(id: string | undefined, offset: number, focusHeading: boolean) {
    const viewport = manuscriptViewport(scroll.current);
    if (!viewport) return false;
    const surface = editing ? editorHost.current : article.current;
    const element = id
      ? Array.from(surface?.querySelectorAll<HTMLElement>("[data-manuscript-block]") ?? []).find(
          (block) => block.dataset.manuscriptBlock === id,
        )
      : undefined;
    if (id && !element && focusHeading) return false;
    if (editing) {
      if (id && element) editor.current?.jump(id);
      else editor.current?.focus();
    }
    viewport.scrollTop = element
      ? viewport.scrollTop +
        element.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top +
        offset
      : 0;
    if (!editing) {
      readingJump.current = { viewport, top: viewport.scrollTop };
      const index = blocks.findIndex((block) => block.id === id);
      let heading: string | undefined;
      for (let position = index; position >= 0; position--) {
        const block = blocks[position];
        if (block && "level" in block) {
          heading = block.id;
          break;
        }
      }
      setReadingHeading(heading);
      // A jump without a heading, such as opening a new manuscript, focuses the document surface.
      if (focusHeading) (element ?? article.current)?.focus({ preventScroll: true });
    }
    return true;
  }

  useLayoutEffect(() => {
    if (!visible || !scroll.current) return;
    if (editing) mount();
    const previous = restore.current;
    const pendingJump = jump?.draftId === draftId && requested.current !== jump ? jump : undefined;
    if (!previous && !pendingJump) return;
    const moved = pendingJump
      ? goToBlock(pendingJump.headingId, 0, true)
      : goToBlock(previous?.id, previous?.offset ?? 0, false);
    if (moved) {
      restore.current = undefined;
      if (pendingJump) requested.current = pendingJump;
    }
  });

  /** Drop a definitely failed request; text undone to its base during the save is no longer pending. */
  function release(work: ManuscriptWork, retryManually = work.retryManually) {
    const { base, document: working } = work;
    const text = serializeManuscript(working, { draftId });
    const saved = serializeManuscript(base.document, { draftId });
    change(
      text.ok && saved.ok && text.value === saved.value
        ? undefined
        : { base, document: working, ...(retryManually && { retryManually }) },
    );
  }

  async function save(reason: ManuscriptSaveReason = "manual") {
    const previous = drafts.get(draftId);
    if (!scope || blocked || locked || !previous) return false;
    const automatic = reason === "autosave";
    const scheduled = idle.current;
    const active = () => liveAutosave.current === scope && !composingNow.current;
    const mayStart = () =>
      active() &&
      !!scheduled &&
      scheduled.scope === scope &&
      idle.current === scheduled &&
      performance.now() >= scheduled.deadline;
    if (automatic && (!mayStart() || previous.request || previous.retryManually)) return false;
    if (!drafts.startSave(draftId)) return false;
    const isCurrent = () => liveScope.current === scope;
    setFeedback(undefined);
    let uncertain = previous.request;
    try {
      if (uncertain?.receiptRefused) {
        const { operationId, intent, text } = uncertain;
        uncertain = { operationId, intent, text };
        change({ ...previous, request: uncertain });
      }
      const base = previous.base;
      if (!uncertain) {
        const serialized = serializeManuscript(previous.document, { draftId });
        if (!serialized.ok) {
          const { location } = serialized.diagnostic;
          const working = previous.document;
          const id =
            location.kind === "paragraph"
              ? working.paragraphs[location.number - 1]?.id
              : location.kind === "section"
                ? working.sections?.[location.number - 1]?.id
                : location.kind === "title"
                  ? working.title?.id
                  : undefined;
          if (!automatic) {
            if (editing) goToBlock(id, 0, false);
            else {
              restore.current = id ? { id, offset: 0 } : anchor();
              setEditing(true);
            }
          }
          setFeedback("invalid");
          return false;
        }
        const contentSha256 = await manuscriptHash(serialized.value);
        if (!(automatic ? mayStart() : isCurrent())) {
          release(drafts.get(draftId) ?? previous);
          if (!automatic) setFeedback("failed");
          return false;
        }
        uncertain = {
          operationId: crypto.randomUUID(),
          intent: {
            kind: "save",
            draftId,
            expectedRevisionId: base.revision.revisionId,
            saveReason: reason,
            contentSha256,
          },
          text: serialized.value,
        };
        change({ ...(drafts.get(draftId) ?? previous), request: uncertain });
      }
      let reconciling = !!previous.request;
      const dispatchState = { stoppedBeforeSend: false };
      const guardAutosave = () => {
        const allowed = reconciling ? active() : mayStart();
        if (!allowed) dispatchState.stoppedBeforeSend = true;
        return allowed;
      };
      const request = uncertain;
      const send = () =>
        submitManuscript(
          port,
          scope,
          request,
          reconciling,
          isCurrent,
          automatic ? guardAutosave : undefined,
        );
      let result = await send();
      // A local staging stop did not issue a save, so it has no outcome to reconcile.
      if (
        automatic &&
        !dispatchState.stoppedBeforeSend &&
        !result.ok &&
        needsManuscriptReceipt(result.error.code, request.intent.saveReason) &&
        active()
      ) {
        reconciling = true;
        result = await send();
      }
      const latest = drafts.get(draftId) ?? previous;
      if (!result.ok) {
        if (dispatchState.stoppedBeforeSend) {
          if (!reconciling) release(latest);
          return false;
        }
        const retryReceipt = needsManuscriptReceipt(result.error.code, request.intent.saveReason);
        if (!retryReceipt) {
          // A conflicting receipt proves that this ID belongs to a different operation.
          if (reconciling && result.error.code !== "operation_conflict")
            change({ ...latest, request: { ...uncertain, receiptRefused: true } });
          else release(latest, true);
        }
        setFeedback(
          retryReceipt || (reconciling && result.error.code !== "operation_conflict")
            ? "uncertain"
            : "failed",
        );
        return false;
      }
      if (result.value.manuscriptChange.kind === "conflict") {
        release(latest, true);
        setFeedback("conflict");
        return false;
      }
      const savedDocument = parseManuscript(uncertain.text, { draftId });
      if (!savedDocument.ok) {
        setFeedback("uncertain");
        return false;
      }
      const saved = {
        revision: result.value.manuscriptChange.revision,
        document: savedDocument.value,
      };
      if (latest.request?.operationId !== uncertain.operationId) return false;
      onSaved(saved);
      editorBase.current = saved;
      const working = serializeManuscript(latest.document, { draftId });
      change(
        working.ok && working.value === uncertain.text
          ? undefined
          : { base: saved, document: latest.document },
      );
      // Text kept over the new base may hold units that this save retired, e.g. restored by undo.
      editor.current?.refreshIdentities();
      setFeedback("saved");
      return true;
    } catch {
      setFeedback(uncertain ? "uncertain" : "failed");
      return false;
    } finally {
      drafts.finishSave(draftId);
    }
  }

  const latestSave = useRef(save);
  useLayoutEffect(() => {
    latestSave.current = save;
  });
  useLayoutEffect(() => {
    const scheduled = idle.current;
    if (
      !autosaveScope ||
      scheduled?.scope !== autosaveScope ||
      !work ||
      work.request ||
      work.retryManually ||
      saving ||
      composing ||
      (feedback && feedback !== "saved")
    )
      return;
    const dispatch = () => {
      if (idle.current === scheduled) void latestSave.current("autosave");
    };
    const waiting = scheduled.deadline - performance.now();
    if (waiting <= 0) dispatch();
    else {
      const timer = setTimeout(dispatch, Math.ceil(waiting));
      return () => {
        clearTimeout(timer);
      };
    }
  }, [autosaveScope, composing, feedback, saving, work]);

  const hasWork = !!work;
  useLayoutEffect(() => {
    if (!scope || blocked || !hasWork) return;
    onSaveForClose(() => latestSave.current());
    return () => {
      onSaveForClose(undefined);
    };
  }, [blocked, hasWork, onSaveForClose, scope]);

  const modeLabel = message(locale, editing ? "menu.edit" : "manuscript.preview");
  const saveLabel = saving
    ? message(locale, "saving")
    : feedback && feedback !== "saved"
      ? message(locale, `manuscript.${feedback}`)
      : work?.request
        ? message(locale, "manuscript.uncertain")
        : work
          ? message(locale, "manuscript.pending")
          : message(locale, feedback === "saved" ? "manuscript.saved" : "saved");

  return (
    <section className="workspace-manuscript-view" inert={blocked} aria-label={label} ref={section}>
      <header className="workspace-manuscript-toolbar">
        <ManuscriptBreadcrumbs
          label={label}
          headings={sections}
          current={activeHeading}
          locale={locale}
          language={revision.language}
          onChoose={(heading) => {
            goToBlock(heading, 0, true);
          }}
        />
        <div className="workspace-manuscript-actions">
          <button
            ref={modeButton}
            type="button"
            className="primitive-button"
            disabled={locked}
            onClick={() => {
              restore.current = anchor();
              setPasteRefused(false);
              setEditing((wasEditing) => !wasEditing);
            }}
          >
            <LucideGlyph name={editing ? "file-text" : "pencil"} size={16} />
            {message(locale, editing ? "manuscript.preview" : "menu.edit")}
          </button>
          {work && (
            <>
              <button
                type="button"
                className="primitive-button primitive-primary"
                disabled={saving || !scope || locked}
                onClick={() => {
                  void save();
                }}
              >
                {message(
                  locale,
                  work.request && !saving ? "taskNotice.tryAgain" : "manuscript.save",
                )}
              </button>
              <button
                type="button"
                className="primitive-button"
                disabled={saving || (!!work.request && !work.request.receiptRefused) || locked}
                onClick={() => {
                  change(undefined);
                  setFeedback(undefined);
                }}
              >
                {message(locale, "memory.discard")}
              </button>
            </>
          )}
        </div>
      </header>
      <div className="workspace-panel-scroll" ref={scroll} onScroll={followReading}>
        <article
          ref={article}
          tabIndex={-1}
          className="workspace-manuscript"
          lang={revision.language ?? ""}
          dir="auto"
          hidden={editing}
        >
          {blocks.map((block) => {
            if ("text" in block) {
              const Heading =
                `h${String("level" in block ? block.level : 1)}` as keyof JSX.IntrinsicElements;
              return (
                <Heading
                  key={block.id}
                  className={"level" in block ? "manuscript-heading" : undefined}
                  data-manuscript-block={block.id}
                  data-type={manuscriptHeadingType("level" in block ? block.level : 1)}
                  tabIndex={-1}
                >
                  {block.text}
                </Heading>
              );
            }
            return (
              <p
                key={block.id}
                data-manuscript-block={block.id}
                data-type="type.doc.body"
                dir="auto"
              >
                {block.lines.map((line, index) => (
                  <Fragment key={index}>
                    {line.text}
                    {line.breakAfter === "hard" ? <br /> : line.breakAfter === "soft" ? " " : null}
                  </Fragment>
                ))}
              </p>
            );
          })}
          {!document.title && !document.paragraphs.length && !sections.length && (
            <p className="workspace-manuscript-status" lang={locale}>
              {message(locale, "manuscript.empty")}
            </p>
          )}
        </article>
        <div
          className="workspace-manuscript"
          ref={editorHost}
          lang={revision.language ?? ""}
          dir="auto"
          hidden={!editing}
        />
      </div>
      {pasteRefused && (
        <p className="workspace-manuscript-status" role="status">
          {message(locale, "manuscript.pasteRefused")}
        </p>
      )}
      <footer className="workspace-manuscript-footer">
        <span>{modeLabel}</span>
        <span role="status" data-pending={!!work && !saving ? "true" : undefined}>
          {saveLabel}
        </span>
      </footer>
    </section>
  );
}

const emptySections: ManuscriptOutline = [];
