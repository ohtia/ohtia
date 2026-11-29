import { describe, expect, it } from "vitest";
import {
  isPrivateNoteBody,
  isPrivateNoteIntent,
  isPrivateNotePage,
  isPrivateNoteRevision,
  isPrivateNoteTitle,
  privateNoteWriteMatches,
  researchInput,
  researchOutput,
  researchResultMatches,
  samePrivateNoteReference,
  type PrivateNoteRevision,
} from "@ohtia/contracts";

const projectId = "01a223e3-b342-7f91-bc32-61504115c4fe";
const noteId = "01a223e3-b342-7f91-bc32-61504115c4ff";
const revisionId = "01a223e3-b342-7f91-bc32-615041150002";
const parentId = "01a223e3-b342-7f91-bc32-615041150001";
const sha = "a".repeat(64);
const scope = { projectId, subscriptionId: "subscription-a" };
const reference = {
  artifact: "conversation_message",
  id: "01a223e3-b342-7f91-bc32-615041159999",
  revision: 1,
} as const;
const revision: PrivateNoteRevision = {
  projectId,
  noteId,
  revisionId,
  sequence: 2,
  parentRevisionId: parentId,
  title: "Preguntas",
  reference: null,
  savedAt: "2026-11-28T10:00:00.000Z",
  bodySha256: sha,
  author: "researcher",
};
const write = { resultId: revisionId, privateNoteChange: { revision } };
const summary = {
  noteId,
  revisionId,
  title: "Preguntas",
  sequence: 2,
  savedAt: "2026-11-28T10:00:00.000Z",
};
const descriptor = { parts: 2, bytes: 5000, sha256: sha };

