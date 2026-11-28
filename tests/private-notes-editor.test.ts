// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  failure,
  message,
  splitText,
  staleRevision,
  type Outcome,
  type PrivateNotePage,
  type PrivateNoteReceipt,
  type PrivateNoteRevision,
  type PrivateNoteWriteResult,
  type ResearchInputs,
  type ResearchOutputs,
} from "@ohtia/contracts";
import {
  PrivateNotesController,
  notePending,
} from "../packages/renderer/src/private-notes-controller.js";
import { PrivateNoteView } from "../packages/renderer/src/private-note-view.js";
import { ProjectExplorer } from "../packages/renderer/src/project-explorer.js";
import { call, deferred } from "./fixtures/settings.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const projectId = "01a223e3-b342-7f91-bc32-61504115c4fe";
const noteId = "01a223e3-b342-7f91-bc32-61504115c4ff";
const subscriptionId = "subscription-a";
const scope = { projectId, subscriptionId };
const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function revision(sequence: number, title = "Preguntas", body = ""): PrivateNoteRevision {
  return {
    projectId,
    noteId,
    revisionId: `01a223e3-b342-7f91-bc32-6150411500${String(sequence).padStart(2, "0")}`,
    sequence,
    parentRevisionId:
      sequence === 1
        ? null
        : `01a223e3-b342-7f91-bc32-6150411500${String(sequence - 1).padStart(2, "0")}`,
    title,
    reference: null,
    savedAt: `2026-11-2${sequence}T10:00:00.000Z`,
    bodySha256: sha(body),
    author: "researcher",
  };
}
const write = (value: PrivateNoteRevision): PrivateNoteWriteResult => ({
  resultId: value.revisionId,
  privateNoteChange: { revision: value },
});
const page = (rows: PrivateNoteRevision[] = []): PrivateNotePage => ({
  projectId,
  notes: rows.map(({ noteId, revisionId, title, sequence, savedAt }) => ({
    noteId,
    revisionId,
    title,
    sequence,
    savedAt,
  })),
  next: null,
  hasMore: false,
});

function fixture() {
  const current = vi.fn(() => true);
  const lease = { projectId, isCurrent: current };
  let ids = 0;
  const port = {
    listPrivateNotes: vi.fn((_input: ResearchInputs["privateNote.list"]) => call(ok(page()))),
    readPrivateNote: vi.fn((_input: ResearchInputs["privateNote.read"]) =>
      call<ResearchOutputs["privateNote.read"]>(ok({ revision: revision(1), body: "" })),
    ),
    readPrivateNotePart: vi.fn((_input: ResearchInputs["privateNote.readPart"]) =>
      call<ResearchOutputs["privateNote.readPart"]>(failure("storage_failed")),
    ),
    stagePrivateNotePart: vi.fn((_id: string, _input: ResearchInputs["privateNote.stagePart"]) =>
      call<ResearchOutputs["privateNote.stagePart"]>(ok({ accepted: true })),
    ),
    createPrivateNote: vi.fn((_id: string, _input: ResearchInputs["privateNote.create"]) =>
      call<PrivateNoteWriteResult>(failure("storage_failed")),
    ),
    savePrivateNote: vi.fn((_id: string, _input: ResearchInputs["privateNote.save"]) =>
      call<PrivateNoteWriteResult>(failure("storage_failed")),
    ),
    readPrivateNoteReceipt: vi.fn((input: ResearchInputs["privateNote.receipt"]) =>
      call<PrivateNoteReceipt>(ok({ projectId, operationId: input.operationId, receipt: null })),
    ),
  };
  const notes = new PrivateNotesController(port, () => `operation-${++ids}`);
  notes.attach(lease, subscriptionId);
  const document = (key: string) => notes.snapshot().documents.find((entry) => entry.key === key)!;
  return { notes, port, lease, current, document };
}

