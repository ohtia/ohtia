import { useLayoutEffect, useState } from "react";
import type {
  FoundationPort,
  PortCall,
  PrivateNoteRevision,
} from "../../packages/contracts/dist/index.js";
import { PrivateNoteView } from "../../packages/renderer/src/private-note-view.js";
import {
  PrivateNotesController,
  type PrivateNotePort,
} from "../../packages/renderer/src/private-notes-controller.js";

const projectId = "01a223e3-b342-7f91-bc32-61504115c4fe";
const noteId = "01a223e3-b342-7f91-bc32-61504115c4ff";
const title = "지도교수에게 물을 질문 · Questions for the supervisor";
const body =
  "2장에 예비 인터뷰를 넣을 수 있을까요?\nCan chapter 2 include the pilot interviews, or do they belong in an appendix?";
const revision: PrivateNoteRevision = {
  projectId,
  noteId,
  revisionId: "01a223e3-b342-7f91-bc32-615041150001",
  sequence: 3,
  parentRevisionId: "01a223e3-b342-7f91-bc32-615041150000",
  title,
  reference: null,
  savedAt: "2026-11-27T14:05:00.000Z",
  bodySha256: "0".repeat(64),
  author: "researcher",
};
function resolved<T>(value: T): PortCall<T> {
  return { result: Promise.resolve({ ok: true, value }), cancel() {} };
}
// A synthetic port: reads return the fixture, and saves never settle so no data leaves the page.
const port = {
  listPrivateNotes: () => resolved({ projectId, notes: [], next: null, hasMore: false }),
  readPrivateNote: () => resolved({ revision, body }),
  readPrivateNotePart: () => resolved({ projectId, noteId, revisionId: "", index: 1, text: "" }),
  stagePrivateNotePart: () => resolved({ accepted: true as const }),
  createPrivateNote: () => ({ result: new Promise(() => {}), cancel() {} }),
  savePrivateNote: () => ({ result: new Promise(() => {}), cancel() {} }),
  readPrivateNoteReceipt: () => resolved({ projectId, operationId: "", receipt: null }),
} as unknown as PrivateNotePort & Partial<FoundationPort>;

export function PrivateNoteSpecimen() {
  const query = new URLSearchParams(location.search);
  const locale = query.get("locale") === "ko-KR" ? "ko-KR" : "en-US";
  const appearance = query.get("appearance") === "dark" ? "dark" : "light";
  const [notes] = useState(() => {
    const controller = new PrivateNotesController(port);
    controller.attach({ projectId, isCurrent: () => true }, "catalog-subscription");
    return controller;
  });
  const [key] = useState(() => notes.open(noteId) ?? noteId);
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dataset.appearance = appearance;
  }, [appearance, locale]);
  return (
    <main>
      <PrivateNoteView
        locale={locale}
        controller={notes}
        noteKey={key}
        subscriptionId="catalog-subscription"
      />
    </main>
  );
}
