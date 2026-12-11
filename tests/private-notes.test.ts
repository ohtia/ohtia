import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  decodeText,
  encodeEnvelope,
  failure,
  policyId,
  researchResultMatches,
  splitText,
  staleRevision,
  type Envelope,
  type Outcome,
  type PrivateNoteReference,
  type Request,
  type ResearchInputs,
  type ResearchOperation,
  type ResearchOutputs,
} from "@ohtia/contracts";
import { ResearchService } from "../packages/utility/src/research-service.js";
import type { DurableProvider } from "../packages/utility/src/durable-provider.js";
import { bytes } from "../packages/utility/src/research.js";
import { objects } from "../packages/utility/src/migrations/0044_private_notes.mjs";
import { prePrivateNotesSql } from "../tooling/storage-legacy-consultation-fixture.mjs";
import { proposeSetup, successful } from "./fixtures/project-setup.js";
import { storageFixture } from "./fixtures/storage.js";

type Fixture = ReturnType<typeof storageFixture>;
const subscriptionId = "selected-project";
const authority = {
  protocol: 1,
  policy: policyId,
  kind: "request",
  requestId: "read",
  operationId: "query",
  windowGeneration: "window",
  serviceGeneration: "service",
} as const;
type ReadOperation =
  "privateNote.list" | "privateNote.read" | "privateNote.readPart" | "privateNote.receipt";

function read<K extends ReadOperation>(
  f: Fixture,
  operation: K,
  input: Omit<ResearchInputs[K], "subscriptionId">,
) {
  const request = { ...authority, operation, payload: { ...input, subscriptionId } } as Extract<
    Request,
    { operation: K }
  >;
  return f.store.readResearch(request) as Promise<Outcome<ResearchOutputs[K]>>;
}

async function project(f: Fixture, name: string, confirmed = true) {
  const { resultId: projectId } = successful(
    await f.store.executeResearchCommand({
      command: "project.create",
      operationId: `project-${name}`,
      payload: {},
    }),
  );
  if (confirmed) {
    const proposalId = await proposeSetup(f.store, f.raw, projectId, {
      title: "Synthetic research",
      document_language: "es-AR",
    });
    successful(
      await f.store.executeResearchCommand({
        command: "project.confirmSetup",
        operationId: `confirm-${name}`,
        payload: { proposalId },
      }),
    );
  }
  return projectId;
}

async function message(f: Fixture, projectId: string): Promise<PrivateNoteReference> {
  const { resultId: conversationId } = successful(
    await f.store.executeResearchCommand({
      command: "conversation.start",
      operationId: `conversation-${projectId}`,
      payload: { projectId, content: "A synthetic question the researcher wrote down." },
    }),
  );
  const messages = await f.store.readMessages(conversationId);
  if (!messages.ok) throw new Error("Missing synthetic message.");
  return { artifact: "conversation_message", id: messages.value[0]!.id, revision: 1 };
}

function create(
  projectId: string,
  operationId: string,
  title = "Preguntas para la directora",
  body = "",
  reference: PrivateNoteReference | null = null,
) {
  return {
    command: "privateNote.create",
    operationId,
    payload: { projectId, title, body, reference },
  } as const;
}

function save(
  projectId: string,
  noteId: string,
  expectedSequence: number,
  operationId: string,
  body: string,
  title = "Preguntas para la directora",
  reference: PrivateNoteReference | null = null,
) {
  return {
    command: "privateNote.save",
    operationId,
    payload: { projectId, noteId, expectedSequence, title, body, reference },
  } as const;
}