describe("private notes in one window", () => {
  it("creates a note before any corpus with a normalized title and refuses edits during the save", async () => {
    const { notes, port, document } = fixture();
    await vi.waitFor(() => expect(notes.snapshot().list.status).toBe("ready"));
    const key = notes.create()!;
    expect(notePending(document(key))).toBe(false);
    notes.edit(key, "title", "  Idea\r\nnueva  ");
    notes.edit(key, "body", "Primera\r\nsegunda");
    const pending = deferred<Outcome<PrivateNoteWriteResult>>();
    port.createPrivateNote.mockReturnValueOnce({ result: pending.promise, cancel: vi.fn() });
    const saving = notes.save(key);
    expect(port.createPrivateNote).toHaveBeenCalledExactlyOnceWith("operation-1", {
      ...scope,
      title: "Idea nueva",
      body: "Primera\nsegunda",
      reference: null,
    });
    expect(document(key)).toMatchObject({ busy: true, title: "Idea nueva" });
    notes.edit(key, "body", "ignored while saving");
    pending.resolve(ok(write(revision(1, "Idea nueva", "Primera\nsegunda"))));
    expect(await saving).toBe(true);
    expect(document(key)).toMatchObject({
      noteId,
      notice: "saved",
      body: "Primera\nsegunda",
      busy: false,
      intent: undefined,
    });
    expect(notePending(document(key))).toBe(false);
    expect(port.listPrivateNotes).toHaveBeenCalledTimes(2);
    expect(notes.open(noteId)).toBe(key);
  });

  it("keeps a stale save's input, shows the newer revision and saves against it", async () => {
    const { notes, port, document } = fixture();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    notes.edit(key, "body", "mi versión");
    port.savePrivateNote.mockReturnValueOnce(call(staleRevision(2)));
    expect(await notes.save(key)).toBe(false);
    expect(document(key)).toMatchObject({ conflict: true, notice: "conflict", body: "mi versión" });
    expect(await notes.save(key)).toBe(false);
    expect(port.savePrivateNote).toHaveBeenCalledTimes(1);
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(2, "Preguntas", "otra ventana"), body: "otra ventana" })),
    );
    await notes.loadLatest(key);
    expect(document(key)).toMatchObject({
      conflict: false,
      body: "mi versión",
      latest: { body: "otra ventana" },
    });
    port.savePrivateNote.mockReturnValueOnce(
      call(ok(write(revision(3, "Preguntas", "mi versión")))),
    );
    expect(await notes.save(key)).toBe(true);
    expect(port.savePrivateNote).toHaveBeenLastCalledWith("operation-2", {
      ...scope,
      noteId,
      expectedSequence: 2,
      title: "Preguntas",
      body: "mi versión",
      reference: null,
    });
    expect(document(key).latest).toBeUndefined();
  });

  it("checks the original receipt after an unknown outcome and resends only that operation", async () => {
    const { notes, port, document } = fixture();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    notes.edit(key, "body", "texto");
    port.savePrivateNote.mockReturnValueOnce(call(failure("timeout")));
    await notes.save(key);
    expect(document(key)).toMatchObject({ notice: "uncertain", busy: false });
    expect(notes.close(key)).toBe(false);
    await notes.reconcile(key);
    expect(port.readPrivateNoteReceipt).toHaveBeenCalledWith({
      ...scope,
      operationId: "operation-1",
      intent: {
        kind: "save",
        noteId,
        expectedSequence: 1,
        title: "Preguntas",
        bodySha256: sha("texto"),
        reference: null,
      },
    });
    expect(document(key).notice).toBe("uncertain");
    expect(port.savePrivateNote).toHaveBeenCalledTimes(1);
    port.savePrivateNote.mockReturnValueOnce(call(ok(write(revision(2, "Preguntas", "texto")))));
    await notes.reconcile(key, true);
    expect(port.savePrivateNote).toHaveBeenLastCalledWith("operation-1", expect.anything());
    expect(document(key)).toMatchObject({ notice: "saved", intent: undefined });
    expect(notes.close(key)).toBe(true);
  });

  it("refuses invalid input without sending and keeps failed input recoverable", async () => {
    const { notes, port, document } = fixture();
    const key = notes.create()!;
    notes.edit(key, "body", "sin título");
    expect(await notes.save(key)).toBe(false);
    expect(document(key)).toMatchObject({ notice: "invalid", invalid: ["title"], attempts: 1 });
    notes.edit(key, "title", "Título");
    notes.edit(key, "body", "x".repeat(20_001));
    await notes.save(key);
    expect(document(key)).toMatchObject({ invalid: ["body"], attempts: 2 });
    expect(port.createPrivateNote).not.toHaveBeenCalled();
    notes.edit(key, "body", "válido");
    await notes.save(key);
    expect(document(key)).toMatchObject({
      notice: "saveFailed",
      intent: undefined,
      body: "válido",
    });
    expect(notes.close(key)).toBe(false);
    notes.discard(key);
    expect(notes.close(key)).toBe(true);
  });

  it("stages a long body and verifies a long saved body read in parts", async () => {
    const { notes, port, document } = fixture();
    const body = "é".repeat(3000);
    const parts = splitText(body);
    port.readPrivateNote.mockReturnValueOnce(
      call(
        ok({
          revision: revision(1, "Larga", body),
          body: {
            source: revision(1).revisionId,
            parts: parts.length,
            bytes: Buffer.byteLength(body),
            sha256: sha(body),
          },
        }),
      ),
    );
    port.readPrivateNotePart.mockImplementation((input) =>
      call(ok({ ...input, text: parts[input.index - 1]! })),
    );
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved?.body).toBe(body));
    notes.edit(key, "body", body + "!");
    port.savePrivateNote.mockReturnValueOnce(call(ok(write(revision(2, "Larga", body + "!")))));
    await notes.save(key);
    expect(port.stagePrivateNotePart).toHaveBeenCalledTimes(splitText(body + "!").length);
    expect(port.savePrivateNote.mock.calls[0]![1].body).toEqual({
      parts: splitText(body + "!").length,
      bytes: Buffer.byteLength(body + "!"),
      sha256: sha(body + "!"),
    });
    port.readPrivateNote.mockReturnValueOnce(
      call(
        ok({
          revision: revision(3, "Larga", body),
          body: {
            source: "x",
            parts: parts.length,
            bytes: Buffer.byteLength(body),
            sha256: sha("no"),
          },
        }),
      ),
    );
    notes.changed(5);
    await vi.waitFor(() => expect(document(key).readFailed).toBe(true));
    expect(document(key).saved?.revision.sequence).toBe(2);
  });

  it("blocks detach while input is pending and ignores results after the lease ends", async () => {
    const { notes, port, document, current } = fixture();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    const guard = { projectId, signal: new AbortController().signal, isCurrent: () => true };
    expect(notes.beforeDetach(guard).status).toBe("safe_to_detach");
    notes.edit(key, "title", "Otra");
    expect(notes.beforeDetach(guard).status).toBe("keep_open");
    const pending = deferred<Outcome<PrivateNoteWriteResult>>();
    port.savePrivateNote.mockReturnValueOnce({ result: pending.promise, cancel: vi.fn() });
    const saving = notes.save(key);
    expect(notes.beforeDetach(guard).status).toBe("pending_confirmation");
    current.mockReturnValue(false);
    pending.resolve(ok(write(revision(2, "Otra"))));
    expect(await saving).toBe(false);
    expect(document(key).saved?.revision.sequence).toBe(1);
    notes.discardAll();
    expect(document(key).title).toBe("Otra");
  });

  it("rereads a clean note after another window saves and marks a pending one as a conflict", async () => {
    const { notes, port, document } = fixture();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(2, "Desde otra ventana"), body: "" })),
    );
    notes.changed(2);
    await vi.waitFor(() => expect(document(key).title).toBe("Desde otra ventana"));
    notes.edit(key, "body", "local");
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(3, "Tercera"), body: "" })),
    );
    notes.changed(3);
    await vi.waitFor(() => expect(document(key).notice).toBe("conflict"));
    expect(document(key)).toMatchObject({ body: "local", title: "Desde otra ventana" });
    notes.changed(3);
    expect(port.readPrivateNote).toHaveBeenCalledTimes(3);
  });
});

