import {
  failure,
  isPrivateNoteBody,
  isPrivateNoteTitle,
  privateNoteLength,
  privateNoteLimits,
  utf8Size,
  type FoundationPort,
  type PortCall,
  type PrivateNoteCursor,
  type PrivateNoteIntent,
  type PrivateNoteReference,
  type PrivateNoteRevision,
  type PrivateNoteSummary,
  type PrivateNoteWriteResult,
  type ResearchInputs,
} from "@ohtia/contracts";
import type { PendingWorkGuard, ProjectSelectionLease } from "./pending-project-work.js";
import { stagedCommand } from "./staged-command.js";

export type PrivateNotePort = Pick<
  FoundationPort,
  | "listPrivateNotes"
  | "readPrivateNote"
  | "readPrivateNotePart"
  | "stagePrivateNotePart"
  | "createPrivateNote"
  | "savePrivateNote"
  | "readPrivateNoteReceipt"
>;
type ProjectScope = Pick<ResearchInputs["privateNote.list"], "projectId" | "subscriptionId">;

export const privateNoteListPage = 50;

export interface SavedNote {
  readonly revision: PrivateNoteRevision;
  readonly body: string;
}

export type NoteField = "title" | "body";
export type NoteNotice = "invalid" | "conflict" | "saveFailed" | "uncertain" | "saved";

interface SaveIntent {
  readonly operationId: string;
  readonly kind: "create" | "save";
  readonly noteId: string | undefined;
  readonly expectedSequence: number;
  readonly title: string;
  readonly body: string;
  /** The saved reference is carried into each new revision; this increment has no UI for it. */
  readonly reference: PrivateNoteReference | null;
}

/** One note open in a tab. `saved` is null before a new note's first save. */
export interface NoteDocument {
  readonly key: string;
  readonly noteId: string | undefined;
  readonly saved: SavedNote | null | undefined;
  /** A newer revision loaded after a conflict, shown as the saved value above the fields. */
  readonly latest: SavedNote | undefined;
  readonly title: string;
  readonly body: string;
  readonly busy: boolean;
  readonly reading: boolean;
  /** A change arrived during a read, so another read follows it. */
  readonly rereadQueued: boolean;
  readonly readFailed: boolean;
  readonly conflict: boolean;
  readonly intent: SaveIntent | undefined;
  readonly notice: NoteNotice | undefined;
  readonly invalid: readonly NoteField[];
  /** Counts rejected saves so the error summary takes focus on each one. */
  readonly attempts: number;
}

export interface NoteList {
  readonly status: "idle" | "loading" | "ready" | "failed";
  readonly rows: readonly PrivateNoteSummary[];
  readonly next: PrivateNoteCursor | null;
  readonly loadingMore: boolean;
  readonly moreFailed: boolean;
}

export interface PrivateNotesState {
  readonly projectId: string | undefined;
  readonly list: NoteList;
  /** Open notes in the order their tabs opened. */
  readonly documents: readonly NoteDocument[];
}

interface Binding {
  scope: ProjectScope | undefined;
  lastSubscriptionId: string | undefined;
  readonly lease: ProjectSelectionLease;
  readonly abort: AbortController;
}

const emptyList: NoteList = {
  status: "idle",
  rows: [],
  next: null,
  loadingMore: false,
  moreFailed: false,
};

const uncertainCodes = [
  "uncertain",
  "invalid_service_result",
  "stale_generation",
  "service_unavailable",
  "cancelled",
  "timeout",
  "disposed",
];

export function notePending(document: NoteDocument): boolean {
  if (document.busy || document.intent) return true;
  const saved = document.saved;
  if (saved === undefined) return false;
  // Text that normalizes to the saved value is not a change and would only add an equal revision.
  const title = normalizeNoteText(document.title, "title");
  const body = normalizeNoteText(document.body, "body");
  return saved === null
    ? title !== "" || body !== ""
    : title !== saved.revision.title || body !== saved.body;
}

/** Validate a buffer the way storage will, after normalizing what the researcher typed. */
export function noteInvalidFields(title: string, body: string): NoteField[] {
  return [
    ...(isPrivateNoteTitle(title) ? [] : (["title"] as const)),
    ...(isPrivateNoteBody(body) ? [] : (["body"] as const)),
  ];
}

