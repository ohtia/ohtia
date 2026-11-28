import { expect } from "@playwright/test";

/** Exercise the shipped renderer bridge and privileged utility with a synthetic private note. */
export async function verifyPackagedPrivateNotes(page, input) {
  const result = await page.evaluate(async ({ projectId, otherProjectId, subscriptionId }) => {
    const port = window.ohtia.foundation;
    const scope = { projectId, subscriptionId };
    const title = "Packaged private note";
    const created = await port.createPrivateNote(crypto.randomUUID(), {
      ...scope,
      title,
      body: "Before any corpus.",
      reference: null,
    }).result;
    if (!created.ok) return { created };
    const { noteId } = created.value.privateNoteChange.revision;
    const body = "Línea privada. ".repeat(400);
    const buffer = new TextEncoder().encode(body);
    const sha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const operationId = crypto.randomUUID();
    const parts = [];
    for (let offset = 0, part = ""; offset < body.length; offset++) {
      const next = part + body[offset];
      if (new TextEncoder().encode(next).length > 4096) {
        parts.push(part);
        part = body[offset];
      } else part = next;
      if (offset === body.length - 1) parts.push(part);
    }
    for (const [index, text] of parts.entries()) {
      const uploaded = await port.stagePrivateNotePart(operationId, {
        ...scope,
        text,
        index: index + 1,
        count: parts.length,
        bytes: buffer.length,
        sha256,
      }).result;
      if (!uploaded.ok) return { created, uploaded };
    }
    const save = { ...scope, noteId, expectedSequence: 1, title, reference: null };
    const payload = { ...save, body: { parts: parts.length, bytes: buffer.length, sha256 } };
    const [saved, raced] = await Promise.all([
      port.savePrivateNote(operationId, payload).result,
      port.savePrivateNote(crypto.randomUUID(), { ...save, body: "From another window." }).result,
    ]);
    const winner = saved.ok ? saved : raced;
    const stale = await port.savePrivateNote(crypto.randomUUID(), {
      ...save,
      body: "Stale second window.",
    }).result;
    const read = await port.readPrivateNote({ ...scope, noteId, revisionId: null }).result;
    const replay = await port.savePrivateNote(operationId, payload).result;
    const receipt = await port.readPrivateNoteReceipt({
      ...scope,
      operationId,
      intent: {
        kind: "save",
        noteId,
        expectedSequence: 1,
        title,
        bodySha256: sha256,
        reference: null,
      },
    }).result;
    const cross = await port.readPrivateNote({
      ...scope,
      projectId: otherProjectId,
      noteId,
      revisionId: null,
    }).result;
    const listing = await port.listPrivateNotes({ ...scope, cursor: null, count: 10 }).result;
    return { created, saved, raced, winner, stale, read, replay, receipt, cross, listing, noteId };
  }, input);
  expect(result.created).toMatchObject({
    ok: true,
    value: { privateNoteChange: { revision: { sequence: 1, author: "researcher" } } },
  });
  // Exactly one of the two concurrent saves of revision 1 commits; the other is stale or busy.
  expect([result.saved.ok, result.raced.ok].filter(Boolean)).toHaveLength(1);
  const loser = result.saved.ok ? result.raced : result.saved;
  expect(["stale_revision", "busy"]).toContain(loser.error.code);
  expect(result.stale).toMatchObject({ ok: false, error: { code: "stale_revision" } });
  expect(result.read).toMatchObject({
    ok: true,
    value: { revision: { sequence: 2, revisionId: result.winner.value.resultId } },
  });
  if (result.saved.ok) {
    expect(result.replay).toEqual(result.saved);
    expect(result.receipt).toMatchObject({ ok: true, value: { receipt: result.saved.value } });
    expect(result.read.value.body).toMatchObject({ source: result.saved.value.resultId });
  } else {
    expect(result.receipt).toMatchObject({ ok: true, value: { receipt: null } });
  }
  expect(result.cross).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(result.listing).toMatchObject({
    ok: true,
    value: { notes: [{ noteId: result.noteId, sequence: 2 }], hasMore: false },
  });
  return {
    noCorpusCreate: true,
    scopedRead: true,
    chunkedTransport: true,
    concurrentConflict: true,
    durableReceipt: true,
  };
}