describe("private note review corrections", () => {
  it("keeps a saved reference and inner title spacing in the next revision", async () => {
    const { notes, port, document } = fixture();
    const reference = {
      artifact: "conversation_message",
      id: "01a223e3-b342-7f91-bc32-615041159999",
      revision: 1,
    } as const;
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: { ...revision(1), reference }, body: "" })),
    );
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    notes.edit(key, "title", "Preguntas ");
    expect(notePending(document(key))).toBe(false);
    notes.edit(key, "title", "Dos  espacios");
    port.savePrivateNote.mockReturnValueOnce(
      call(ok(write({ ...revision(2, "Dos  espacios"), reference }))),
    );
    await notes.save(key);
    expect(port.savePrivateNote.mock.calls[0]![1]).toMatchObject({
      title: "Dos  espacios",
      reference,
    });
  });

  it("follows a change that arrives during a read and after a subscription replacement", async () => {
    const { notes, port, document } = fixture();
    const first = deferred<Outcome<ResearchOutputs["privateNote.read"]>>();
    port.readPrivateNote.mockReturnValueOnce({ result: first.promise, cancel: vi.fn() });
    const key = notes.open(noteId)!;
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(2, "Nueva"), body: "" })),
    );
    notes.changed(2);
    first.resolve(ok({ revision: revision(1), body: "" }));
    await vi.waitFor(() => expect(document(key).title).toBe("Nueva"));
    const pending = deferred<Outcome<ResearchOutputs["privateNote.read"]>>();
    port.readPrivateNote.mockReturnValueOnce({ result: pending.promise, cancel: vi.fn() });
    notes.changed(3);
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(3, "Tercera"), body: "" })),
    );
    notes.setSubscription("subscription-b");
    pending.resolve(ok({ revision: revision(3, "Vieja"), body: "" }));
    await vi.waitFor(() => expect(document(key).title).toBe("Tercera"));
    expect(document(key).reading).toBe(false);
  });

  it("keeps loaded pages on refresh and runs overlapping list requests in order", async () => {
    const { notes, port } = fixture();
    const rows = Array.from({ length: 60 }, (_, index) => ({
      noteId: `01a223e3-b342-7f91-bc32-6150411${String(1000 + index)}`,
      revisionId: `01a223e3-b342-7f91-bc32-6150412${String(1000 + index)}`,
      title: `Nota ${String(index)}`,
      sequence: 1,
      savedAt: `2026-11-20T10:${String(59 - index).padStart(2, "0")}:00.000Z`,
    }));
    port.listPrivateNotes.mockImplementation((input) => {
      const start = input.cursor
        ? rows.findIndex((row) => row.noteId === input.cursor!.noteId) + 1
        : 0;
      const notes = rows.slice(start, start + input.count);
      const last = notes.at(-1);
      const hasMore = start + input.count < rows.length && !!last;
      return call(
        ok({
          projectId,
          notes,
          next: hasMore ? { savedAt: last.savedAt, noteId: last.noteId } : null,
          hasMore,
        }),
      );
    });
    await notes.loadList();
    expect(notes.snapshot().list.rows).toHaveLength(50);
    await notes.loadList(true);
    expect(notes.snapshot().list.rows).toHaveLength(60);
    await notes.loadList();
    expect(notes.snapshot().list.rows.map(({ noteId }) => noteId)).toEqual(
      rows.map(({ noteId }) => noteId),
    );
    // A refresh in flight keeps later requests queued: refresh first, then the next page.
    const slow = deferred<Outcome<PrivateNotePage>>();
    port.listPrivateNotes.mockReturnValueOnce({ result: slow.promise, cancel: vi.fn() });
    const older = notes.loadList();
    const first = rows[0]!;
    port.listPrivateNotes.mockReturnValueOnce(
      call(
        ok({
          projectId,
          notes: [{ ...first, title: "Solo una" }],
          next: { savedAt: first.savedAt, noteId: first.noteId },
          hasMore: true,
        }),
      ),
    );
    void notes.loadList();
    void notes.loadList(true);
    expect(notes.snapshot().list.loadingMore).toBe(true);
    slow.resolve(ok(page([])));
    await older;
    await vi.waitFor(() =>
      expect(notes.snapshot().list).toMatchObject({ loadingMore: false, status: "ready" }),
    );
    // The slow refresh empties the list, the queued refresh reads the first 50 rows from the new
    // first page, and the queued page continues from its cursor without duplicating rows.
    expect(notes.snapshot().list.rows.map(({ title }) => title)).toEqual([
      "Solo una",
      ...rows.slice(1).map(({ title }) => title),
    ]);
    expect(notes.snapshot().list.next).toBeNull();
  });

  it("rereads after discarding input whose newer revision was not loaded", async () => {
    const { notes, port, document } = fixture();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    notes.edit(key, "body", "local");
    port.readPrivateNote.mockReturnValue(
      call(ok({ revision: revision(2, "Más nueva"), body: "" })),
    );
    notes.changed(2);
    await vi.waitFor(() => expect(document(key).conflict).toBe(true));
    notes.discard(key);
    await vi.waitFor(() => expect(document(key).title).toBe("Más nueva"));
    expect(document(key)).toMatchObject({ conflict: false, body: "" });
  });
});