// Controls and line or paragraph separators, built from escapes to keep the source ASCII.
const titleBreaks = new RegExp("[\\p{Cc}\\u2028\\u2029]", "gu");

/**
 * Text areas can produce CR LF on paste; storage keeps NFC text with line feeds only. A title is
 * one line, so its controls and line separators become spaces; its inner spacing stays as written.
 */
export function normalizeNoteText(value: string, field: NoteField): string {
  const text = value.replace(/\r\n?/g, "\n").normalize("NFC");
  return field === "title" ? text.replace(titleBreaks, " ").trim() : text;
}

export function noteLength(value: string): number {
  return privateNoteLength(value);
}

export const noteLimits = privateNoteLimits;

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Retains open notes' unsaved input in this window and revokes every operation on scope change. */
export class PrivateNotesController {
  private binding: Binding | undefined;
  private observedRevision = 0;
  private created = 0;
  /** List requests run one at a time; requests made meanwhile run afterwards, refresh first. */
  private listRunning = false;
  private listQueued = { refresh: false, more: false };
  private listDrained: Promise<void> = Promise.resolve();
  private state: PrivateNotesState = { projectId: undefined, list: emptyList, documents: [] };
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly port: PrivateNotePort,
    private readonly nextId: () => string = () => crypto.randomUUID(),
  ) {}

  snapshot = (): PrivateNotesState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(state: PrivateNotesState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  private updateList(patch: Partial<NoteList>): void {
    this.publish({ ...this.state, list: { ...this.state.list, ...patch } });
  }

  private document(key: string): NoteDocument | undefined {
    return this.state.documents.find((document) => document.key === key);
  }

  private updateDocument(key: string, patch: Partial<NoteDocument>): void {
    if (!this.document(key)) return;
    this.publish({
      ...this.state,
      documents: this.state.documents.map((document) =>
        document.key === key ? { ...document, ...patch } : document,
      ),
    });
  }

  attach(lease: ProjectSelectionLease, subscriptionId?: string): () => void {
    this.binding?.abort.abort();
    this.observedRevision = 0;
    const binding: Binding = {
      scope: undefined,
      lastSubscriptionId: undefined,
      lease,
      abort: new AbortController(),
    };
    this.binding = binding;
    if (this.state.projectId !== lease.projectId)
      this.publish({ projectId: lease.projectId, list: emptyList, documents: [] });
    else
      this.publish({
        ...this.state,
        list: { ...this.state.list, loadingMore: false },
        documents: this.state.documents.map((document) => ({
          ...document,
          busy: false,
          reading: false,
          ...(document.intent ? { notice: "uncertain" as const } : {}),
        })),
      });
    this.setSubscription(subscriptionId);
    return () => {
      binding.abort.abort();
      if (this.binding === binding) this.binding = undefined;
    };
  }

  /** The project's lease outlives replacement of its conversation subscription. */
  setSubscription(subscriptionId: string | undefined): void {
    const binding = this.binding;
    if (!this.current(binding) || binding.scope?.subscriptionId === subscriptionId) return;
    if (!subscriptionId) {
      binding.scope = undefined;
      return;
    }
    const replacing = binding.lastSubscriptionId !== undefined;
    binding.lastSubscriptionId = subscriptionId;
    binding.scope = { projectId: binding.lease.projectId, subscriptionId };
    this.observedRevision = 0;
    void this.loadList();
    for (const document of this.state.documents) {
      if (document.intent) void this.reconcile(document.key, replacing);
      else if (document.noteId) void this.reread(document.key);
    }
  }

  /** A committed note save anywhere in the project advances this project-wide revision. */
  changed(revision: number): void {
    if (revision <= this.observedRevision) return;
    this.observedRevision = revision;
    void this.loadList();
    for (const document of this.state.documents) {
      // A note still being created has no identity to read yet; its confirmation reads it.
      if (document.noteId) void this.reread(document.key);
      else if (document.busy || document.intent)
        this.updateDocument(document.key, { rereadQueued: true });
    }
  }

  private current(binding: Binding | undefined): binding is Binding {
    return (
      !!binding &&
      this.binding === binding &&
      !binding.abort.signal.aborted &&
      binding.lease.isCurrent()
    );
  }

  private async call<T>(binding: Binding, request: () => PortCall<T>) {
    if (!this.current(binding)) return failure("stale_generation");
    const { signal } = binding.abort;
    const call = request();
    const cancel = () => {
      call.cancel();
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await call.result;
      return this.current(binding) ? result : failure("stale_generation");
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  clean = (): boolean => !this.state.documents.some(notePending);

  pending = (key: string): boolean => {
    const document = this.document(key);
    return !!document && notePending(document);
  };

  beforeDetach = (
    scope: Parameters<PendingWorkGuard>[0],
  ): Awaited<ReturnType<PendingWorkGuard>> => {
    if (!scope.isCurrent()) return { status: "keep_open" };
    if (this.clean())
      return { status: "safe_to_detach", isCurrent: () => scope.isCurrent() && this.clean() };
    return {
      status: this.state.documents.some((document) => document.busy)
        ? "pending_confirmation"
        : "keep_open",
    };
  };

  /** Resolves once this request and every request queued behind it have run. */
  loadList = (more = false): Promise<void> => {
    if (!this.current(this.binding)) return Promise.resolve();
    if (this.listRunning) {
      if (more) {
        this.listQueued.more = true;
        this.updateList({ loadingMore: true, moreFailed: false });
      } else this.listQueued.refresh = true;
      return this.listDrained;
    }
    this.listRunning = true;
    this.listDrained = (async () => {
      let run = { refresh: !more, more };
      try {
        while (run.refresh || run.more) {
          if (run.refresh) await this.runList(false);
          if (run.more) await this.runList(true);
          run = this.listQueued;
          this.listQueued = { refresh: false, more: false };
        }
      } finally {
        this.listRunning = false;
      }
    })();
    return this.listDrained;
  };

  private async runList(more: boolean): Promise<void> {
    const binding = this.binding;
    if (!this.current(binding) || !binding.scope) return;
    const { list } = this.state;
    if (more && (list.status !== "ready" || !list.next)) {
      this.updateList({ loadingMore: false });
      return;
    }
    const scope = binding.scope;
    // A refresh rereads at least as many rows as are shown, so explicit pages stay visible.
    const wanted = more ? privateNoteListPage : Math.max(privateNoteListPage, list.rows.length);
    if (more) this.updateList({ loadingMore: true, moreFailed: false });
    else if (list.status !== "ready") this.updateList({ status: "loading" });
    const rows: PrivateNoteSummary[] = more ? [...list.rows] : [];
    let cursor = more ? list.next : null;
    let fetched = 0;
    let next: PrivateNoteCursor | null = null;
    do {
      const count = Math.min(privateNoteListPage, wanted - fetched);
      const request = cursor;
      const result = await this.call(binding, () =>
        this.port.listPrivateNotes({ ...scope, cursor: request, count }),
      );
      if (!this.current(binding) || binding.scope !== scope) return;
      if (!result.ok) {
        this.updateList(
          more
            ? { loadingMore: false, moreFailed: true }
            : { status: "failed", loadingMore: false },
        );
        return;
      }
      rows.push(...result.value.notes);
      fetched += result.value.notes.length;
      next = result.value.next;
      cursor = next;
    } while (next && fetched < wanted);
    this.updateList({ status: "ready", rows, next, loadingMore: false, moreFailed: false });
  }

  private async read(
    binding: Binding,
    scope: ProjectScope,
    noteId: string,
    revisionId: string | null,
  ): Promise<SavedNote> {
    const result = await this.call(binding, () =>
      this.port.readPrivateNote({ ...scope, noteId, revisionId }),
    );
    if (!result.ok) throw new Error("Private note unavailable.");
    const { revision, body } = result.value;
    if (typeof body === "string") return { revision, body };
    let text = "";
    for (let index = 1; index <= body.parts; index++) {
      if (binding.scope !== scope) throw new Error("Private note observation changed.");
      const part = await this.call(binding, () =>
        this.port.readPrivateNotePart({ ...scope, noteId, revisionId: revision.revisionId, index }),
      );
      if (!part.ok) throw new Error("Private note part unavailable.");
      text += part.value.text;
    }
    if ((await sha256(text)) !== body.sha256 || utf8Size(text) !== body.bytes)
      throw new Error("Private note text integrity failed.");
    return { revision, body: text };
  }

  /** Open a saved note's tab, reusing the open one; returns its tab key. */
  open = (noteId: string): string | undefined => {
    const binding = this.binding;
    if (!this.current(binding)) return;
    const existing = this.state.documents.find((document) => document.noteId === noteId);
    if (existing) return existing.key;
    const document: NoteDocument = {
      key: noteId,
      noteId,
      saved: undefined,
      latest: undefined,
      title: "",
      body: "",
      busy: false,
      reading: false,
      rereadQueued: false,
      readFailed: false,
      conflict: false,
      intent: undefined,
      notice: undefined,
      invalid: [],
      attempts: 0,
    };
    this.publish({ ...this.state, documents: [...this.state.documents, document] });
    void this.reread(noteId);
    return noteId;
  };

  /** Open a tab for a note that exists only in this window until its first save. */
  create = (): string | undefined => {
    if (!this.current(this.binding)) return;
    const key = `new-${String(++this.created)}`;
    const document: NoteDocument = {
      key,
      noteId: undefined,
      saved: null,
      latest: undefined,
      title: "",
      body: "",
      busy: false,
      reading: false,
      rereadQueued: false,
      readFailed: false,
      conflict: false,
      intent: undefined,
      notice: undefined,
      invalid: [],
      attempts: 0,
    };
    this.publish({ ...this.state, documents: [...this.state.documents, document] });
    return key;
  };

  /** Remove a clean tab; pending input must be saved or discarded first. */
  close = (key: string): boolean => {
    const document = this.document(key);
    if (!document) return true;
    if (notePending(document)) return false;
    this.publish({
      ...this.state,
      documents: this.state.documents.filter((entry) => entry.key !== key),
    });
    return true;
  };

  /** Read the current revision; a pending buffer keeps its text and reports the conflict. */
  reread = (key: string): Promise<void> => this.readCurrent(key, false);

  /** After a conflict, show the newer revision above the fields and save against it. */
  loadLatest = (key: string): Promise<void> => this.readCurrent(key, true);

  /**
   * The one read path for an open note. A change, a subscription replacement or a save that
   * finishes while the note is busy queues one follow-up read instead of being dropped.
   */
  private async readCurrent(key: string, compare: boolean): Promise<void> {
    const binding = this.binding;
    const document = this.document(key);
    if (!this.current(binding) || !binding.scope || !document?.noteId) return;
    if (document.reading || document.busy || document.intent) {
      if (!compare) this.updateDocument(key, { rereadQueued: true });
      return;
    }
    const scope = binding.scope;
    this.updateDocument(key, { reading: true, rereadQueued: false, readFailed: false });
    try {
      const saved = await this.read(binding, scope, document.noteId, null);
      if (!this.current(binding) || binding.scope !== scope) return;
      const now = this.document(key);
      if (!now) return;
      // A compare load shows the newer revision beside pending input; without input it replaces.
      if (compare && notePending(now)) {
        this.updateDocument(key, { saved, latest: saved, conflict: false, notice: undefined });
        return;
      }
      const previous = now.saved;
      if (!compare && previous && previous.revision.revisionId === saved.revision.revisionId)
        return;
      if (previous === undefined || !notePending(now))
        this.updateDocument(key, {
          saved,
          latest: undefined,
          title: saved.revision.title,
          body: saved.body,
          conflict: false,
          notice: undefined,
        });
      // An older comparison would mislead once a newer conflict is known.
      else this.updateDocument(key, { latest: undefined, conflict: true, notice: "conflict" });
    } catch {
      if (this.current(binding) && binding.scope === scope)
        this.updateDocument(key, { readFailed: true });
    } finally {
      if (this.current(binding)) {
        const queued = !!this.document(key)?.rereadQueued || binding.scope !== scope;
        this.updateDocument(key, { reading: false, rereadQueued: queued });
        this.flush(key);
      }
    }
  }

  /** Run a queued read once the note is idle. */
  private flush(key: string): void {
    const document = this.document(key);
    if (!document?.rereadQueued || document.reading || document.busy || document.intent) return;
    // A note whose creation failed has nothing to read; drop the request with it.
    if (!document.noteId) this.updateDocument(key, { rereadQueued: false });
    else void this.readCurrent(key, false);
  }

  edit = (key: string, field: NoteField, value: string): void => {
    const document = this.document(key);
    if (!document || document.busy || document.intent || document.saved === undefined) return;
    this.updateDocument(key, {
      [field]: value,
      invalid: document.invalid.filter((entry) => entry !== field),
      notice: document.conflict ? "conflict" : undefined,
    });
  };

  /** Mark a field the way Save would, when it loses focus. */
  validate = (key: string, field: NoteField): void => {
    const document = this.document(key);
    if (!document || document.saved === undefined) return;
    const invalid = noteInvalidFields(normalizeNoteText(document.title, "title"), document.body);
    if (invalid.includes(field) && !document.invalid.includes(field))
      this.updateDocument(key, { invalid: [...document.invalid, field] });
  };

  discard = (key: string): void => {
    const document = this.document(key);
    if (!document || document.busy || document.reading || document.intent) return;
    if (document.saved === undefined) return;
    const saved = document.latest ?? document.saved;
    this.updateDocument(key, {
      title: saved ? saved.revision.title : "",
      body: saved ? saved.body : "",
      latest: undefined,
      conflict: false,
      invalid: [],
      notice: undefined,
    });
    // A conflict means a newer revision exists than the one restored here, so read it.
    if (document.conflict) void this.reread(key);
  };

  save = async (key: string): Promise<boolean> => {
    const binding = this.binding;
    const document = this.document(key);
    if (!this.current(binding) || !binding.scope || !document) return false;
    const { busy, reading, conflict, intent, saved } = document;
    if (busy || reading || conflict || intent || saved === undefined || !notePending(document))
      return false;
    const title = normalizeNoteText(document.title, "title");
    const body = normalizeNoteText(document.body, "body");
    const invalid = noteInvalidFields(title, body);
    if (invalid.length) {
      this.updateDocument(key, { invalid, notice: "invalid", attempts: document.attempts + 1 });
      return false;
    }
    const next: SaveIntent = {
      operationId: this.nextId(),
      kind: saved ? "save" : "create",
      noteId: saved?.revision.noteId,
      expectedSequence: saved ? saved.revision.sequence : 0,
      title,
      body,
      reference: saved ? saved.revision.reference : null,
    };
    this.updateDocument(key, { title, body, intent: next, busy: true, notice: undefined });
    return this.send(binding, binding.scope, key, next);
  };

  /** Ask the original receipt after an unknown outcome; never resend unless it is missing. */
  reconcile = async (key: string, retry = false): Promise<void> => {
    const binding = this.binding;
    const document = this.document(key);
    if (!this.current(binding) || !binding.scope || !document?.intent || document.busy) return;
    const scope = binding.scope;
    const intent = document.intent;
    this.updateDocument(key, { busy: true });
    try {
      const bodySha256 = await sha256(intent.body);
      const receiptIntent: PrivateNoteIntent =
        intent.kind === "create"
          ? { kind: "create", title: intent.title, bodySha256, reference: intent.reference }
          : {
              kind: "save",
              noteId: intent.noteId ?? "",
              expectedSequence: intent.expectedSequence,
              title: intent.title,
              bodySha256,
              reference: intent.reference,
            };
      const receipt = await this.call(binding, () =>
        this.port.readPrivateNoteReceipt({
          ...scope,
          operationId: intent.operationId,
          intent: receiptIntent,
        }),
      );
      if (!this.current(binding)) return;
      if (receipt.ok && receipt.value.receipt) this.confirm(key, intent, receipt.value.receipt);
      else if (binding.scope !== scope) this.interrupted(binding, scope, key);
      else if (receipt.ok && retry) await this.send(binding, scope, key, intent);
      else if (
        !receipt.ok &&
        ["operation_conflict", "record_not_found", "project_in_setup"].includes(receipt.error.code)
      )
        this.updateDocument(key, { intent: undefined, busy: false, notice: "saveFailed" });
      else this.updateDocument(key, { busy: false, notice: "uncertain" });
      this.flush(key);
    } catch {
      this.interrupted(binding, scope, key);
    }
  };

  private interrupted(binding: Binding, scope: ProjectScope, key: string): void {
    if (!this.current(binding)) return;
    this.updateDocument(key, { busy: false, notice: "uncertain" });
    if (binding.scope && binding.scope !== scope) void this.reconcile(key, true);
  }

  private async send(
    binding: Binding,
    scope: ProjectScope,
    key: string,
    intent: SaveIntent,
  ): Promise<boolean> {
    const scoped = <T>(send: () => PortCall<T>): PortCall<T> => ({
      result:
        binding.scope === scope
          ? this.call(binding, send)
          : Promise.resolve(failure("stale_generation")),
      cancel() {},
    });
    const result = await stagedCommand(
      {
        sendTextPart: (id, part) =>
          scoped(() => this.port.stagePrivateNotePart(id, { ...scope, ...part })),
      },
      intent.operationId,
      intent.body,
      (body) =>
        scoped(() =>
          intent.kind === "create"
            ? this.port.createPrivateNote(intent.operationId, {
                ...scope,
                title: intent.title,
                body,
                reference: intent.reference,
              })
            : this.port.savePrivateNote(intent.operationId, {
                ...scope,
                noteId: intent.noteId ?? "",
                expectedSequence: intent.expectedSequence,
                title: intent.title,
                body,
                reference: intent.reference,
              }),
        ),
    );
    if (!this.current(binding)) return false;
    if (result.ok) {
      this.confirm(key, intent, result.value);
      return true;
    }
    const { code } = result.error;
    if (
      binding.scope !== scope &&
      ["unauthorized", "stale_generation", "parts_incomplete"].includes(code)
    ) {
      this.interrupted(binding, scope, key);
      return false;
    }
    const uncertain = uncertainCodes.includes(code);
    this.updateDocument(key, {
      intent: uncertain ? intent : undefined,
      busy: false,
      conflict: code === "stale_revision",
      // A stale save proves any shown comparison is outdated too.
      ...(code === "stale_revision" ? { latest: undefined } : {}),
      notice: uncertain ? "uncertain" : code === "stale_revision" ? "conflict" : "saveFailed",
    });
    if (uncertain && binding.scope && binding.scope !== scope) void this.reconcile(key, true);
    else this.flush(key);
    return false;
  }

  private confirm(key: string, intent: SaveIntent, result: PrivateNoteWriteResult): void {
    const saved = { revision: result.privateNoteChange.revision, body: intent.body };
    // Editing is refused while the save is in flight, so the buffer equals the saved revision.
    this.updateDocument(key, {
      noteId: saved.revision.noteId,
      saved,
      latest: undefined,
      intent: undefined,
      busy: false,
      conflict: false,
      notice: "saved",
    });
    void this.loadList();
    this.flush(key);
  }

  /** Save every pending note before the project selection changes. */
  saveAll = async (): Promise<boolean> => {
    let saved = true;
    for (const document of this.state.documents)
      if (notePending(document) && !(await this.save(document.key))) saved = false;
    return saved && this.clean();
  };

  discardAll = (): void => {
    const idle = (document: NoteDocument) => !document.busy && !document.intent;
    const stale = this.state.documents
      .filter((document) => document.conflict && idle(document))
      .map((document) => document.key);
    // A new note that was never saved has no revision to return to, so its tab closes.
    this.publish({
      ...this.state,
      documents: this.state.documents
        .filter((document) => !(document.saved === null && idle(document)))
        .map((document) => {
          if (!notePending(document) || !idle(document) || !document.saved) return document;
          const saved = document.latest ?? document.saved;
          return {
            ...document,
            title: saved.revision.title,
            body: saved.body,
            latest: undefined,
            conflict: false,
            invalid: [],
            notice: undefined,
          };
        }),
    });
    for (const key of stale) void this.reread(key);
  };
}
