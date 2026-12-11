import { seedDefaultModel } from "./fixtures/storage.js";
import { preConsultationSql, legacyTaskInitialFrom20Sql } from "./fixtures/storage.js";
import { objects as setupReceiptObjects } from "../packages/utility/src/migrations/0015_project_setup.mjs";
import { objects as composerReceiptObjects } from "../packages/utility/src/migrations/0014_message_composer.mjs";
import { objects as exitReceiptObjects } from "../packages/utility/src/migrations/0012_application_exit.mjs";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ServiceConnections,
  decodeDevelopmentAction,
  decodeDevelopmentReport,
  decodeDiagnosticEvent,
  makeDiagnosticRecord,
  type ConnectionState,
  type Outcome,
  type ProviderDispatchMessage,
  type ProviderResult,
  type DiagnosticEvent,
} from "../packages/contracts/src/index.js";
import { TaskTransaction } from "../packages/utility/src/tasks.js";
import { createStatusService } from "../packages/utility/dist/index.js";
import { DurableProvider } from "../packages/utility/src/durable-provider.js";
import { parseDevelopmentSwitches } from "../packages/main/src/development-command.js";
import { Migrator } from "../packages/utility/node_modules/kysely/dist/migration/index.js";
import {
  legacyTaskInitialSql,
  preTaskNoticeSql,
  Database,
  storageFixture,
} from "./fixtures/storage.js";

function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome.value;
}
async function setup() {
  const fixture = storageFixture();
  await fixture.store.open();
  const generation = "blocked-task-generation";
  const connections = new ServiceConnections();
  const state = (next: ConnectionState) => {
    connections.receive({
      kind: "connection_state",
      generation,
      snapshot: {
        connection: "chatgpt",
        state: next,
        reason: null,
        probing: false,
        probe_id: null,
        model_list_revision: 1,
        model_count: 1,
      },
    });
  };
  state("connected");
  connections.receive({
    kind: "connection_models",
    generation,
    page: {
      connection: "chatgpt",
      model_list_revision: 1,
      models: [{ id: "test-model", name: "Test model" }],
      nextCursor: 1,
      hasMore: false,
    },
  });
  const context = { generation, connections, mode: "development" as const };
  fixture.store.setTaskContext(context);
  seedDefaultModel(fixture.raw, "test-model", "Test model");
  let sequence = 0;
  const project = () =>
    fixture.store.executeResearchCommand({
      command: "development.createProject",
      operationId: `project-${++sequence}`,
      payload: {},
    });
  const projectId = value(await project()).resultId;
  const start = async (id = projectId) =>
    value(
      await fixture.store.executeResearchCommand({
        command: "conversation.start",
        operationId: `start-${++sequence}`,
        payload: { projectId: id, content: `Synthetic question ${sequence}` },
      }),
    ).resultId;
  const append = (id: string) =>
    fixture.store.executeResearchCommand({
      command: "message.append",
      operationId: `append-${++sequence}`,
      payload: { conversationId: id, content: `Synthetic follow-up ${sequence}` },
    });
  const prepare = async () => value(await fixture.store.prepareTask())?.dispatch ?? null;
  const result = (dispatch: ProviderDispatchMessage, outcome: ProviderResult) =>
    fixture.store.recordTaskEvent(
      dispatch.request.attempt,
      { type: "result", sequence: 1, result: outcome },
      "",
    );
  const resume = (operationId = `resume-${++sequence}`) =>
    fixture.store.executeResearchCommand({
      command: "usagePause.resume",
      operationId,
      payload: { connection: "chatgpt" },
    });
  const continueAll = (operationId = `continue-${++sequence}`) =>
    fixture.store.executeResearchCommand({ command: "task.continueAll", operationId, payload: {} });
  const rows = () => {
    const db = fixture.raw();
    try {
      return db
        .prepare(
          "SELECT state,blocking_reason,conversation_id,state_revision,reply_position FROM tasks ORDER BY created_at,id",
        )
        .all() as {
        state: string;
        blocking_reason: string | null;
        conversation_id: Buffer;
        state_revision: number;
        reply_position: number | null;
      }[];
    } finally {
      db.close();
    }
  };
  return {
    ...fixture,
    generation,
    connections,
    state,
    context,
    project,
    start,
    append,
    prepare,
    result,
    resume,
    continueAll,
    rows,
  };
}
const exhausted: ProviderResult = {
  status: "failed",
  reason: "usage_limit_reached",
  dispatched: true,
};