describe("private note round two corrections", () => {
  it("follows a change seen while loading the latest revision or while saving", async () => {
    const { notes, port, document } = fixture();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    notes.edit(key, "body", "local");
    port.savePrivateNote.mockReturnValueOnce(call(staleRevision(2)));
    await notes.save(key);
    const latest = deferred<Outcome<ResearchOutputs["privateNote.read"]>>();
    port.readPrivateNote.mockReturnValueOnce({ result: latest.promise, cancel: vi.fn() });
    const loading = notes.loadLatest(key);
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(3, "Tercera"), body: "" })),
    );
    notes.changed(3);
    latest.resolve(ok({ revision: revision(2), body: "" }));
    await loading;
    await vi.waitFor(() => expect(document(key).notice).toBe("conflict"));
    expect(document(key)).toMatchObject({ body: "local", reading: false });
    // Discarding restores the shown comparison but then reads the revision that superseded it.
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(3, "Tercera"), body: "" })),
    );
    notes.discard(key);
    await vi.waitFor(() => expect(document(key).title).toBe("Tercera"));
    expect(document(key)).toMatchObject({ conflict: false, latest: undefined });
    notes.edit(key, "body", "otra vez");
    const pending = deferred<Outcome<PrivateNoteWriteResult>>();
    port.savePrivateNote.mockReturnValueOnce({ result: pending.promise, cancel: vi.fn() });
    const saving = notes.save(key);
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(5, "Quinta"), body: "" })),
    );
    notes.changed(5);
    pending.resolve(ok(write(revision(4, "Tercera", "otra vez"))));
    await saving;
    await vi.waitFor(() => expect(document(key).title).toBe("Quinta"));
  });

  it("turns pasted controls and line separators in a title into spaces", () => {
    const { notes, document } = fixture();
    const key = notes.create()!;
    notes.edit(key, "title", "Uno\u2028dos\u000bde  tres");
    notes.validate(key, "title");
    expect(document(key).invalid).toEqual([]);
  });
});