describe("private note contracts", () => {
  it("bounds titles and bodies the way storage does", () => {
    expect(isPrivateNoteTitle("Ñandú 📝")).toBe(true);
    for (const title of ["", " a", "a ", "a\nb", "a b", "Café", "😀".repeat(201), 3])
      expect(isPrivateNoteTitle(title)).toBe(false);
    expect(isPrivateNoteBody("")).toBe(true);
    expect(isPrivateNoteBody("uno\n\tdos")).toBe(true);
    for (const body of ["a\rb", "a\u0000b", "x".repeat(20_001), "Café", null])
      expect(isPrivateNoteBody(body)).toBe(false);
  });

  it("validates every private note request exactly", () => {
    expect(researchInput("privateNote.list", { ...scope, cursor: null, count: 50 })).toBe(true);
    expect(
      researchInput("privateNote.list", {
        ...scope,
        cursor: { savedAt: revision.savedAt, noteId },
        count: 1,
      }),
    ).toBe(true);
    expect(researchInput("privateNote.list", { ...scope, cursor: null, count: 51 })).toBe(false);
    expect(researchInput("privateNote.list", { ...scope, cursor: { noteId }, count: 1 })).toBe(
      false,
    );
    expect(researchInput("privateNote.read", { ...scope, noteId, revisionId: null })).toBe(true);
    expect(researchInput("privateNote.read", { ...scope, noteId, revisionId: "x" })).toBe(false);
    expect(researchInput("privateNote.readPart", { ...scope, noteId, revisionId, index: 1 })).toBe(
      true,
    );
    expect(researchInput("privateNote.readPart", { ...scope, noteId, revisionId, index: 0 })).toBe(
      false,
    );
    const part = { ...scope, index: 1, count: 2, bytes: 5000, sha256: sha, text: "x" };
    expect(researchInput("privateNote.stagePart", part)).toBe(true);
    expect(researchInput("privateNote.stagePart", { ...part, bytes: 80_001 })).toBe(false);
    expect(researchInput("privateNote.stagePart", { ...part, index: 3 })).toBe(false);
    const create = { ...scope, title: "Preguntas", body: "texto", reference: null };
    expect(researchInput("privateNote.create", create)).toBe(true);
    expect(researchInput("privateNote.create", { ...create, body: descriptor, reference })).toBe(
      true,
    );
    expect(researchInput("privateNote.create", { ...create, title: " x" })).toBe(false);
    expect(
      researchInput("privateNote.create", { ...create, body: { ...descriptor, bytes: 90_000 } }),
    ).toBe(false);
    expect(researchInput("privateNote.create", { ...create, noteId })).toBe(false);
    const save = { ...create, noteId, expectedSequence: 1 };
    expect(researchInput("privateNote.save", save)).toBe(true);
    expect(researchInput("privateNote.save", { ...save, expectedSequence: 0 })).toBe(false);
    expect(
      researchInput("privateNote.save", { ...save, reference: { ...reference, revision: 2 } }),
    ).toBe(false);
    const intent = {
      kind: "save",
      noteId,
      expectedSequence: 1,
      title: "Preguntas",
      bodySha256: sha,
      reference,
    };
    expect(researchInput("privateNote.receipt", { ...scope, operationId: "op-1", intent })).toBe(
      true,
    );
    expect(
      researchInput("privateNote.receipt", {
        ...scope,
        operationId: "op-1",
        intent: { ...intent, kind: "create" },
      }),
    ).toBe(false);
  });

  it("validates every private note result and correlates it with its request", () => {
    const page = { projectId, notes: [summary], next: null, hasMore: false };
    expect(researchOutput("privateNote.list", page)).toBe(true);
    expect(
      researchOutput("privateNote.list", {
        ...page,
        next: { savedAt: summary.savedAt, noteId },
        hasMore: true,
      }),
    ).toBe(true);
    expect(researchOutput("privateNote.list", { ...page, hasMore: true })).toBe(false);
    expect(researchOutput("privateNote.list", { ...page, notes: [summary, summary] })).toBe(false);
    const list = { ...scope, cursor: null, count: 10 };
    expect(researchResultMatches("privateNote.list", list, page)).toBe(true);
    expect(researchResultMatches("privateNote.list", { ...list, count: 0 }, page)).toBe(false);
    expect(
      researchResultMatches(
        "privateNote.list",
        { ...list, cursor: { savedAt: "2026-11-27T10:00:00.000Z", noteId } },
        page,
      ),
    ).toBe(false);
    expect(
      researchResultMatches(
        "privateNote.list",
        { ...list, cursor: { savedAt: "2026-11-29T10:00:00.000Z", noteId } },
        page,
      ),
    ).toBe(true);
    expect(researchResultMatches("privateNote.list", list, { ...page, projectId: noteId })).toBe(
      false,
    );

    const read = { revision, body: "texto" };
    expect(researchOutput("privateNote.read", read)).toBe(true);
    expect(
      researchOutput("privateNote.read", {
        revision,
        body: { source: revisionId, parts: 2, bytes: 5000, sha256: sha },
      }),
    ).toBe(true);
    expect(
      researchOutput("privateNote.read", {
        revision,
        body: { source: parentId, parts: 2, bytes: 5000, sha256: sha },
      }),
    ).toBe(false);
    const readInput = { ...scope, noteId, revisionId: null };
    expect(researchResultMatches("privateNote.read", readInput, read)).toBe(true);
    expect(
      researchResultMatches("privateNote.read", { ...readInput, revisionId: parentId }, read),
    ).toBe(false);

    const partOutput = { projectId, noteId, revisionId, index: 1, text: "x" };
    expect(researchOutput("privateNote.readPart", partOutput)).toBe(true);
    expect(researchOutput("privateNote.readPart", { ...partOutput, text: "" })).toBe(false);
    expect(
      researchResultMatches(
        "privateNote.readPart",
        { ...scope, noteId, revisionId, index: 1 },
        partOutput,
      ),
    ).toBe(true);
    expect(
      researchResultMatches(
        "privateNote.readPart",
        { ...scope, noteId, revisionId, index: 2 },
        partOutput,
      ),
    ).toBe(false);
    expect(researchOutput("privateNote.stagePart", { accepted: true })).toBe(true);

    expect(researchOutput("privateNote.save", write)).toBe(true);
    expect(researchOutput("privateNote.save", { ...write, resultId: parentId })).toBe(false);
    const saveInput = {
      ...scope,
      noteId,
      expectedSequence: 1,
      title: "Preguntas",
      body: descriptor,
      reference: null,
    };
    expect(researchResultMatches("privateNote.save", saveInput, write)).toBe(true);
    expect(researchResultMatches("privateNote.save", { ...saveInput, body: "inline" }, write)).toBe(
      true,
    );
    expect(
      researchResultMatches(
        "privateNote.save",
        { ...saveInput, body: { ...descriptor, sha256: "b".repeat(64) } },
        write,
      ),
    ).toBe(false);
    expect(
      researchResultMatches("privateNote.save", { ...saveInput, expectedSequence: 2 }, write),
    ).toBe(false);
    expect(researchResultMatches("privateNote.save", { ...saveInput, title: " x" }, write)).toBe(
      false,
    );
    const first = { ...revision, sequence: 1, parentRevisionId: null };
    const created = { resultId: revisionId, privateNoteChange: { revision: first } };
    expect(
      researchResultMatches(
        "privateNote.create",
        { ...scope, title: "Preguntas", body: "texto", reference: null },
        created,
      ),
    ).toBe(true);
    expect(
      researchResultMatches(
        "privateNote.create",
        { ...scope, title: "Preguntas", body: "texto", reference },
        created,
      ),
    ).toBe(false);

    const intent = {
      kind: "save",
      noteId,
      expectedSequence: 1,
      title: "Preguntas",
      bodySha256: sha,
      reference: null,
    } as const;
    const receiptInput = { ...scope, operationId: "op-1", intent };
    const receipt = { projectId, operationId: "op-1", receipt: write };
    expect(researchOutput("privateNote.receipt", receipt)).toBe(true);
    expect(researchOutput("privateNote.receipt", { ...receipt, receipt: null })).toBe(true);
    expect(researchResultMatches("privateNote.receipt", receiptInput, receipt)).toBe(true);
    expect(
      researchResultMatches("privateNote.receipt", receiptInput, { ...receipt, receipt: null }),
    ).toBe(true);
    expect(
      researchResultMatches(
        "privateNote.receipt",
        { ...receiptInput, intent: { ...intent, bodySha256: "b".repeat(64) } },
        receipt,
      ),
    ).toBe(false);
    expect(
      researchResultMatches(
        "privateNote.receipt",
        { ...receiptInput, operationId: "op-2" },
        receipt,
      ),
    ).toBe(false);
  });

  it("checks revisions, pages, intents and reference equality", () => {
    expect(isPrivateNoteRevision(revision)).toBe(true);
    expect(isPrivateNoteRevision({ ...revision, parentRevisionId: null })).toBe(false);
    expect(isPrivateNoteRevision({ ...revision, parentRevisionId: revisionId })).toBe(false);
    expect(isPrivateNoteRevision({ ...revision, author: "agent" })).toBe(false);
    expect(isPrivateNotePage({ projectId, notes: [summary], next: null, hasMore: false }, 0)).toBe(
      false,
    );
    expect(isPrivateNoteIntent({ kind: "create", title: "x", bodySha256: sha, reference })).toBe(
      true,
    );
    expect(isPrivateNoteIntent({ kind: "delete", title: "x", bodySha256: sha, reference })).toBe(
      false,
    );
    expect(isPrivateNoteIntent(null)).toBe(false);
    expect(samePrivateNoteReference(reference, { ...reference })).toBe(true);
    expect(samePrivateNoteReference(reference, null)).toBe(false);
    expect(samePrivateNoteReference(null, null)).toBe(true);
    expect(privateNoteWriteMatches({}, projectId, undefined)).toBe(false);
    expect(
      privateNoteWriteMatches(write, projectId, {
        kind: "create",
        title: "Preguntas",
        bodySha256: sha,
        reference: null,
      }),
    ).toBe(false);
  });
});