function sha(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function receipt(f: Fixture, command: ReturnType<typeof create> | ReturnType<typeof save>) {
  const { projectId, body, ...rest } = command.payload;
  const intent =
    command.command === "privateNote.create"
      ? { kind: "create" as const, ...rest, bodySha256: sha(body) }
      : { kind: "save" as const, ...rest, bodySha256: sha(body) };
  return read(f, "privateNote.receipt", { projectId, operationId: command.operationId, intent });
}

async function written(f: Fixture, command: ReturnType<typeof create> | ReturnType<typeof save>) {
  return successful(await f.store.executeResearchCommand(command)).privateNoteChange!.revision;
}

describe("file-backed private notes", () => {
  it("upgrades schema 43, creates a note before any corpus and reopens it after restart", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await project(f, "legacy");
    await f.store.close();
    const prior = f.raw();
    prior.exec(prePrivateNotesSql);
    expect(prior.pragma("user_version", { simple: true })).toBe(43);
    prior.close();
    await f.store.open();
    const opening = create(projectId, "new-note", "Ñandú 📝", "Primera línea\n\tsangría");
    const first = await written(f, opening);
    expect(first).toMatchObject({
      projectId,
      sequence: 1,
      parentRevisionId: null,
      title: "Ñandú 📝",
      reference: null,
      author: "researcher",
      bodySha256: sha("Primera línea\n\tsangría"),
    });
    const { noteId } = first;
    const body = "é".repeat(19_999) + "\n";
    const edit = save(projectId, noteId, 1, "long-save", body);
    const saved = successful(await f.store.executeResearchCommand(edit));
    await f.store.close();
    const upgraded = f.raw();
    expect(upgraded.pragma("user_version", { simple: true })).toBe(47);
    expect(upgraded.pragma("foreign_key_check")).toEqual([]);
    upgraded.close();
    await f.store.open();
    expect(await written(f, opening)).toEqual(first);
    expect(successful(await receipt(f, edit)).receipt).toEqual(saved);
    expect(await f.store.executeResearchCommand(edit)).toEqual({ ok: true, value: saved });
    expect(
      await f.store.executeResearchCommand({
        ...edit,
        payload: { ...edit.payload, title: "Otro título" },
      }),
    ).toEqual(failure("operation_conflict"));
    const current = successful(
      await read(f, "privateNote.read", { projectId, noteId, revisionId: null }),
    );
    expect(current.revision).toMatchObject({
      revisionId: saved.resultId,
      parentRevisionId: first.revisionId,
      sequence: 2,
    });
    const parts = splitText(body);
    expect(current.body).toEqual({
      source: saved.resultId,
      parts: parts.length,
      bytes: Buffer.byteLength(body),
      sha256: sha(body),
    });
    for (const [offset, expected] of parts.entries()) {
      const part = successful(
        await read(f, "privateNote.readPart", {
          projectId,
          noteId,
          revisionId: saved.resultId,
          index: offset + 1,
        }),
      );
      expect(part.text).toBe(expected);
    }
    expect(
      successful(
        await read(f, "privateNote.read", { projectId, noteId, revisionId: first.revisionId }),
      ),
    ).toEqual({ revision: first, body: "Primera línea\n\tsangría" });
  });

  it("rejects a stale save from a second window and keeps both confirmed revisions", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await project(f, "windows");
    const { noteId } = await written(f, create(projectId, "windows-create"));
    const left = save(projectId, noteId, 1, "left", "Texto de la primera ventana");
    const right = save(projectId, noteId, 1, "right", "Texto de la segunda ventana");
    const [accepted, busy] = await Promise.all([
      f.store.executeResearchCommand(left),
      f.store.executeResearchCommand(right),
    ]);
    const head = successful(accepted);
    expect(busy).toEqual(failure("busy"));
    expect(await f.store.executeResearchCommand(right)).toEqual(staleRevision(2));
    expect(successful(await receipt(f, right)).receipt).toBeNull();
    await f.store.close();
    await f.store.open();
    expect(await f.store.executeResearchCommand(left)).toEqual({ ok: true, value: head });
    const next = save(projectId, noteId, 2, "right-again", "Texto de la segunda ventana");
    expect((await written(f, next)).sequence).toBe(3);
    expect(
      successful(
        await read(f, "privateNote.read", { projectId, noteId, revisionId: head.resultId }),
      ).body,
    ).toBe("Texto de la primera ventana");
  });

  it("refuses out-of-scope, unbounded and foreign references and rolls failed receipts back", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await project(f, "one");
    const secondProject = await project(f, "two");
    const pending = await project(f, "pending", false);
    expect(await f.store.executeResearchCommand(create(pending, "before-setup"))).toEqual(
      failure("project_in_setup"),
    );
    for (const [title, body] of [
      ["", ""],
      [" leading", ""],
      ["line\nbreak", ""],
      ["😀".repeat(201), ""],
      ["Café", ""],
      ["Valid", "x".repeat(20_001)],
      ["Valid", "carriage\rreturn"],
      ["Valid", "null\0byte"],
    ] as const) {
      expect(
        await f.store.executeResearchCommand(create(projectId, "invalid", title, body)),
      ).toEqual(failure("invalid_message"));
    }
    const foreign = await message(f, secondProject);
    expect(
      await f.store.executeResearchCommand(create(projectId, "foreign", "Valid", "", foreign)),
    ).toEqual(failure("record_not_found"));
    const own = await message(f, projectId);
    const linked = await written(
      f,
      create(projectId, "linked", "😀".repeat(200), "x".repeat(20_000), own),
    );
    expect(linked.reference).toEqual(own);
    const other = await written(f, create(secondProject, "other-note"));
    const { noteId } = linked;
    expect(
      await read(f, "privateNote.read", { projectId: secondProject, noteId, revisionId: null }),
    ).toEqual(failure("record_not_found"));
    expect(
      await read(f, "privateNote.read", { projectId, noteId, revisionId: other.revisionId }),
    ).toEqual(failure("record_not_found"));
    expect(
      await f.store.executeResearchCommand(save(projectId, other.noteId, 1, "cross", "texto")),
    ).toEqual(failure("record_not_found"));
    const valid = save(projectId, noteId, 1, "valid", "texto válido", "Título", own);
    const sql = f.raw();
    try {
      sql.exec(
        "CREATE TRIGGER fail_note_receipt BEFORE INSERT ON command_receipts WHEN NEW.command LIKE 'privateNote.%' BEGIN SELECT RAISE(ABORT,'Synthetic failure'); END",
      );
      expect(await f.store.executeResearchCommand(create(projectId, "failed-create"))).toEqual(
        failure("storage_failed"),
      );
      expect(await f.store.executeResearchCommand(valid)).toEqual(failure("storage_failed"));
      expect(sql.prepare("SELECT count(*) FROM private_notes").pluck().get()).toBe(2);
      expect(sql.prepare("SELECT count(*) FROM private_note_revisions").pluck().get()).toBe(2);
      expect(successful(await receipt(f, valid)).receipt).toBeNull();
      sql.exec("DROP TRIGGER fail_note_receipt");
      sql.exec(`
        CREATE TABLE synthetic_failed_commit (
          note_id BLOB NOT NULL REFERENCES private_notes(id) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TRIGGER fail_note_commit AFTER INSERT ON command_receipts
          WHEN NEW.operation_id='valid'
        BEGIN INSERT INTO synthetic_failed_commit VALUES (X'00'); END;
      `);
      expect(await f.store.executeResearchCommand(valid)).toEqual(failure("uncertain"));
      expect(successful(await receipt(f, valid)).receipt).toBeNull();
      expect(sql.prepare("SELECT count(*) FROM private_note_revisions").pluck().get()).toBe(2);
      sql.exec("DROP TRIGGER fail_note_commit; DROP TABLE synthetic_failed_commit");
      const committed = successful(await f.store.executeResearchCommand(valid));
      expect(successful(await receipt(f, valid)).receipt).toEqual(committed);
      expect(() =>
        sql
          .prepare("UPDATE private_notes SET current_revision_id=? WHERE id=?")
          .run(bytes(other.revisionId), bytes(noteId)),
      ).toThrow();
      expect(() =>
        sql
          .prepare("UPDATE private_note_revisions SET body='changed' WHERE id=?")
          .run(bytes(committed.resultId)),
      ).toThrow();
      expect(() =>
        sql.prepare("DELETE FROM private_notes WHERE id=?").run(bytes(noteId)),
      ).toThrow();
      // Damage only the retained hash so a read cannot trust the row.
      sql.exec("DROP TRIGGER private_note_revision_update");
      sql
        .prepare("UPDATE private_note_revisions SET body_sha256=zeroblob(32) WHERE id=?")
        .run(bytes(committed.resultId));
      sql.exec(objects.private_note_revision_update);
      expect(await read(f, "privateNote.read", { projectId, noteId, revisionId: null })).toEqual(
        failure("storage_failed"),
      );
    } finally {
      sql.close();
    }
  });

  it("lists the newest notes first in bounded pages and correlates exact results at the port", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const f = storageFixture();
      await f.store.open();
      const projectId = await project(f, "pages");
      const notes = [];
      for (let index = 0; index < 5; index++) {
        vi.setSystemTime(new Date(Date.UTC(2026, 10, 20 + index)));
        notes.push(await written(f, create(projectId, `note-${index}`, `Nota ${index}`)));
      }
      vi.setSystemTime(new Date(Date.UTC(2026, 10, 28)));
      const edited = await written(
        f,
        save(projectId, notes[0]!.noteId, 1, "edit-0", "nuevo", "Nota 0"),
      );
      const order = [
        edited.noteId,
        ...notes
          .slice(1)
          .reverse()
          .map(({ noteId }) => noteId),
      ];
      const first = successful(
        await read(f, "privateNote.list", { projectId, cursor: null, count: 2 }),
      );
      expect(first.notes.map(({ noteId }) => noteId)).toEqual(order.slice(0, 2));
      expect(first.hasMore).toBe(true);
      expect(first.notes[0]).toEqual({
        noteId: edited.noteId,
        revisionId: edited.revisionId,
        title: "Nota 0",
        sequence: 2,
        savedAt: "2026-11-28T00:00:00.000Z",
      });
      const rest = successful(
        await read(f, "privateNote.list", { projectId, cursor: first.next, count: 50 }),
      );
      expect(rest).toMatchObject({ next: null, hasMore: false });
      expect([...first.notes, ...rest.notes].map(({ noteId }) => noteId)).toEqual(order);
      const input = {
        projectId,
        subscriptionId,
        noteId: edited.noteId,
        revisionId: edited.revisionId,
      };
      const request = { ...authority, operation: "privateNote.read", payload: input } as const;
      expect(decodeText(successful(encodeEnvelope(request)))).toEqual({ ok: true, value: request });
      const result = successful(await read(f, "privateNote.read", input));
      expect(
        decodeText(
          successful(
            encodeEnvelope({ ...request, kind: "result", payload: { ok: true, value: result } }),
          ),
        ).ok,
      ).toBe(true);
      expect(researchResultMatches(request.operation, input, result)).toBe(true);
      expect(
        researchResultMatches(request.operation, input, { ...result, revision: notes[1] }),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("stages a long body, publishes only to the owning project and keeps notes out of agent paths", async () => {
  const f = storageFixture();
  await f.store.open();
  const projectId = await project(f, "viewing");
  const foreign = await project(f, "foreign");
  const wire: Envelope[] = [];
  const service = new ResearchService(
    f.store,
    "service",
    (envelope) => {
      wire.push(successful(decodeText(successful(encodeEnvelope(envelope)))));
    },
    { pump: vi.fn() } as unknown as DurableProvider,
    vi.fn(),
  );
  async function send<K extends ResearchOperation>(
    operation: K,
    payload: ResearchInputs[K],
    operationId: string,
    windowGeneration = "window",
  ) {
    const request = {
      ...authority,
      operation,
      requestId: `req-${operationId}-${wire.length}`,
      windowGeneration,
      operationId,
      payload,
    } as Extract<Request, { operation: K }>;
    await service.dispatch(request);
    const response = wire.findLast(
      (event) => event.kind === "result" && event.requestId === request.requestId,
    );
    if (!response || response.kind !== "result") throw new Error("Missing research response.");
    return response.payload as Outcome<ResearchOutputs[K]>;
  }
  const scope = { projectId, subscriptionId };
  const changes = () =>
    wire.filter(
      (event) =>
        event.kind === "event" &&
        event.topic === "research" &&
        event.payload.kind === "changed" &&
        event.payload.record === "privateNote",
    );
  successful(await send("research.subscribe", { ...scope, conversationId: null }, "observing"));
  successful(
    await send(
      "research.subscribe",
      { ...scope, projectId: foreign, conversationId: null },
      "foreign",
      "foreign-window",
    ),
  );
  const created = successful(
    await send(
      "privateNote.create",
      { ...scope, title: "Idea", body: "Corta", reference: null },
      "create-view",
    ),
  ).privateNoteChange.revision;
  expect(changes()).toMatchObject([
    { subscriptionId, windowGeneration: "window", payload: { id: projectId, revision: 1 } },
  ]);
  const body = "Texto largo de la nota. ".repeat(400);
  const parts = splitText(body);
  const digest = sha(body);
  for (const [index, text] of parts.entries())
    successful(
      await send(
        "privateNote.stagePart",
        {
          ...scope,
          index: index + 1,
          count: parts.length,
          bytes: Buffer.byteLength(body),
          sha256: digest,
          text,
        },
        "long-save",
      ),
    );
  const edit = {
    ...scope,
    noteId: created.noteId,
    expectedSequence: 1,
    title: "Idea",
    body: { parts: parts.length, bytes: Buffer.byteLength(body), sha256: digest },
    reference: null,
  };
  const saved = successful(await send("privateNote.save", edit, "long-save"));
  expect(saved.privateNoteChange.revision).toMatchObject({ sequence: 2, bodySha256: digest });
  expect(researchResultMatches("privateNote.save", edit, saved)).toBe(true);
  expect(changes()).toHaveLength(2);
  // A lost acknowledgement replays the recorded result without staged parts.
  expect(successful(await send("privateNote.save", edit, "long-save"))).toEqual(saved);
  expect(changes()).toHaveLength(2);
  expect(
    await send("privateNote.list", { ...scope, projectId: foreign, cursor: null, count: 10 }, "x"),
  ).toEqual(failure("unauthorized"));
  // Restrict note references to the storage and command/read paths, including migrations.
  // The profile review migration imports the previous receipt-command trigger.
  const source = path.resolve("packages/utility/src");
  const readers = fs
    .readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.(?:ts|mjs)$/.test(name))
    .filter((name) =>
      /private_note|private-notes\.js|privateNote/.test(
        fs.readFileSync(path.join(source, name), "utf8"),
      ),
    )
    .sort();
  expect(readers).toEqual([
    "migrations/0044_private_notes.mjs",
    "migrations/0045_profile_reviews.mjs",
    "private-notes.ts",
    "research-reads.ts",
    "research-service.ts",
    "research.ts",
    "storage.ts",
  ]);
});