describe("private note round three corrections", () => {
  it("refuses Discard during a compare read and replaces an idle buffer with the loaded revision", async () => {
    const { notes, port, document } = fixture();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    notes.edit(key, "body", "local");
    port.savePrivateNote.mockReturnValueOnce(call(staleRevision(2)));
    await notes.save(key);
    const latest = deferred<Outcome<ResearchOutputs["privateNote.read"]>>();
    port.readPrivateNote.mockReturnValueOnce({ result: latest.promise, cancel: vi.fn() });
    const loading = notes.loadLatest(key);
    notes.discard(key);
    expect(document(key).body).toBe("local");
    latest.resolve(ok({ revision: revision(2, "Segunda"), body: "nuevo" }));
    await loading;
    expect(document(key)).toMatchObject({ body: "local", latest: { body: "nuevo" } });
    notes.discard(key);
    expect(document(key)).toMatchObject({ body: "nuevo", title: "Segunda", latest: undefined });
    expect(notePending(document(key))).toBe(false);
  });

  it("reads a created note after confirmation when a change arrived during its creation", async () => {
    const { notes, port, document } = fixture();
    const key = notes.create()!;
    notes.edit(key, "title", "Preguntas");
    const pending = deferred<Outcome<PrivateNoteWriteResult>>();
    port.createPrivateNote.mockReturnValueOnce({ result: pending.promise, cancel: vi.fn() });
    const saving = notes.save(key);
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(2, "Editada en otra ventana"), body: "" })),
    );
    notes.changed(2);
    pending.resolve(ok(write(revision(1))));
    await saving;
    await vi.waitFor(() => expect(document(key).title).toBe("Editada en otra ventana"));
  });
});