describe("blocked work and connection usage pauses", () => {
  it.each(["disconnected", "connecting", "expired", "error"] as const)(
    "blocks queued and new tasks while %s and requeues in order",
    async (unavailable) => {
      const f = await setup();
      await f.start();
      const running = (await f.prepare())!;
      await f.start();
      f.state(unavailable);
      value(await f.store.reconcileTaskConnections());
      await f.start();
      expect(f.rows().map((t) => [t.state, t.blocking_reason])).toEqual([
        ["running", null],
        ["blocked", "connection_disabled"],
        ["blocked", "connection_disabled"],
      ]);
      expect(await f.prepare()).toBeNull();
      f.state("connected");
      // Observe committed revision deltas on the actual SQLite transaction boundary.
      const original = Database.prototype.prepare;
      let baseline = new Map<string, number>();
      const deltas: number[] = [];
      const snapshot = (db: InstanceType<typeof Database>) =>
        new Map(
          (
            original.call(db, "SELECT hex(id) AS id,state_revision FROM tasks").all() as {
              id: string;
              state_revision: number;
            }[]
          ).map((row) => [row.id, row.state_revision]),
        );
      const statements = vi
        .spyOn(Database.prototype, "prepare")
        .mockImplementation(function (query) {
          const statement = original.call(this, query);
          if (query === "BEGIN IMMEDIATE" || query === "COMMIT") {
            const run = statement.run.bind(statement);
            statement.run = (...parameters: unknown[]) => {
              if (query === "COMMIT") {
                const current = snapshot(this);
                deltas.push(
                  Math.max(
                    ...[...current].map(
                      ([id, revision]) => revision - (baseline.get(id) ?? revision),
                    ),
                  ),
                );
              }
              const result = run(...parameters);
              if (query === "BEGIN IMMEDIATE") baseline = snapshot(this);
              return result;
            };
          }
          return statement;
        });
      const next = (await f.prepare())!;
      statements.mockRestore();
      expect(deltas).toEqual([1, 1]);
      expect(next.request.project).toBe(running.request.project);
      expect(next.request.input[0]!.text).toBe("Synthetic question 3");
      expect(f.rows().map((t) => t.state)).toEqual(["running", "running", "queued"]);
    },
  );
  it("opens one pause atomically, holds every project, coalesces and resumes through stable receipts", async () => {
    const f = await setup();
    const firstConversation = await f.start();
    const first = (await f.prepare())!;
    const otherProject = value(await f.project()).resultId;
    await f.start(otherProject);
    value(await f.result(first, exhausted));
    const waitingConversation = await f.start();
    value(await f.append(waitingConversation));
    expect(f.rows().map((t) => [t.state, t.blocking_reason])).toEqual([
      ["failed", null],
      ["blocked", "usage_limit_reached"],
      ["cancelled", null],
      ["blocked", "usage_limit_reached"],
    ]);
    expect(await f.prepare()).toBeNull();
    const before = f.rows();
    const db = f.raw();
    // Failure recording and queue holds must be one transaction, not separate writes.
    expect(
      db.prepare("SELECT count(*) FROM usage_limit_pauses WHERE resumed_at IS NULL").pluck().get(),
    ).toBe(1);
    const pause = db.prepare("SELECT * FROM usage_limit_pauses").get() as {
      source_attempt_id: Buffer;
    };
    expect(pause.source_attempt_id.toString("hex")).toBe(first.request.attempt.replaceAll("-", ""));
    const receipt = value(await f.resume("resume-once"));
    expect(value(await f.resume("resume-once"))).toEqual(receipt);
    const noChange = f.rows();
    expect(value(await f.resume("resume-after-close"))).not.toEqual(receipt);
    expect(f.rows()).toEqual(noChange);
    expect(db.prepare("SELECT resumed_by_operation_id FROM usage_limit_pauses").pluck().get()).toBe(
      "resume-once",
    );
    expect(
      db
        .prepare("SELECT count(*) FROM command_receipts WHERE command='usagePause.resume'")
        .pluck()
        .get(),
    ).toBe(2);
    expect(
      f
        .rows()
        .filter((t) => t.state === "queued")
        .map((t) => t.conversation_id),
    ).toEqual(before.filter((t) => t.state === "blocked").map((t) => t.conversation_id));
    expect((await f.prepare())!.request.project).toBe(otherProject);
    expect((await f.prepare())!.request.input.at(-1)!.text).toContain("Synthetic follow-up");
    expect(firstConversation).toBeTruthy();
    db.close();
  });
  it("atomically preserves partial replies, pause holds and one revision per task when a usage failure coalesces waiting work", async () => {
    const f = await setup();
    const id = await f.start();
    const dispatch = (await f.prepare())!;
    value(await f.append(id));
    const before = f.rows();
    const db = f.raw();
    const conversationRevision = db
      .prepare(
        "SELECT revision FROM conversations WHERE id=(SELECT conversation_id FROM tasks LIMIT 1)",
      )
      .pluck()
      .get() as number;
    db.exec(
      "CREATE TRIGGER reject_failure BEFORE UPDATE ON tasks WHEN NEW.state='failed' BEGIN SELECT RAISE(ABORT,'Synthetic finalization failure'); END",
    );
    const result = () =>
      f.store.recordTaskEvent(
        dispatch.request.attempt,
        { type: "result", sequence: 1, result: exhausted },
        "Synthetic partial reply",
      );
    expect(await result()).toMatchObject({ ok: false, error: { code: "storage_failed" } });
    expect(f.rows()).toEqual(before);
    expect(db.prepare("SELECT count(*) FROM usage_limit_pauses").pluck().get()).toBe(0);
    expect(
      db.prepare("SELECT count(*) FROM messages WHERE author_kind='agent'").pluck().get(),
    ).toBe(0);
    db.exec("DROP TRIGGER reject_failure");
    value(await result());
    expect(f.rows().map((t) => [t.state, t.blocking_reason, t.state_revision])).toEqual([
      ["failed", null, before[0]!.state_revision + 1],
      ["cancelled", null, before[1]!.state_revision + 1],
      ["blocked", "usage_limit_reached", 1],
    ]);
    expect(
      db
        .prepare(
          "SELECT revision FROM conversations WHERE id=(SELECT conversation_id FROM tasks LIMIT 1)",
        )
        .pluck()
        .get(),
    ).toBe(conversationRevision + 1);
    expect(db.prepare("SELECT content FROM messages WHERE author_kind='agent'").pluck().get()).toBe(
      "Synthetic partial reply",
    );
    db.close();
  });
  it("serializes transient connection reports with the task transactions before a later reconnect", async () => {
    const f = await setup();
    await f.start();
    await f.prepare();
    await f.start();
    const db = f.raw();
    db.exec(
      "UPDATE application_preferences SET value=json_set(value,'$.max_concurrent_inference',1),revision=revision+1 WHERE key='execution_limits'",
    );
    db.close();
    const observed: (string | null)[] = [];
    const reconcile = f.store.reconcileTaskConnections.bind(f.store);
    vi.spyOn(f.store, "reconcileTaskConnections").mockImplementation(async () => {
      const result = await reconcile();
      observed.push(f.rows().at(-1)!.blocking_reason);
      return result;
    });
    const service = createStatusService(
      f.generation,
      "en-US",
      () => {},
      f.store,
      undefined,
      "development",
    );
    service.activate("en-US");
    for (const state of ["connected", "connecting", "connected"]) {
      service.receive(
        JSON.stringify({
          kind: "connection_state",
          generation: f.generation,
          snapshot: {
            connection: "chatgpt",
            state,
            reason: null,
            probing: false,
            probe_id: null,
            model_list_revision: state === "connected" ? 1 : null,
            model_count: state === "connected" ? 1 : 0,
          },
        }),
      );
      if (state === "connected")
        service.receive(
          JSON.stringify({
            kind: "connection_models",
            generation: f.generation,
            page: {
              connection: "chatgpt",
              model_list_revision: 1,
              models: [{ id: "test-model", name: "Test model" }],
              nextCursor: 1,
              hasMore: false,
            },
          }),
        );
    }
    await service.drain();
    expect(observed).toContain("connection_disabled");
    expect(observed.at(-1)).toBeNull();
    expect(f.rows().at(-1)!.state).toBe("queued");
    service.dispose();
  });
  it("requires explicit resumption again when the plan is still exhausted and never retries dispatched work", async () => {
    const f = await setup();
    for (let n = 0; n < 5; n++) await f.start();
    const a = (await f.prepare())!;
    const b = (await f.prepare())!;
    value(await f.result(a, exhausted));
    value(await f.result(b, exhausted));
    value(await f.resume());
    const c = (await f.prepare())!;
    const d = (await f.prepare())!;
    value(await f.result(c, exhausted));
    value(await f.result(d, exhausted));
    expect(await f.prepare()).toBeNull();
    const db = f.raw();
    expect(db.prepare("SELECT count(*) FROM usage_limit_pauses").pluck().get()).toBe(2);
    expect(
      db.prepare("SELECT count(*) FROM usage_limit_pauses WHERE resumed_at IS NULL").pluck().get(),
    ).toBe(1);
    expect(db.prepare("SELECT max(attempt_number) FROM attempts").pluck().get()).toBe(1);
    expect(f.rows().at(-1)).toMatchObject({
      state: "blocked",
      blocking_reason: "usage_limit_reached",
    });
    db.close();
  });
  it("preserves an open plan pause across disconnect, reconnect, command replay and process restart", async () => {
    const f = await setup();
    await f.start();
    const a = (await f.prepare())!;
    await f.start();
    value(await f.result(a, exhausted));
    f.state("disconnected");
    value(await f.store.reconcileTaskConnections());
    expect(f.rows().at(-1)!.blocking_reason).toBe("connection_disabled");
    await f.store.close(true);
    await f.store.open();
    seedDefaultModel(f.raw, "test-model");
    f.state("connected");
    value(await f.store.reconcileTaskConnections());
    expect(f.rows().at(-1)!.blocking_reason).toBe("usage_limit_reached");
    expect(await f.prepare()).toBeNull();
    value(await f.resume("old-resume"));
    const b = (await f.prepare())!;
    await f.start();
    value(await f.result(b, exhausted));
    value(await f.resume("old-resume"));
    expect(await f.prepare()).toBeNull();
  });
  it.each([false, true])(
    "records a refused renewal without dispatch and retains a later waiting task: %s",
    async (later) => {
      const f = await setup();
      const id = await f.start();
      const a = (await f.prepare())!;
      f.state("expired");
      if (later) value(await f.append(id));
      value(
        await f.result(a, { status: "failed", reason: "connection_expired", dispatched: false }),
      );
      expect(f.rows()[0]!.state).toBe(later ? "cancelled" : "blocked");
      const db = f.raw();
      expect(
        db.prepare("SELECT state,outcome_reason,dispatch_permitted_at FROM attempts").get(),
      ).toEqual({
        state: "cancelled",
        outcome_reason: "connection_expired",
        dispatch_permitted_at: null,
      });
      f.state("connected");
      const b = (await f.prepare())!;
      expect(b.request.attempt).not.toBe(a.request.attempt);
      expect(db.prepare("SELECT max(attempt_number) FROM attempts").pluck().get()).toBe(
        later ? 1 : 2,
      );
      db.close();
    },
  );
  it("fails a temporary renewal alone, keeps the connection and clears dispatch evidence", async () => {
    const f = await setup();
    await f.start();
    const a = (await f.prepare())!;
    await f.start();
    value(
      await f.result(a, { status: "failed", reason: "provider_unavailable", dispatched: false }),
    );
    expect(f.connections.available("chatgpt")).toBe(true);
    expect(f.rows().map((t) => t.state)).toEqual(["failed", "queued"]);
    const db = f.raw();
    expect(db.prepare("SELECT state,dispatch_permitted_at FROM attempts").get()).toEqual({
      state: "failed",
      dispatch_permitted_at: null,
    });
    db.close();
    expect(await f.prepare()).not.toBeNull();
  });
  it("enforces pause identity, source, timestamp, one-open rule and immutable history in SQLite", async () => {
    const f = await setup();
    await f.start();
    const a = (await f.prepare())!;
    value(await f.result(a, exhausted));
    const db = f.raw();
    const copy =
      "INSERT INTO usage_limit_pauses SELECT source_attempt_id,connection,source_attempt_id,paused_at,resumed_at,resumed_by_operation_id FROM usage_limit_pauses";
    expect(() => db.exec(copy)).toThrow();
    expect(() => db.exec("UPDATE usage_limit_pauses SET resumed_at='invalid'")).toThrow();
    expect(() => db.exec("DELETE FROM usage_limit_pauses")).toThrow();
    value(await f.resume());
    expect(() =>
      db.exec("UPDATE usage_limit_pauses SET resumed_by_operation_id='other'"),
    ).toThrow();
    db.close();
    expect(
      await f.store.executeResearchCommand({
        command: "usagePause.resume",
        operationId: "bad",
        payload: { connection: "fake" as "chatgpt" },
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_message" } });
    expect(
      await f.store.executeResearchCommand({
        command: "task.continueAll",
        operationId: "bad",
        payload: { extra: true } as Record<string, never>,
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_message" } });
    value(await f.resume("conflict"));
    expect(await f.continueAll("conflict")).toMatchObject({
      ok: false,
      error: { code: "operation_conflict" },
    });
  });
  it("retains a failed revalidation and unrelated holds without enlarging authorization", async () => {
    const f = await setup();
    await f.start();
    f.state("disconnected");
    value(await f.store.reconcileTaskConnections());
    f.store.setTaskContext({ ...f.context, mode: "installed" });
    f.state("connected");
    value(await f.store.reconcileTaskConnections());
    expect(f.rows()[0]!.blocking_reason).toBe("connection_disabled");
    f.store.setTaskContext(f.context);
    const db = f.raw();
    db.exec(
      "UPDATE tasks SET blocking_reason='permission_required',state_revision=state_revision+1",
    );
    db.close();
    value(await f.store.reconcileTaskConnections());
    expect(await f.prepare()).toBeNull();
  });
});

describe.each(["legacy", "limits", "composer", "setup", "notices"])(
  "migration recovery task handoff from %s",
  (sourceKind) => {
    async function source(edge = false) {
      const f = await setup();
      await f.start();
      const dispatched = (await f.prepare())!;
      const unsent = await f.start();
      const db = f.raw();
      // Synthetic accepted preparation interrupted before a dispatch transaction.
      db.exec(`INSERT INTO attempts (id,task_id,attempt_number,service_generation,state,created_at)
      SELECT id,id,1,'old-orderly-generation','prepared',created_at FROM tasks WHERE state='queued';
      UPDATE tasks SET state='running',reply_position=input_through_position+1,state_revision=state_revision+1 WHERE state='queued';`);
      db.close();
      await f.start();
      if (edge) {
        value(await f.append(unsent));
        const edgeDb = f.raw();
        edgeDb.exec(
          "UPDATE tasks SET state='cancelling',state_revision=state_revision+1 WHERE id=(SELECT task_id FROM attempts WHERE dispatch_permitted_at IS NOT NULL)",
        );
        edgeDb.close();
      }
      await f.store.close();
      const old = f.raw();
      old.exec(
        sourceKind === "notices"
          ? preTaskNoticeSql
          : sourceKind === "setup"
            ? legacyTaskInitialSql +
              "DELETE FROM kysely_migration WHERE name='0016_task_notices'; DELETE FROM ohtia_migration_artifacts WHERE name='0016_task_notices'; DROP TABLE project_setup_proposals; DELETE FROM kysely_migration WHERE name='0015_project_setup'; DELETE FROM ohtia_migration_artifacts WHERE name='0015_project_setup'; PRAGMA user_version=14"
            : sourceKind === "composer"
              ? "" +
                legacyTaskInitialSql +
                "DELETE FROM kysely_migration WHERE name='0016_task_notices'; DELETE FROM ohtia_migration_artifacts WHERE name='0016_task_notices'; DROP TABLE project_setup_proposals; DELETE FROM kysely_migration WHERE name='0015_project_setup'; DELETE FROM ohtia_migration_artifacts WHERE name='0015_project_setup'; DELETE FROM kysely_migration WHERE name='0014_message_composer'; DELETE FROM ohtia_migration_artifacts WHERE name='0014_message_composer'; PRAGMA user_version=13"
              : sourceKind === "limits"
                ? "DROP TABLE execution_limits_receipts; " +
                  legacyTaskInitialSql +
                  "DELETE FROM kysely_migration WHERE name='0016_task_notices'; DELETE FROM ohtia_migration_artifacts WHERE name='0016_task_notices'; DROP TABLE project_setup_proposals; DELETE FROM kysely_migration WHERE name='0015_project_setup'; DELETE FROM ohtia_migration_artifacts WHERE name='0015_project_setup'; DELETE FROM kysely_migration WHERE name='0014_message_composer'; DELETE FROM ohtia_migration_artifacts WHERE name='0014_message_composer'; DELETE FROM kysely_migration WHERE name='0013_execution_limits_receipts'; DELETE FROM ohtia_migration_artifacts WHERE name='0013_execution_limits_receipts'; PRAGMA user_version=12"
                : preConsultationSql +
                  "DROP TRIGGER messages_ending; DROP TRIGGER receipts_commands; DROP TRIGGER tasks_charge_initial; DROP TRIGGER tasks_charge_changes; ALTER TABLE messages DROP COLUMN ending; ALTER TABLE tasks DROP COLUMN charge_warning_accepted_at; DROP TABLE service_runs; DROP TABLE execution_limits_receipts; " +
                  legacyTaskInitialFrom20Sql +
                  "DELETE FROM kysely_migration WHERE name='0016_task_notices'; DELETE FROM ohtia_migration_artifacts WHERE name='0016_task_notices'; DROP TABLE project_setup_proposals; DELETE FROM kysely_migration WHERE name='0015_project_setup'; DELETE FROM ohtia_migration_artifacts WHERE name='0015_project_setup'; DELETE FROM kysely_migration WHERE name='0014_message_composer'; DELETE FROM ohtia_migration_artifacts WHERE name='0014_message_composer'; DELETE FROM kysely_migration WHERE name='0013_execution_limits_receipts'; DELETE FROM ohtia_migration_artifacts WHERE name='0013_execution_limits_receipts'; DELETE FROM kysely_migration WHERE name='0012_application_exit'; DELETE FROM ohtia_migration_artifacts WHERE name='0012_application_exit'; DELETE FROM kysely_migration WHERE name='0011_service_runs'; DELETE FROM ohtia_migration_artifacts WHERE name='0011_service_runs'; DELETE FROM kysely_migration WHERE name='0010_reply_control'; DELETE FROM ohtia_migration_artifacts WHERE name='0010_reply_control'; DROP TABLE usage_limit_pauses; DELETE FROM kysely_migration WHERE name='0009_usage_limit_pauses'; DELETE FROM ohtia_migration_artifacts WHERE name='0009_usage_limit_pauses'; PRAGMA user_version=8",
      );
      if (sourceKind !== "legacy" && sourceKind !== "setup" && sourceKind !== "notices") {
        old.exec("DROP TRIGGER receipts_commands");
        old.exec(exitReceiptObjects.receipts_commands);
      }
      if (sourceKind === "setup" || sourceKind === "notices") {
        old.exec("DROP TRIGGER receipts_commands");
        old.exec(
          sourceKind === "notices"
            ? setupReceiptObjects.receipts_commands
            : composerReceiptObjects.receipts_commands,
        );
      }
      old.close();
      return { ...f, dispatched, unsent };
    }
    it("holds unfinished work during its first upgrade", async () => {
      const f = await source();
      await f.store.open();
      seedDefaultModel(f.raw, "test-model");
      expect(f.rows().map((t) => t.state)).toEqual(["uncertain", "blocked", "blocked"]);
      value(await f.continueAll());
      expect(f.rows().map((t) => t.state)).toEqual(["uncertain", "queued", "queued"]);
      expect(fs.existsSync(path.join(f.root, "migration-pending.json"))).toBe(false);
    });
    it.each(["rollback", "restoration", "committed-target", "hold-rollback", "hold-committed"])(
      "holds pending and unfinished work across %s and later ordinary startup until explicit continuation",
      async (mode) => {
        const f = await source();
        const gate = path.join(f.root, "migration-pending.json");
        if (mode === "committed-target" || mode === "hold-committed") {
          const unlink = fs.unlinkSync;
          const spy = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
            if (file === gate) throw new Error("Synthetic gate removal crash");
            return unlink(file);
          });
          await expect(f.store.open()).rejects.toThrow();
          spy.mockRestore();
        } else {
          const migrate = Migrator.prototype.migrateTo;
          const spy = vi
            .spyOn(Migrator.prototype, "migrateTo")
            .mockImplementation(async function (name) {
              return {
                ...(await migrate.call(this, name)),
                error: new Error("Synthetic migration rollback"),
              };
            });
          await expect(f.store.open()).rejects.toThrow();
          spy.mockRestore();
        }
        expect(fs.existsSync(gate)).toBe(true);
        if (mode === "restoration") {
          await f.store.restorePending();
          await f.store.close();
          await expect(f.store.open()).rejects.toThrow(/recovery/);
        }
        if (mode === "hold-rollback") {
          const recover = TaskTransaction.prototype.recoverMigration;
          const failure = vi
            .spyOn(TaskTransaction.prototype, "recoverMigration")
            .mockImplementation(async function () {
              await recover.call(this);
              throw new Error("Synthetic crash before recovery commit");
            });
          await expect(f.store.retry()).rejects.toThrow();
          failure.mockRestore();
          expect(fs.existsSync(gate)).toBe(true);
        }
        if (mode === "hold-committed") {
          const unlink = fs.unlinkSync;
          const spy = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
            if (file === gate) throw new Error("Synthetic post-hold crash");
            return unlink(file);
          });
          await expect(f.store.retry()).rejects.toThrow();
          spy.mockRestore();
          expect(f.rows().at(-1)!.blocking_reason).toBe("restart_paused");
        }
        await f.store.retry();
        seedDefaultModel(f.raw, "test-model");
        const limits = f.raw();
        limits.exec(
          "UPDATE application_preferences SET value=json_set(value,'$.max_concurrent_inference',1),revision=revision+1 WHERE key='execution_limits'",
        );
        limits.close();
        expect(f.rows().map((t) => [t.state, t.blocking_reason])).toEqual([
          ["uncertain", null],
          ["blocked", "restart_paused"],
          ["blocked", "restart_paused"],
        ]);
        expect(await f.prepare()).toBeNull();
        await f.store.close();
        await f.store.open();
        seedDefaultModel(f.raw, "test-model");
        f.state("disconnected");
        value(await f.store.reconcileTaskConnections());
        f.state("connected");
        value(await f.store.reconcileTaskConnections());
        expect(await f.prepare()).toBeNull();
        const receipt = value(await f.continueAll("continue-once"));
        expect(value(await f.continueAll("continue-once"))).toEqual(receipt);
        expect(await f.prepare()).not.toBeNull();
        const db = f.raw();
        expect(
          db
            .prepare(
              "SELECT state,outcome_reason,dispatch_permitted_at FROM attempts WHERE service_generation='old-orderly-generation'",
            )
            .get(),
        ).toMatchObject({
          state: "cancelled",
          outcome_reason: "service_restarted",
          dispatch_permitted_at: null,
        });
        db.close();
      },
    );
    it("cancels returning replies behind later work, fails exhausted preparations and honors cancellation during recovery", async () => {
      const f = await source(true);
      fs.writeFileSync(
        path.join(f.root, "migration-pending.json"),
        JSON.stringify({
          version: 1,
          operation: "edge-recovery",
          release: f.options.release,
          source:
            sourceKind === "notices"
              ? 15
              : sourceKind === "setup"
                ? 14
                : sourceKind === "composer"
                  ? 13
                  : sourceKind === "limits"
                    ? 12
                    : 8,
          target: 48,
        }),
      );
      await f.store.retry();
      seedDefaultModel(f.raw, "test-model");
      expect(f.rows().map((t) => t.state)).toEqual([
        "cancelled",
        "cancelled",
        "blocked",
        "blocked",
      ]);
      const after = f.raw();
      expect(
        after
          .prepare("SELECT outcome_reason FROM attempts WHERE dispatch_permitted_at IS NOT NULL")
          .pluck()
          .get(),
      ).toBe("cancelled_by_researcher");
      after.close();

      const exhausted = await source();
      const raw = exhausted.raw();
      raw.exec(
        "UPDATE attempts SET state='cancelled',outcome_reason='permit_expired',finished_at=created_at WHERE service_generation='old-orderly-generation'",
      );
      // A second prepared attempt has no remaining readmission budget.
      const id = raw
        .prepare("SELECT task_id FROM attempts WHERE service_generation='old-orderly-generation'")
        .pluck()
        .get() as Buffer;
      const attemptId = Buffer.from(id);
      attemptId[15] = attemptId[15]! ^ 1;
      raw
        .prepare(
          "INSERT INTO attempts (id,task_id,attempt_number,service_generation,state,created_at) SELECT ?,task_id,2,service_generation,'prepared',created_at FROM attempts WHERE service_generation='old-orderly-generation'",
        )
        .run(attemptId);
      raw.close();
      fs.writeFileSync(
        path.join(exhausted.root, "migration-pending.json"),
        JSON.stringify({
          version: 1,
          operation: "exhausted-recovery",
          release: exhausted.options.release,
          source:
            sourceKind === "notices"
              ? 15
              : sourceKind === "setup"
                ? 14
                : sourceKind === "composer"
                  ? 13
                  : sourceKind === "limits"
                    ? 12
                    : 8,
          target: 48,
        }),
      );
      await exhausted.store.retry();
      expect(exhausted.rows()[1]!.state).toBe("failed");
    });
    it("keeps usage and connection prerequisites when continuing recovery and preserves restart holds during coalescing", async () => {
      const f = await setup();
      await f.start();
      const a = (await f.prepare())!;
      value(await f.result(a, exhausted));
      const id = await f.start();
      await f.store.close();
      fs.writeFileSync(
        path.join(f.root, "migration-pending.json"),
        JSON.stringify({
          version: 1,
          operation: "synthetic-recovery",
          release: f.options.release,
          source:
            sourceKind === "notices"
              ? 15
              : sourceKind === "setup"
                ? 14
                : sourceKind === "composer"
                  ? 13
                  : sourceKind === "limits"
                    ? 12
                    : 8,
          target: 48,
        }),
      );
      await f.store.retry();
      seedDefaultModel(f.raw, "test-model");
      value(await f.append(id));
      expect(f.rows().at(-1)!.blocking_reason).toBe("restart_paused");
      f.state("disconnected");
      value(await f.continueAll());
      expect(f.rows().at(-1)!.blocking_reason).toBe("usage_limit_reached");
      value(await f.resume());
      expect(f.rows().at(-1)!.blocking_reason).toBe("connection_disabled");
      f.state("connected");
      expect(await f.prepare()).not.toBeNull();
      value(await f.continueAll("empty-continue"));
      const before = f.rows();
      value(await f.continueAll("another-empty-continue"));
      expect(f.rows()).toEqual(before);
    });
  },
);

describe("pause development commands and diagnostics", () => {
  it("validates and runs both commands through the durable receipt boundary with no content in diagnostics", async () => {
    const f = await setup();
    const output: string[] = [];
    const provider = new DurableProvider({
      storage: f.store,
      context: f.context,
      send: (text) => output.push(text),
    });
    for (const action of ["resume-requests", "continue-all"]) {
      const switches = [
        `--ohtia-dev-command=${action}`,
        ...(action === "resume-requests" ? ["--ohtia-dev-connection=chatgpt"] : []),
      ];
      const invocation = parseDevelopmentSwitches(switches, action);
      expect(invocation?.ok).toBe(true);
      if (!invocation?.ok) throw new Error("Invalid invocation");
      const wire = {
        kind: "development_action",
        version: 1,
        generation: f.generation,
        action: invocation.action,
      };
      const decoded = decodeDevelopmentAction(JSON.stringify(wire), f.generation)!;
      expect(decoded).toEqual(wire);
      await provider.developmentAction(decoded);
      const report = decodeDevelopmentReport(output.at(-1), f.generation);
      expect(report?.report.type).toBe("record");
      expect(
        decodeDevelopmentAction(
          JSON.stringify({ ...wire, action: { ...wire.action, extra: true } }),
          f.generation,
        ),
      ).toBeUndefined();
    }
    for (const switches of [
      ["--ohtia-dev-command=resume-requests"],
      ["--ohtia-dev-command=resume-requests", "--ohtia-dev-connection=fake"],
      ["--ohtia-dev-command=continue-all", "--ohtia-dev-connection=chatgpt"],
    ])
      expect(parseDevelopmentSwitches(switches)?.ok).toBe(false);
    const events: DiagnosticEvent[] = [
      { event_name: "ohtia.task.blocked" },
      { event_name: "ohtia.task.recovery_paused" },
      { event_name: "ohtia.task.continued" },
      { event_name: "ohtia.usage_pause.opened" },
      { event_name: "ohtia.usage_pause.resumed" },
    ];
    for (const event of events) {
      const record = makeDiagnosticRecord(event, "0.0.0", "2026-11-14T00:00:00.000Z");
      expect(record).toBeDefined();
      expect(decodeDiagnosticEvent(event)).toEqual(event);
      expect(decodeDiagnosticEvent({ ...event, prompt: "private" })).toBeUndefined();
    }
  });
});

describe("reply control composed with connection and usage pauses", () => {
  type Fixture = Awaited<ReturnType<typeof setup>>;
  const entity = (id: string) => Buffer.from(id.replaceAll("-", ""), "hex");
  const identifier = (id: Buffer) => {
    const h = id.toString("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  const task = (f: Fixture, id: string) => {
    const db = f.raw();
    try {
      return db.prepare("SELECT * FROM tasks WHERE id=?").get(entity(id)) as {
        id: Buffer;
        state: string;
        blocking_reason: string | null;
        input_through_position: number;
        charge_warning_accepted_at: string | null;
        created_at: string;
      };
    } finally {
      db.close();
    }
  };
  async function uncertainWithBlock(kind: "connection" | "usage") {
    const f = await setup();
    const conversation = await f.start();
    const dispatch = (await f.prepare())!;
    value(
      await f.store.recordTaskEvent(
        dispatch.request.attempt,
        {
          type: "result",
          sequence: 1,
          result: { status: "uncertain", reason: "connection_lost" },
        },
        "Retained fragment",
      ),
    );
    const db = f.raw();
    const old = identifier(
      (
        db
          .prepare("SELECT task_id FROM attempts WHERE id=?")
          .get(entity(dispatch.request.attempt)) as { task_id: Buffer }
      ).task_id,
    );
    db.close();
    if (kind === "connection") f.state("disconnected");
    else {
      await f.start();
      value(await f.result((await f.prepare())!, exhausted));
    }
    const command = {
      command: "task.startAgain" as const,
      operationId: "replacement",
      payload: { taskId: old },
    };
    const replacement = value(await f.store.executeResearchCommand(command));
    expect(value(await f.store.executeResearchCommand(command))).toEqual(replacement);
    return {
      f,
      conversation,
      old,
      replacement: replacement.resultId,
      reason: kind === "connection" ? "connection_disabled" : "usage_limit_reached",
    };
  }
  async function unblock(f: Fixture, kind: "connection" | "usage") {
    if (kind === "connection") f.state("connected");
    else value(await f.resume("resume-composed-pause"));
  }
  it.each(["connection", "usage"] as const)(
    "readmits an acknowledged replacement after its %s block",
    async (kind) => {
      const { f, replacement, reason } = await uncertainWithBlock(kind);
      const accepted = task(f, replacement);
      expect(accepted).toMatchObject({
        state: "blocked",
        blocking_reason: reason,
        input_through_position: 1,
        charge_warning_accepted_at: accepted.created_at,
      });
      expect(await f.prepare()).toBeNull();
      await unblock(f, kind);
      const next = (await f.prepare())!;
      expect(next.request.input).toHaveLength(1);
      expect(next.request.input.some((item) => item.text.includes("Retained fragment"))).toBe(
        false,
      );
      expect(task(f, replacement)).toMatchObject({
        state: "running",
        charge_warning_accepted_at: accepted.created_at,
      });
    },
  );
  it.each(["connection", "usage"] as const)(
    "coalesces a %s-blocked replacement without copying its charge warning",
    async (kind) => {
      const { f, conversation, replacement, reason } = await uncertainWithBlock(kind);
      const accepted = task(f, replacement);
      value(await f.append(conversation));
      const db = f.raw();
      const pending = db
        .prepare(
          "SELECT id,charge_warning_accepted_at,blocking_reason FROM tasks WHERE state='blocked'",
        )
        .get() as {
        id: Buffer;
        charge_warning_accepted_at: string | null;
        blocking_reason: string;
      };
      expect(pending.charge_warning_accepted_at).toBeNull();
      expect(pending.blocking_reason).toBe(reason);
      expect(task(f, replacement)).toMatchObject({
        state: "cancelled",
        charge_warning_accepted_at: accepted.created_at,
      });
      db.close();
      await unblock(f, kind);
      const next = (await f.prepare())!;
      expect(next.request.input.some((item) => item.text === "Retained fragment")).toBe(true);
      expect(
        next.request.input.some((item) => item.text.includes("reply above is incomplete")),
      ).toBe(true);
    },
  );
  it.each(["connection", "usage"] as const)(
    "stops a %s-blocked replacement without an attempt or later reactivation",
    async (kind) => {
      const { f, replacement } = await uncertainWithBlock(kind);
      value(
        await f.store.executeResearchCommand({
          command: "task.stop",
          operationId: "stop-blocked-replacement",
          payload: { taskId: replacement },
        }),
      );
      await unblock(f, kind);
      expect(await f.prepare()).toBeNull();
      expect(task(f, replacement).state).toBe("cancelled");
      const db = f.raw();
      expect(
        db
          .prepare("SELECT count(*) FROM attempts WHERE task_id=?")
          .pluck()
          .get(entity(replacement)),
      ).toBe(0);
      db.close();
    },
  );
  it.each([false, true])(
    "preserves the integrated revision-nine plan pause and receipts with recovery=%s",
    async (recovery) => {
      const f = await setup();
      await f.start();
      value(await f.result((await f.prepare())!, exhausted));
      await f.start();
      await f.store.close();
      const db = f.raw();
      db.exec(
        preConsultationSql +
          "DROP TRIGGER messages_ending; DROP TRIGGER receipts_commands; DROP TRIGGER tasks_charge_initial; DROP TRIGGER tasks_charge_changes; ALTER TABLE messages DROP COLUMN ending; ALTER TABLE tasks DROP COLUMN charge_warning_accepted_at; DROP TABLE service_runs; DROP TABLE execution_limits_receipts; " +
          legacyTaskInitialFrom20Sql +
          "DELETE FROM kysely_migration WHERE name='0016_task_notices'; DELETE FROM ohtia_migration_artifacts WHERE name='0016_task_notices'; DROP TABLE project_setup_proposals; DELETE FROM kysely_migration WHERE name='0015_project_setup'; DELETE FROM ohtia_migration_artifacts WHERE name='0015_project_setup'; DELETE FROM kysely_migration WHERE name='0014_message_composer'; DELETE FROM ohtia_migration_artifacts WHERE name='0014_message_composer'; DELETE FROM kysely_migration WHERE name='0013_execution_limits_receipts'; DELETE FROM ohtia_migration_artifacts WHERE name='0013_execution_limits_receipts'; DELETE FROM kysely_migration WHERE name='0012_application_exit'; DELETE FROM ohtia_migration_artifacts WHERE name='0012_application_exit'; DELETE FROM kysely_migration WHERE name='0011_service_runs'; DELETE FROM ohtia_migration_artifacts WHERE name='0011_service_runs'; DELETE FROM kysely_migration WHERE name='0010_reply_control'; DELETE FROM ohtia_migration_artifacts WHERE name='0010_reply_control'; PRAGMA user_version=9",
      );
      db.close();
      if (recovery) {
        fs.writeFileSync(
          path.join(f.root, "migration-pending.json"),
          JSON.stringify({
            version: 1,
            operation: "composed-recovery",
            release: f.options.release,
            source: 9,
            target: 48,
          }),
        );
        await f.store.retry();
        seedDefaultModel(f.raw, "test-model");
      } else await f.store.open();
      seedDefaultModel(f.raw, "test-model");
      expect(f.rows().find((row) => row.state === "blocked")!.blocking_reason).toBe(
        "restart_paused",
      );
      value(await f.continueAll());
      expect(f.rows().find((row) => row.state === "blocked")!.blocking_reason).toBe(
        "usage_limit_reached",
      );
      expect(await f.prepare()).toBeNull();
      const resumed = value(await f.resume("resume-after-reply-migration"));
      expect(value(await f.resume("resume-after-reply-migration"))).toEqual(resumed);
      expect(await f.prepare()).not.toBeNull();
      const upgraded = f.raw();
      expect(upgraded.pragma("user_version", { simple: true })).toBe(48);
      expect(
        upgraded
          .prepare("SELECT name FROM kysely_migration WHERE name >= ? ORDER BY name DESC")
          .pluck()
          .all("0010_reply_control"),
      ).toEqual([
        "0048_onboarding_guidance",
        "0047_onboarding_completion",
        "0046_research_focus",
        "0045_profile_reviews",
        "0044_private_notes",
        "0043_project_subtitle",
        "0042_openrouter_requests",
        "0041_manuscript_revisions",
        "0040_research_stages",
        "0039_thesis_profile",
        "0038_project_title_revision",
        "0037_update_check_preference",
        "0036_openai_usage_pauses",
        "0035_anthropic_outcomes",
        "0034_agent_preferences",
        "0033_entry_text_preference",
        "0032_source_quote_preference",
        "0031_reply_usage",
        "0030_researcher_memory",
        "0029_project_memory",
        "0028_plan_redirection",
        "0027_handoffs",
        "0026_plan_proposals",
        "0025_contribution_synthesis",
        "0024_plan_coordination",
        "0023_shared_work_limits",
        "0022_contribution_graphs",
        "0021_consultations",
        "0020_conversation_agents",
        "0019_josefa_search_planning",
        "0018_conversation_titles",
        "0017_project_opening",
        "0016_task_notices",
        "0015_project_setup",
        "0014_message_composer",
        "0013_execution_limits_receipts",
        "0012_application_exit",
        "0011_service_runs",
        "0010_reply_control",
      ]);
      expect(
        upgraded
          .prepare("SELECT count(*) FROM usage_limit_pauses WHERE resumed_at IS NOT NULL")
          .pluck()
          .get(),
      ).toBe(1);
      upgraded.close();
    },
  );
});

it.each(["continue-all", "resume-requests"] as const)(
  "reports a lost %s commit acknowledgement as uncertain and replays its receipt",
  async (name) => {
    const f = await setup();
    await f.start();
    if (name === "resume-requests") {
      value(await f.result((await f.prepare())!, exhausted));
      await f.start();
    } else {
      await f.store.close();
      fs.writeFileSync(
        path.join(f.root, "migration-pending.json"),
        JSON.stringify({ version: 1, operation: "control-acknowledgement", source: 9, target: 48 }),
      );
      await f.store.retry();
      seedDefaultModel(f.raw, "test-model");
    }
    const sent: Record<string, unknown>[] = [];
    const provider = new DurableProvider({
      storage: f.store,
      context: f.context,
      send: (text) => sent.push(JSON.parse(text) as Record<string, unknown>),
    });
    const action =
      name === "continue-all"
        ? { name, operation_id: "lost-control-acknowledgement" }
        : { name, operation_id: "lost-control-acknowledgement", connection: "chatgpt" as const };
    const original = Database.prototype.prepare;
    let fail = true;
    const spy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
      query,
      ...args
    ) {
      const statement = original.call(this, query, ...args);
      if (query === "COMMIT") {
        const run = statement.run.bind(statement);
        statement.run = (...bindings: unknown[]) => {
          const result = run(...bindings);
          if (fail) {
            fail = false;
            throw new Error("Synthetic lost control acknowledgement");
          }
          return result;
        };
      }
      return statement;
    });
    const invoke = () =>
      provider.developmentAction({
        kind: "development_action",
        version: 1,
        generation: f.generation,
        action,
      });
    try {
      await invoke();
    } finally {
      spy.mockRestore();
    }
    expect(sent).toContainEqual(
      expect.objectContaining({
        kind: "development_report",
        report: { type: "refused", reason: "uncertain" },
      }),
    );
    const db = f.raw();
    const receipt = db
      .prepare("SELECT command,result_id FROM command_receipts WHERE operation_id=?")
      .get(action.operation_id) as { command: string; result_id: Buffer };
    expect(receipt.command).toBe(
      name === "continue-all" ? "task.continueAll" : "usagePause.resume",
    );
    const attempts = db.prepare("SELECT count(*) FROM attempts").pluck().get();
    await invoke();
    expect(db.prepare("SELECT count(*) FROM attempts").pluck().get()).toBe(attempts);
    expect(sent).toContainEqual(
      expect.objectContaining({
        kind: "development_report",
        report: { type: "record", record: "receipt", id: identifierForReceipt(receipt.result_id) },
      }),
    );
    expect(f.rows().at(-1)!.state).toBe("running");
    db.close();
    provider.dispose();
  },
);
function identifierForReceipt(id: Buffer): string {
  const h = id.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

describe("task-notice receipts and global counts", () => {
  it("retries a failed reply once per receipt, preserves partial input and reserves a later reply", async () => {
    const h = await setup();
    const conversation = await h.start();
    const dispatched = (await h.prepare())!;
    value(
      await h.store.recordTaskEvent(
        dispatched.request.attempt,
        {
          type: "result",
          sequence: 1,
          result: { status: "failed", reason: "provider_error", dispatched: true },
        },
        "Saved partial reply",
      ),
    );
    const old = value(await h.store.readMessages(conversation)).find(
      (m) => m.authorKind === "agent",
    )!;
    const task = old.taskId!;
    const command = {
      command: "task.tryAgain" as const,
      operationId: "retry-partial",
      payload: { taskId: task },
    };
    const replacement = value(await h.store.executeResearchCommand(command));
    expect(value(await h.store.executeResearchCommand(command))).toEqual(replacement);
    const db = h.raw();
    const rows = db
      .prepare(
        "SELECT id,state,input_through_position,reply_position,replaces_task_id,charge_warning_accepted_at FROM tasks ORDER BY rowid",
      )
      .all() as Record<string, unknown>[];
    db.close();
    expect(rows).toHaveLength(2);
    expect(rows[0]!.state).toBe("failed");
    expect(rows[1]!.input_through_position).toBe(rows[0]!.input_through_position);
    expect(rows[1]!.charge_warning_accepted_at).toBeNull();
    const retry = (await h.prepare())!;
    expect(retry.request.input).not.toContain("Saved partial reply");
    const raw = h.raw();
    const position = raw
      .prepare("SELECT reply_position FROM tasks WHERE id=?")
      .get(Buffer.from(replacement.resultId.replaceAll("-", ""), "hex")) as {
      reply_position: number;
    };
    raw.close();
    expect(position.reply_position).toBeGreaterThan(old.position);
    expect(
      await h.store.executeResearchCommand({ ...command, operationId: "stale-retry" }),
    ).toMatchObject({ ok: false, error: { code: "newer_task_exists" } });
  });
  it.each(["not_eligible", "completed"])("refuses Try again after %s", async (reason) => {
    const h = await setup();
    await h.start();
    const dispatched = (await h.prepare())!;
    if (reason === "completed")
      value(
        await h.store.recordTaskEvent(
          dispatched.request.attempt,
          { type: "result", sequence: 1, result: { status: "completed" } },
          "Synthetic complete text",
        ),
      );
    else
      value(
        await h.result(dispatched, { status: "failed", reason: "not_eligible", dispatched: true }),
      );
    const db = h.raw();
    const row = db
      .prepare("SELECT lower(hex(id)) as id FROM tasks ORDER BY rowid LIMIT 1")
      .get() as { id: string };
    db.close();
    const taskId = row.id.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");
    expect(
      await h.store.executeResearchCommand({
        command: "task.tryAgain",
        operationId: "not-retryable",
        payload: { taskId },
      }),
    ).toMatchObject({ ok: false, error: { code: "task_not_retryable" } });
  });
  it("counts other projects and emits an invalidation for coalescing even when the count is unchanged", async () => {
    const h = await setup();
    const revisions: number[] = [];
    const stop = h.store.observePauseCounts((revision) => revisions.push(revision));
    h.store.observePauseCounts(() => {
      throw new Error("Synthetic observer failure");
    });
    expect(value(await h.store.readPauses())).toEqual({ revision: 1, restart: 0, usage: [] });
    const first = await h.start();
    const secondProject = value(await h.project()).resultId;
    const second = await h.start(secondProject);
    const dispatched = (await h.prepare())!;
    value(await h.result(dispatched, exhausted));
    const before = value(await h.store.readPauses());
    expect(before.usage).toEqual([{ connection: "chatgpt", count: 1 }]);
    expect(before.revision).toBeGreaterThan(1);
    value(await h.append(second));
    const coalesced = value(await h.store.readPauses());
    expect(coalesced.usage).toEqual(before.usage);
    expect(coalesced.revision).toBeGreaterThan(before.revision);
    value(
      await h.store.executeResearchCommand({
        command: "conversation.stop",
        operationId: "stop-other-project",
        payload: { conversationId: second },
      }),
    );
    expect(value(await h.store.readPauses()).usage).toEqual([{ connection: "chatgpt", count: 0 }]);
    value(await h.resume("window-one"));
    const resumed = value(await h.store.readPauses());
    value(await h.resume("window-two"));
    expect(value(await h.store.readPauses())).toEqual(resumed);
    expect(resumed.usage).toEqual([]);
    expect(revisions.length).toBeGreaterThanOrEqual(4);
    expect(revisions.at(-1)).toBe(resumed.revision);
    expect(first).not.toBe(second);
    stop();
  });
  it("starts pause revisions at one after restart and continues all projects without change in the second window", async () => {
    const h = await setup();
    await h.start();
    const other = value(await h.project()).resultId;
    await h.start(other);
    await h.store.close();
    await h.store.open();
    expect(value(await h.store.readPauses())).toEqual({ revision: 1, restart: 2, usage: [] });
    value(await h.continueAll("one-window"));
    expect(value(await h.store.readPauses()).restart).toBe(0);
    const revision = value(await h.store.readPauses()).revision;
    value(await h.continueAll("other-window"));
    expect(value(await h.store.readPauses()).revision).toBe(revision);
  });
});