describe("private note round four corrections", () => {
  it("drops an outdated comparison when a later save is stale", async () => {
    const { notes, port, document } = fixture();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    notes.edit(key, "body", "local");
    port.savePrivateNote.mockReturnValueOnce(call(staleRevision(2)));
    await notes.save(key);
    port.readPrivateNote.mockReturnValueOnce(call(ok({ revision: revision(2), body: "dos" })));
    await notes.loadLatest(key);
    expect(document(key).latest?.body).toBe("dos");
    port.savePrivateNote.mockReturnValueOnce(call(staleRevision(3)));
    await notes.save(key);
    expect(document(key)).toMatchObject({ conflict: true, latest: undefined, body: "local" });
  });
});

describe("private note presentation", () => {
  it("renders the privacy line, labelled fields, counts and only eligible save actions", async () => {
    const { notes, document } = fixture();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    const container = window.document.createElement("div");
    window.document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        h(PrivateNoteView, { locale: "es-AR", controller: notes, noteKey: key, subscriptionId }),
      );
    });
    expect(container.textContent).toContain(message("es-AR", "privateNote.privacy"));
    expect(container.querySelector("label")?.textContent).toBe("Título");
    expect(container.textContent).toContain("9 de 200 caracteres");
    expect(container.textContent).not.toContain(message("es-AR", "privateNote.save"));
    expect(container.querySelector('[role="status"]')?.textContent).toContain("revisión 1");
    await act(async () => {
      notes.edit(key, "title", "");
    });
    const buttons = [...container.querySelectorAll("button")].map((button) => button.textContent);
    expect(buttons).toEqual([
      message("es-AR", "privateNote.save"),
      message("es-AR", "privateNote.discard"),
    ]);
    expect(container.textContent).toContain(message("es-AR", "privateNote.unsaved"));
    // A pointer press on Save keeps focus in the field so its validation cannot move the button.
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === message("es-AR", "privateNote.save"))!
      .dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    await act(async () => {
      await notes.save(key);
    });
    const summary = container.querySelector('[role="alert"]');
    expect(summary?.textContent).toContain(message("es-AR", "privateNote.titleInvalid"));
    expect(window.document.activeElement).toBe(summary);
    expect(container.querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("lists notes newest first in Project contents with their edit state", async () => {
    const { notes, port, document } = fixture();
    port.listPrivateNotes.mockReturnValue(call(ok(page([revision(2, "Comparar cohortes")]))));
    await notes.loadList();
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).saved).toBeTruthy());
    notes.edit(key, "body", "pendiente");
    const container = window.document.createElement("div");
    window.document.body.append(container);
    const root = createRoot(container);
    const open = vi.fn();
    const create = vi.fn();
    const collectionsSnapshot = {
      scope: { projectId, conversationId: undefined },
      conversations: undefined,
    };
    const collections = {
      subscribe: () => () => {},
      snapshot: () => collectionsSnapshot,
      loadConversations: vi.fn(),
      openConversation: vi.fn(),
    };
    await act(async () => {
      root.render(
        h(ProjectExplorer, {
          collections: collections as never,
          project: { id: projectId, setupConfirmedAt: "2026-11-20T10:00:00.000Z" } as never,
          locale: "es-AR",
          memoryAvailable: false,
          memorySelected: false,
          openMemory: vi.fn(),
          revealChat: vi.fn(),
          notes: {
            list: notes.snapshot().list,
            current: noteId,
            pending: new Set([noteId]),
            open,
            create,
            retry: vi.fn(),
            more: vi.fn(),
          },
        }),
      );
    });
    const group = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === message("es-AR", "privateNote.group"),
    );
    expect(group?.getAttribute("aria-expanded")).toBe("true");
    const row = container.querySelector('[aria-current="true"]');
    expect(row?.textContent).toContain("Comparar cohortes");
    expect(row?.textContent).toContain(message("es-AR", "privateNote.unsaved"));
    await act(async () => {
      (row as HTMLButtonElement).click();
    });
    expect(open).toHaveBeenCalledWith(noteId);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe("private note presentation states", () => {
  async function mountView(notes: PrivateNotesController, key: string) {
    const container = window.document.createElement("div");
    window.document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        h(PrivateNoteView, { locale: "en-US", controller: notes, noteKey: key, subscriptionId }),
      );
    });
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((node) => node.textContent === label)!;
    const done = async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    };
    return { container, button, done };
  }
  const en = (key: Parameters<typeof message>[1]) => message("en-US", key as never);

  it("offers retry after a failed read and each recovery action for its notice", async () => {
    const { notes, port, document } = fixture();
    port.readPrivateNote.mockReturnValueOnce(call(failure("storage_failed")));
    const key = notes.open(noteId)!;
    await vi.waitFor(() => expect(document(key).readFailed).toBe(true));
    const view = await mountView(notes, key);
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
      en("privateNote.readFailed"),
    );
    await act(async () => {
      view.button(en("taskNotice.tryAgain")).click();
    });
    await vi.waitFor(() => expect(view.container.querySelector("textarea")).not.toBeNull());

    await act(async () => {
      notes.edit(key, "body", "x".repeat(20_001));
    });
    expect(view.container.querySelector(".private-note-over")).not.toBeNull();
    await act(async () => {
      notes.edit(key, "body", "local");
    });
    port.savePrivateNote.mockReturnValueOnce(call(failure("storage_failed")));
    await act(async () => {
      view.button(en("privateNote.save")).click();
    });
    expect(view.container.textContent).toContain(en("privateNote.saveFailed"));
    port.savePrivateNote.mockReturnValueOnce(call(failure("timeout")));
    await act(async () => {
      view.button(en("taskNotice.tryAgain")).click();
    });
    expect(view.container.textContent).toContain(en("privateNote.uncertain"));
    port.readPrivateNoteReceipt.mockReturnValueOnce(call(failure("operation_conflict")));
    await act(async () => {
      view.button(en("privateNote.check")).click();
    });
    await vi.waitFor(() =>
      expect(view.container.textContent).toContain(en("privateNote.saveFailed")),
    );
    port.savePrivateNote.mockReturnValueOnce(call(staleRevision(2)));
    await act(async () => {
      view.button(en("taskNotice.tryAgain")).click();
    });
    expect(view.container.textContent).toContain(en("privateNote.conflict"));
    port.readPrivateNote.mockReturnValueOnce(
      call(ok({ revision: revision(2, "Other title"), body: "other" })),
    );
    await act(async () => {
      view.button(en("privateNote.loadLatest")).click();
    });
    await vi.waitFor(() =>
      expect(view.container.querySelectorAll(".profile-saved-compare")).toHaveLength(2),
    );
    expect(view.container.textContent).toContain("Other title");
    await act(async () => {
      view.button(en("privateNote.discard")).click();
    });
    expect(view.container.querySelector<HTMLInputElement>("input")?.value).toBe("Other title");
    await view.done();
  });

  it("shows list loading, failure, retry and explicit pages in Project contents", async () => {
    const { notes } = fixture();
    const container = window.document.createElement("div");
    window.document.body.append(container);
    const root = createRoot(container);
    const retry = vi.fn();
    const more = vi.fn();
    const snapshot = { scope: { projectId, conversationId: undefined }, conversations: undefined };
    const collections = {
      subscribe: () => () => {},
      snapshot: () => snapshot,
      loadConversations: vi.fn(),
      openConversation: vi.fn(),
    };
    const render = async (list: ReturnType<typeof notes.snapshot>["list"]) =>
      act(async () => {
        root.render(
          h(ProjectExplorer, {
            collections: collections as never,
            project: { id: projectId, setupConfirmedAt: "2026-11-20T10:00:00.000Z" } as never,
            locale: "en-US",
            memoryAvailable: false,
            memorySelected: false,
            openMemory: vi.fn(),
            revealChat: vi.fn(),
            notes: {
              list,
              current: undefined,
              pending: new Set(),
              open: vi.fn(),
              create: vi.fn(),
              retry,
              more,
            },
          }),
        );
      });
    const base = { rows: [], next: null, loadingMore: false, moreFailed: false };
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((node) => node.textContent === label)!;
    await render({ ...base, status: "loading" });
    expect(container.textContent).toContain(en("privateNote.listLoading"));
    await render({ ...base, status: "ready" });
    expect(container.textContent).toContain(en("privateNote.none"));
    await render({ ...base, status: "failed" });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      en("privateNote.listFailed"),
    );
    await act(async () => {
      button(en("taskNotice.tryAgain")).click();
    });
    expect(retry).toHaveBeenCalledTimes(1);
    const next = { savedAt: "2026-11-20T10:00:00.000Z", noteId };
    await render({ ...base, status: "ready", next });
    await act(async () => {
      button(en("privateNote.loadMore")).click();
    });
    expect(more).toHaveBeenCalledTimes(1);
    await render({ ...base, status: "ready", next, loadingMore: true });
    expect(container.textContent).toContain(en("privateNote.moreLoading"));
    await act(async () => {
      button(en("privateNote.loadMore")).click();
    });
    expect(more).toHaveBeenCalledTimes(1);
    await render({ ...base, status: "ready", next, moreFailed: true });
    expect(container.textContent).toContain(en("privateNote.moreFailed"));
    await act(async () => {
      button(en("taskNotice.tryAgain")).click();
    });
    expect(more).toHaveBeenCalledTimes(2);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe("private note lifecycle across scopes", () => {
  it("reattaches the same project, recovers an interrupted create and settles every note at once", async () => {
    const { notes, port, document, lease } = fixture();
    const key = notes.create()!;
    notes.edit(key, "title", "Nueva");
    const pending = deferred<Outcome<PrivateNoteWriteResult>>();
    port.createPrivateNote.mockReturnValueOnce({ result: pending.promise, cancel: vi.fn() });
    const saving = notes.save(key);
    // The subscription is replaced while the create is in flight.
    notes.setSubscription("subscription-b");
    pending.resolve(failure("stale_generation"));
    port.readPrivateNoteReceipt.mockReturnValueOnce(
      call(ok({ projectId, operationId: "operation-1", receipt: write(revision(1, "Nueva")) })),
    );
    await saving;
    await vi.waitFor(() => expect(document(key)).toMatchObject({ noteId, notice: "saved" }));
    expect(port.readPrivateNoteReceipt).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionId: "subscription-b",
        intent: expect.objectContaining({ kind: "create", title: "Nueva" }),
      }),
    );

    notes.edit(key, "body", "sin confirmar");
    port.savePrivateNote.mockReturnValueOnce(call(failure("timeout")));
    await notes.save(key);
    // Reattaching the same project keeps the open notes and their unknown outcome.
    notes.attach(lease, "subscription-c");
    expect(document(key)).toMatchObject({ notice: "uncertain" });
    expect(document(key).intent?.operationId).toBe("operation-2");
    port.readPrivateNoteReceipt.mockReturnValueOnce(
      call(
        ok({
          projectId,
          operationId: "operation-2",
          receipt: write(revision(2, "Nueva", "sin confirmar")),
        }),
      ),
    );
    await vi.waitFor(() => expect(document(key).intent).toBeUndefined());

    const second = notes.create()!;
    notes.edit(second, "title", "Otra");
    notes.edit(key, "body", "cambio");
    port.savePrivateNote.mockReturnValueOnce(call(ok(write(revision(3, "Nueva", "cambio")))));
    port.createPrivateNote.mockReturnValueOnce(call(failure("storage_failed")));
    expect(await notes.saveAll()).toBe(false);
    expect(notePending(document(key))).toBe(false);
    notes.discardAll();
    expect(notes.snapshot().documents.map((entry) => entry.key)).toEqual([key]);
    expect(notes.clean()).toBe(true);
    await notes.loadList(true);
    expect(notes.snapshot().list.loadingMore).toBe(false);
  });

  it("starts empty for another project and ignores work after detaching", async () => {
    const { notes, port } = fixture();
    notes.create();
    const other = { projectId: "01a223e3-b342-7f91-bc32-61504115c400", isCurrent: () => true };
    const detach = notes.attach(other, "subscription-z");
    expect(notes.snapshot()).toMatchObject({ projectId: other.projectId, documents: [] });
    detach();
    expect(notes.create()).toBeUndefined();
    expect(notes.open(noteId)).toBeUndefined();
    port.listPrivateNotes.mockClear();
    await notes.loadList();
    expect(port.listPrivateNotes).not.toHaveBeenCalled();
  });
});
