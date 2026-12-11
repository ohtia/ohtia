import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalJson,
  decodeText,
  encodeEnvelope,
  decodeProfileContent,
  decodeStoredProfileContent,
  encodeProfileContent,
  failure,
  isOnboardingPreview,
  isProviderRequestData,
  portLimits,
  policyId,
  researchOutput,
  type Outcome,
  type ProfileFields,
  type ProfileReviewIntent,
  type Request,
  type Envelope,
  type ResearchPayloads,
  type OnboardingRequest,
} from "@ohtia/contracts";
import { ResearchService } from "../packages/utility/src/research-service.js";
import type { DurableProvider } from "../packages/utility/src/durable-provider.js";
import { bytes, identifier, newId } from "../packages/utility/src/research.js";
import { objects as profileObjects } from "../packages/utility/src/migrations/0039_thesis_profile.mjs";
import {
  preProfileReviewsSql,
  preOnboardingGuidanceSql,
  preThesisProfileSql,
} from "../tooling/storage-legacy-consultation-fixture.mjs";
import { proposeSetup, setupConnections } from "./fixtures/project-setup.js";
import { storageFixture } from "./fixtures/storage.js";

function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(outcome.error.code);
  return outcome.value;
}
const statement = { kind: "researcher_statement" } as const;
const known = <T>(value: T) => ({ state: "known", value, origin: statement }) as const;
const encode = (fields: ProfileFields) => encodeProfileContent({ schemaVersion: 2, fields });
function read(projectId: string, revisionId: string | null = null): Request {
  return {
    protocol: 1,
    policy: policyId,
    kind: "request",
    operation: "profile.read",
    requestId: "request",
    operationId: "read-profile",
    windowGeneration: "window",
    serviceGeneration: "service",
    payload: { projectId, subscriptionId: "subscription", revisionId },
  };
}
function save(
  projectId: string,
  operationId: string,
  expectedRevision: number,
  fields: ProfileFields,
) {
  return {
    command: "profile.save" as const,
    operationId,
    payload: {
      projectId,
      expectedRevision,
      patch: encode(fields),
    } satisfies ResearchPayloads["profile.save"],
  };
}

async function confirmed(f: ReturnType<typeof storageFixture>, name: string) {
  const projectId = value(
    await f.store.executeResearchCommand({
      command: "project.create",
      operationId: `project-${name}`,
      payload: {},
    }),
  ).resultId;
  const proposalId = await proposeSetup(f.store, f.raw, projectId, {
    title: `Thesis ${name}`,
    document_language: "es-AR",
  });
  value(
    await f.store.executeResearchCommand({
      command: "project.confirmSetup",
      operationId: `confirm-${name}`,
      payload: { proposalId },
    }),
  );
  return projectId;
}

describe("thesis profile storage", () => {
  async function guidance() {
    const fixture = storageFixture();
    await fixture.store.open();
    const projectId = await confirmed(fixture, "guidance");
    const conversation = value(await fixture.store.readConversations(projectId))[0];
    if (!conversation) throw new Error("Expected the setup conversation.");
    const context = {
      mode: "qualification" as const,
      generation: "setup-tests",
      connections: setupConnections(),
    };
    fixture.store.setTaskContext(context);
    const request: OnboardingRequest = {
      projectId,
      conversationId: conversation.id,
      question: "¿Cómo puedo definir mi tema?",
      selection: { fields: [], includeReview: false, includeFocus: false },
    };
    const preview = (amendment: Partial<OnboardingRequest> = {}) =>
      fixture.store.readResearch({
        ...read(projectId),
        operation: "onboarding.preview",
        payload: { ...request, ...amendment, subscriptionId: "subscription" },
      });
    const confirm = async (selection = request.selection) => {
      const approved = value(await preview({ selection }));
      if (!isOnboardingPreview(approved)) throw new Error("Expected a typed preview.");
      return {
        command: "onboarding.confirm",
        operationId: "approved-onboarding",
        payload: {
          ...request,
          selection,
          previewHash: approved.previewHash,
          subscriptionId: "subscription",
        },
      } as const;
    };
    return { ...fixture, projectId, conversation, request, confirm, preview, context };
  }

  it("admits only the confirmed selection and preserves ordinary memory behavior", async () => {
    const f = await guidance();
    const profile = value(
      await f.store.executeResearchCommand(
        save(f.projectId, "guide-profile", 0, {
          topic: known("Estudios de lectura"),
          institution: known("Unselected institution"),
        }),
      ),
    );
    value(
      await f.store.executeResearchCommand({
        command: "memory.add",
        operationId: "guide-memory",
        payload: { projectId: f.projectId, kind: "note", text: "Private memory sentinel" },
      }),
    );
    const review = value(
      await f.store.executeResearchCommand({
        command: "profile.review",
        operationId: "guide-review",
        payload: {
          projectId: f.projectId,
          intent: {
            profileRevisionId: profile.resultId,
            expectedReviewId: null,
            locale: "es-AR",
            decision: "unresolved",
            remainingConditions: ["Unselected private review condition"],
          },
        },
      }),
    );
    const focus = value(
      await f.store.executeResearchCommand({
        command: "focus.select",
        operationId: "guide-focus",
        payload: {
          projectId: f.projectId,
          intent: {
            expectedRevision: 0,
            action: "take_notes",
            inputs: { profileRevisionId: profile.resultId, stage: null },
            suggestion: null,
          },
        },
      }),
    );
    const history = f.raw();
    try {
      const insert = history.prepare(`
        INSERT INTO messages(id,conversation_id,position,author_kind,content,created_at)
        VALUES(?,?,?,'researcher','Previous research question','2026-11-25T00:00:00.000Z')
      `);
      history.transaction(() => {
        for (let position = 50; position < 50 + portLimits.container_items + 1; position++)
          insert.run(newId(), bytes(f.conversation.id), position);
      })();
    } finally {
      history.close();
    }
    const preview = value(await f.preview());
    expect(isOnboardingPreview(preview) && preview.messages.length).toBe(
      portLimits.container_items,
    );
    expect(value(await f.store.prepareTask())).toBeNull();
    const request = await f.confirm({
      fields: ["topic"],
      includeReview: true,
      includeFocus: true,
    });
    expect(
      await f.store.executeResearchCommand({
        ...request,
        payload: { ...request.payload, subscriptionId: "new-selection" },
      }),
    ).toEqual(failure("input_changed"));
    const committed = value(await f.store.executeResearchCommand(request));
    expect(value(await f.store.executeResearchCommand(request))).toEqual(committed);
    expect(
      await f.store.executeResearchCommand({
        ...request,
        payload: { ...request.payload, question: "Otra pregunta" },
      }),
    ).toEqual(failure("operation_conflict"));
    const task = value(await f.store.prepareTask());
    if (!task) throw new Error("Expected the authorized task.");
    const dispatch = task.dispatch.request;
    expect(isProviderRequestData(dispatch)).toBe(true);
    expect(dispatch).toMatchObject({
      onboarding_intent: 1,
      document_language: "es-AR",
      tools: [{ name: "propose_onboarding_adjustment" }],
    });
    const sent = JSON.stringify(dispatch.input);
    expect(sent).toContain("Estudios de lectura");
    expect(sent).toContain(profile.resultId);
    expect(sent).not.toContain("Unselected institution");
    expect(sent).not.toContain("Private memory sentinel");
    const approved: unknown = JSON.parse(dispatch.input[0]!.text);
    expect(approved).toMatchObject({
      review: { id: review.resultId, decision: "unresolved" },
      focus: { id: focus.resultId, action: "take_notes" },
    });
    expect(sent).not.toContain("Unselected private review condition");
    expect(task.transfer.slice(0, 2)).toEqual([
      { kind: "onboarding_instructions", version: 1 },
      { kind: "onboarding_context", reference: task.taskId },
    ]);
    expect(JSON.stringify(task.transfer)).not.toContain("memory_version");
    f.context.connections.receive({
      kind: "connection_state",
      generation: f.context.generation,
      snapshot: {
        connection: "chatgpt",
        state: "disconnected",
        reason: null,
        probing: false,
        probe_id: null,
        model_list_revision: null,
        model_count: 0,
      },
    });
    const output = value(
      await f.store.recordTaskEvent(
        dispatch.attempt,
        { type: "result", sequence: 1, result: { status: "completed" } },
        "¿Qué prácticas de lectura te interesan?",
        [
          {
            namespace: "ohtia",
            name: "propose_onboarding_adjustment",
            arguments: JSON.stringify({
              target: "topic",
              value: "Prácticas de lectura",
              grounds: "Tema seleccionado",
              unknowns: "Todavía falta delimitar el corpus",
            }),
          },
        ],
      ),
    );
    expect(output).toMatchObject({ result: { status: "completed" } });
    const details = value(
      await f.store.readResearch({
        ...read(f.projectId),
        operation: "reply.details",
        payload: { projectId: f.projectId, taskId: task.taskId },
      }),
    );
    expect(researchOutput("reply.details", details)).toBe(true);
    expect(details).toMatchObject({ onboarding: true, instructionVersion: 1, memory: [] });
    const raw = f.raw();
    try {
      expect(
        raw.prepare("SELECT count(*) FROM onboarding_guidance_adjustments").pluck().get(),
      ).toBe(1);
      expect(raw.prepare("SELECT count(*) FROM thesis_profile_revisions").pluck().get()).toBe(1);
    } finally {
      raw.close();
    }
    f.store.setTaskContext({ ...f.context, connections: setupConnections() });
    value(
      await f.store.executeResearchCommand({
        command: "message.append",
        operationId: "ordinary-after-guidance",
        payload: { conversationId: f.conversation.id, content: "¿Qué sigue?" },
      }),
    );
    const ordinary = value(await f.store.prepareTask());
    expect(ordinary?.dispatch.request.tools.some((tool) => tool.name === "update_memory")).toBe(
      true,
    );
    expect(JSON.stringify(ordinary?.dispatch.request.input)).toContain("Private memory sentinel");
  });

  it("refuses budget overflow or an unavailable route and never applies forbidden or stale results", async () => {
    const f = await guidance();
    const label = "á".repeat(1000);
    value(
      await f.store.executeResearchCommand(
        save(f.projectId, "sized-profile", 0, {
          interests: {
            state: "known",
            items: Array.from({ length: 9 }, (_, i) => known(String(i) + label)),
          },
        }),
      ),
    );
    expect(
      await f.preview({ selection: { ...f.request.selection, fields: ["interests"] } }),
    ).toEqual(failure("input_too_large"));
    f.store.setTaskContext({ ...f.context, mode: "installed" });
    expect(await f.preview()).toEqual(failure("agent_unavailable"));
    f.store.setTaskContext(f.context);
    value(await f.store.executeResearchCommand(await f.confirm()));
    const task = value(await f.store.prepareTask());
    if (!task) throw new Error("Expected an admitted request.");
    const result = value(
      await f.store.recordTaskEvent(
        task.dispatch.request.attempt,
        { type: "result", sequence: 1, result: { status: "completed" } },
        "Borrador de respuesta",
        [{ namespace: "ohtia", name: "update_memory", arguments: '{"changes":[]}' }],
      ),
    );
    expect(result).toMatchObject({ result: { status: "failed", reason: "invalid_output" } });
    const fresh = await f.confirm();
    value(
      await f.store.executeResearchCommand({ ...fresh, operationId: "second-confirmed-guide" }),
    );
    const second = value(await f.store.prepareTask());
    if (!second) throw new Error("Expected another admitted request.");
    value(
      await f.store.executeResearchCommand(
        save(f.projectId, "correct-interests", 1, { topic: known("Nuevo tema") }),
      ),
    );
    const obsolete = value(
      await f.store.recordTaskEvent(
        second.dispatch.request.attempt,
        { type: "result", sequence: 1, result: { status: "completed" } },
        "Texto fuera de la revisión vigente",
      ),
    );
    expect(obsolete).toMatchObject({ result: { status: "failed", reason: "invalid_output" } });
    const raw = f.raw();
    try {
      expect(
        raw
          .prepare("SELECT content FROM messages WHERE ending='partial' ORDER BY position")
          .pluck()
          .all(),
      ).toEqual(["Borrador de respuesta", "Texto fuera de la revisión vigente"]);
      expect(
        raw.prepare("SELECT count(*) FROM onboarding_guidance_adjustments").pluck().get(),
      ).toBe(0);
    } finally {
      raw.close();
    }
  });

  it("preserves waiting requests across intents and retains a stopped partial reply after readmission", async () => {
    const f = await guidance();
    const ordinary = {
      command: "message.append",
      operationId: "ordinary-waiting",
      payload: { conversationId: f.conversation.id, content: "Ordinary draft" },
    } as const;
    const busy = {
      ok: false,
      error: {
        code: "conversation_busy",
        nextAction: "retry_later",
        parameters: { reason: "reply_active" },
      },
    };
    value(await f.store.executeResearchCommand(ordinary));
    expect(await f.store.executeResearchCommand(await f.confirm())).toEqual(busy);
    const ordinaryTask = value(await f.store.prepareTask());
    if (!ordinaryTask) throw new Error("Expected the earlier ordinary reply.");
    expect(ordinaryTask.dispatch.request.onboarding_intent).toBeUndefined();
    expect(await f.store.executeResearchCommand(await f.confirm())).toEqual(busy);
    value(
      await f.store.recordTaskEvent(
        ordinaryTask.dispatch.request.attempt,
        { type: "result", sequence: 1, result: { status: "completed" } },
        "Ordinary reply",
      ),
    );

    value(await f.store.executeResearchCommand(await f.confirm()));
    expect(
      await f.store.executeResearchCommand({ ...ordinary, operationId: "ordinary-second" }),
    ).toEqual(busy);
    const prepared = value(await f.store.prepareTask());
    if (!prepared) throw new Error("Expected the original Onboarding task.");
    expect(
      await f.store.executeResearchCommand({ ...ordinary, operationId: "ordinary-before-permit" }),
    ).toEqual(busy);
    value(
      await f.store.recordTaskEvent(
        prepared.dispatch.request.attempt,
        {
          type: "result",
          sequence: 1,
          result: { status: "failed", reason: "permit_expired", dispatched: false },
        },
        "",
      ),
    );
    const second = value(await f.store.prepareTask());
    if (!second) throw new Error("Expected the proved unsent request to be readmitted.");
    expect(second.taskId).toBe(prepared.taskId);
    expect(second.dispatch.request.attempt).not.toBe(prepared.dispatch.request.attempt);
    expect(second.dispatch.request.input).toEqual(prepared.dispatch.request.input);
    expect(second.transfer).toEqual(prepared.transfer);
    value(
      await f.store.executeResearchCommand({
        command: "task.stop",
        operationId: "stop-onboarding-guidance",
        payload: { taskId: second.taskId },
      }),
    );
    const outcome = value(
      await f.store.recordTaskEvent(
        second.dispatch.request.attempt,
        { type: "result", sequence: 1, result: { status: "completed" } },
        "Parte de la respuesta",
        [
          {
            namespace: "ohtia",
            name: "propose_onboarding_adjustment",
            arguments:
              '{"target":"topic","value":"Tema","grounds":"Contexto","unknowns":"Alcance"}',
          },
        ],
      ),
    );
    expect(outcome).toMatchObject({ result: { status: "cancelled" } });
    const db = f.raw();
    try {
      expect(db.prepare("SELECT count(*) FROM onboarding_guidance_adjustments").pluck().get()).toBe(
        0,
      );
      expect(
        db.prepare("SELECT content FROM messages WHERE ending='partial'").pluck().all(),
      ).toEqual(["Parte de la respuesta"]);
    } finally {
      db.close();
    }
    expect(value(await f.store.prepareTask())).toBeNull();
  });

  it("requires a fresh confirmation when account authority changes before dispatch", async () => {
    const f = await guidance();
    const request = await f.confirm();
    const wire: Envelope[] = [];
    const pump = vi.fn();
    const providerFailure = vi.fn();
    const service = new ResearchService(
      f.store,
      "service",
      (entry) => wire.push(value(decodeText(value(encodeEnvelope(entry as Envelope))))),
      { pump } as unknown as DurableProvider,
      providerFailure,
    );
    const address = read(f.projectId);
    const send = async (command: Request) => {
      await service.dispatch(value(decodeText(value(encodeEnvelope(command)))) as Request);
      const response = wire.findLast(
        (event) => event.kind === "result" && event.requestId === command.requestId,
      );
      if (!response || response.kind !== "result") throw new Error("Expected a scoped response.");
      return response.payload;
    };
    const { projectId, conversationId, subscriptionId } = request.payload;
    value(
      await send({
        ...address,
        operation: "research.subscribe",
        payload: { projectId, conversationId, subscriptionId },
      }),
    );
    try {
      const confirmation = {
        ...address,
        operation: request.command,
        operationId: request.operationId,
        payload: request.payload,
      } as const;
      expect(
        await send({
          ...confirmation,
          requestId: "foreign-selection",
          payload: { ...request.payload, conversationId: projectId },
        }),
      ).toEqual(failure("unauthorized"));
      const { previewHash: _hash, ...previewInput } = request.payload;
      expect(
        await send({
          ...address,
          operation: "onboarding.preview",
          requestId: "superseded-selection",
          payload: { ...previewInput, subscriptionId: "previous-subscription" },
        }),
      ).toEqual(failure("unauthorized"));
      expect(pump).not.toHaveBeenCalled();
      value(await send(confirmation));
      expect(pump).toHaveBeenCalledOnce();
      expect(providerFailure).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
    const accepted = value(await f.store.executeResearchCommand(request));
    f.context.connections.receive({
      kind: "connection_state",
      generation: f.context.generation,
      snapshot: {
        connection: "chatgpt",
        state: "connected",
        reason: null,
        account_revision: "84263b68-f1d1-4e86-8700-2260bc4ca227",
        probing: false,
        probe_id: null,
        model_list_revision: 1,
        model_count: 1,
      },
    });
    expect(value(await f.store.prepareTask())).toBeNull();
    expect(value(await f.store.executeResearchCommand(request))).toEqual(accepted);
    const newApproval = await f.confirm();
    expect(newApproval.payload.previewHash).not.toBe(request.payload.previewHash);
    value(await f.store.executeResearchCommand({ ...newApproval, operationId: "fresh-account" }));
    expect(value(await f.store.prepareTask())).toMatchObject({
      dispatch: { request: { onboarding_intent: 1 } },
    });
  });

  it("upgrades the initialized schema and retains a stale request without dispatch after restarting", async () => {
    const f = await guidance();
    const projects = value(await f.store.readProjects());
    await f.store.close();
    const prior = f.raw();
    prior.exec(preOnboardingGuidanceSql);
    prior.close();
    await f.store.open();
    f.store.setTaskContext(f.context);
    expect(value(await f.store.readProjects())).toEqual(projects);
    const request = await f.confirm();
    const accepted = value(await f.store.executeResearchCommand(request));
    value(
      await f.store.executeResearchCommand(
        save(f.projectId, "changed-before-prepare", 0, { topic: known("Cambio") }),
      ),
    );
    await f.store.close(true);
    await f.store.open();
    f.store.setTaskContext(f.context);
    expect(value(await f.store.prepareTask())).toBeNull();
    expect(value(await f.store.executeResearchCommand(request))).toEqual(accepted);
    const raw = f.raw();
    try {
      expect(raw.pragma("user_version", { simple: true })).toBe(48);
      expect(
        raw
          .prepare(
            "SELECT blocking_reason FROM tasks WHERE accepted_by_operation_id='approved-onboarding'",
          )
          .pluck()
          .get(),
      ).toBe("input_changed");
    } finally {
      raw.close();
    }
  });

  it("upgrades the previous profile, rolls back failed review receipts and keeps exact decisions after reopening", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "review");
    const initial = value(
      await f.store.executeResearchCommand(
        save(projectId, "review-profile", 0, {
          institutional_requirements: {
            state: "known",
            items: [
              known("Length negotiated individually"),
              {
                ...known("Minimum 80 pages"),
                origin: {
                  kind: "described_material",
                  description: "Reglamento de tesis, artículo 4",
                },
              },
            ],
          },
          deadline: { state: "unknown" },
        }),
      ),
    );
    await f.store.close();
    const prior = f.raw();
    prior.exec(preProfileReviewsSql);
    expect(prior.pragma("user_version", { simple: true })).toBe(44);
    prior.close();

    await f.store.open();
    const intent: ProfileReviewIntent = {
      profileRevisionId: initial.resultId,
      expectedReviewId: null,
      locale: "es-AR",
      decision: "unresolved",
      remainingConditions: ["¿Qué requisito de extensión se aplica?"],
    };
    const command = {
      command: "profile.review",
      operationId: "review-initial",
      payload: { projectId, intent },
    } as const;
    const raw = f.raw();
    try {
      expect(raw.pragma("user_version", { simple: true })).toBe(48);
      raw.exec(`CREATE TRIGGER fail_review_receipt BEFORE INSERT ON command_receipts
        WHEN NEW.command='profile.review' BEGIN SELECT RAISE(ABORT,'Synthetic receipt failure'); END`);
      expect(await f.store.executeResearchCommand(command)).toEqual(failure("storage_failed"));
      expect(raw.prepare("SELECT count(*) FROM thesis_profile_reviews").pluck().get()).toBe(0);
      raw.exec("DROP TRIGGER fail_review_receipt");
    } finally {
      raw.close();
    }
    const original = value(await f.store.executeResearchCommand(command));
    expect(original.profileReview).toMatchObject({
      ...intent,
      actor: "researcher",
      scope: "whole-profile",
      synthesisVersion: 1,
      projectId,
      profileRevision: 1,
      sequence: 1,
    });
    const newer = value(
      await f.store.executeResearchCommand(
        save(projectId, "correct-requirement", 1, {
          institutional_requirements: { state: "known", items: [known("Minimum 60 pages")] },
        }),
      ),
    );
    const updated = value(
      await f.store.executeResearchCommand({
        ...command,
        operationId: "confirm-after-correction",
        payload: {
          projectId,
          intent: {
            ...intent,
            profileRevisionId: newer.resultId,
            expectedReviewId: original.resultId,
            decision: "confirmed",
          },
        },
      }),
    );
    await f.store.close();
    await f.store.open();

    expect(value(await f.store.executeResearchCommand(command))).toEqual(original);
    const historical = {
      ...read(projectId),
      operation: "profile.reviewRead",
      payload: { projectId, subscriptionId: "subscription", reviewId: original.resultId },
    } as const;
    expect(value(await f.store.readResearch(historical))).toEqual({
      projectId,
      currentProfileRevisionId: newer.resultId,
      review: original.profileReview,
      changedFields: ["institutional_requirements"],
    });
    expect(
      value(
        await f.store.readResearch({
          ...historical,
          payload: { ...historical.payload, reviewId: null },
        }),
      ),
    ).toMatchObject({ review: updated.profileReview, changedFields: [] });
    const exact = value(await f.store.readResearch(read(projectId, initial.resultId)));
    expect(exact).toMatchObject({
      profile: { content: expect.stringContaining("Reglamento de tesis, artículo 4") },
    });
  });

  it("upgrades confirmed thesis data and reopens exact profile revisions and receipts in a fresh process", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "legacy");
    const projects = value(await f.store.readProjects());
    await f.store.close();

    const prior = f.raw();
    try {
      prior.exec(preThesisProfileSql);
      expect(prior.pragma("user_version", { simple: true })).toBe(38);
    } finally {
      prior.close();
    }

    await f.store.open();
    expect(value(await f.store.readProjects())).toEqual(projects);
    expect(value(await f.store.readResearch(read(projectId)))).toEqual({
      projectId,
      profile: null,
    });
    const checkpoints = path.join(f.root, "recovery", "migrations");
    expect(
      fs
        .readdirSync(checkpoints)
        .filter((name) => !name.includes("."))
        .some(
          (name) =>
            JSON.parse(fs.readFileSync(path.join(checkpoints, name, "manifest.json"), "utf8"))
              .sourceRevision === 38,
        ),
    ).toBe(true);

    const first = save(projectId, "partial-profile", 0, {
      deadline: { state: "unknown" },
      topic: { state: "unknown" },
      questions: { state: "unknown" },
      weekly_availability_minutes: known(0),
      target_languages: { state: "inapplicable" },
    });
    const initial = value(await f.store.executeResearchCommand(first));
    const second = save(projectId, "advanced-profile", 1, {
      questions: { state: "known", items: [known("How was the collection catalogued?")] },
      bibliography: {
        state: "known",
        items: [
          {
            state: "known",
            value: "Municipal archive inventory",
            origin: {
              kind: "described_material",
              description: "Citation supplied by the researcher.",
            },
          },
        ],
      },
    });
    const latest = value(await f.store.executeResearchCommand(second));
    expect(latest.profileChange?.revision).toMatchObject({
      revision: 2,
      previousRevisionId: initial.resultId,
      changedFields: ["bibliography", "questions"],
    });
    expect(value(await f.store.readProjects())).toEqual(projects);
    await f.store.close();

    // The child loads the built packages and re-admits the same file-backed store from scratch.
    const verification = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { DurableStore } from "./packages/utility/dist/index.js";
       const [options, request, command] = process.argv.slice(1).map((text) => JSON.parse(text));
       const store = new DurableStore({ ...options, assertAdmission() {} });
       await store.open();
       const current = await store.readResearch({ ...request, payload: { ...request.payload, revisionId: null } });
       const exact = await store.readResearch(request);
       const replay = await store.executeResearchCommand(command);
       await store.close();
       process.stdout.write(JSON.stringify({ exact, current, replay }));`,
        JSON.stringify(f.options),
        JSON.stringify(read(projectId, initial.resultId)),
        JSON.stringify(first),
      ],
      { encoding: "utf8" },
    );
    const restarted = JSON.parse(verification);
    expect(restarted).toMatchObject({
      exact: {
        ok: true,
        value: {
          projectId,
          profile: {
            revisionId: initial.resultId,
            content: first.payload.patch,
          },
        },
      },
      current: {
        ok: true,
        value: {
          projectId,
          profile: {
            revisionId: latest.resultId,
            content: encode({
              ...decodeProfileContent(first.payload.patch)!.fields,
              ...decodeProfileContent(second.payload.patch)!.fields,
            }),
          },
        },
      },
      replay: { ok: true, value: initial },
    });
  });

  it("rejects invalid facts and rolls a failed receipt back with the current pointer", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "bounds");
    const original = save(projectId, "profile-bounds", 0, { topic: known("📝".repeat(512)) });
    expect(
      await f.store.executeResearchCommand({
        ...original,
        operationId: "missing-predecessor",
        payload: { ...original.payload, expectedRevision: 1 },
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "stale_revision", parameters: { currentRevision: 0 } },
    });
    const first = value(await f.store.executeResearchCommand(original));
    const invalid = [
      { deadline: known("2025-02-29") },
      { deadline: known("2026-04-31") },
      { deadline: known("0000-12-25") },
      { weekly_availability_minutes: known(10_081) },
      { weekly_availability_minutes: known(0.25) },
      { goals: { state: "known", items: Array.from({ length: 17 }, () => known("Goal")) } },
      { topic: known("📝".repeat(512) + "x") },
      { topic: { ...known("Context"), origin: { kind: "model_guess" } } },
      { document_language: known("en") },
      { milestones: { state: "known", items: [known({ title: "No done mark" })] } },
      { milestones: { state: "known", items: [known({ title: "Mark", done: "yes" })] } },
    ];
    for (const fields of invalid) {
      const request = {
        ...original,
        operationId: "rejected-fact",
        payload: {
          projectId,
          expectedRevision: 1,
          patch: canonicalJson({ schemaVersion: 2, fields }),
        },
      };
      expect(await f.store.executeResearchCommand(request)).toEqual(failure("invalid_message"));
    }
    // Saves write the current schema version only.
    expect(
      await f.store.executeResearchCommand({
        ...original,
        operationId: "version-one-patch",
        payload: {
          projectId,
          expectedRevision: 1,
          patch: canonicalJson({ schemaVersion: 1, fields: { topic: known("Older shape") } }),
        },
      }),
    ).toEqual(failure("invalid_message"));
    const large = (count: number) => Array.from({ length: count }, () => known("📚".repeat(512)));
    const oversized = save(projectId, "profile-too-big", 1, {
      bibliography: { state: "known", items: large(15) },
    });
    expect(await f.store.executeResearchCommand(oversized)).toEqual(failure("limit_reached"));
    expect(
      await f.store.executeResearchCommand(
        save(projectId, "profile-bounds", 1, { topic: known("different") }),
      ),
    ).toEqual(failure("operation_conflict"));

    const db = f.raw();
    try {
      db.exec(`CREATE TRIGGER reject_profile_receipt BEFORE INSERT ON command_receipts
        WHEN NEW.operation_id='profile-rollback' BEGIN SELECT RAISE(ABORT,'Synthetic write failure'); END`);
      const command = save(projectId, "profile-rollback", 1, {
        deadline: known("2028-02-29"),
        milestones: {
          state: "known",
          items: [
            known({ title: "Review", done: true }),
            known({ title: "Submit", date: "2028-02-29", done: false }),
          ],
        },
      });
      expect(await f.store.executeResearchCommand(command)).toEqual(failure("storage_failed"));
      expect(value(await f.store.readResearch(read(projectId)))).toMatchObject({
        projectId,
        profile: { revisionId: first.resultId, revision: 1, content: original.payload.patch },
      });
      expect(db.prepare("SELECT count(*) FROM thesis_profile_revisions").pluck().get()).toBe(1);
      expect(
        db.prepare("SELECT 1 FROM command_receipts WHERE operation_id='profile-rollback'").get(),
      ).toBeUndefined();
      expect(() => db.exec("UPDATE thesis_profile_revisions SET content='{}'")).toThrow(
        /Immutable/,
      );
      db.exec("DROP TRIGGER reject_profile_receipt");
      const next = value(await f.store.executeResearchCommand(command));
      const unchanged = value(
        await f.store.executeResearchCommand({
          ...command,
          operationId: "identical-field-values",
          payload: { ...command.payload, expectedRevision: 2 },
        }),
      );
      expect(unchanged.profileChange?.revision).toMatchObject({
        revision: 3,
        changedFields: [],
        previousRevisionId: next.resultId,
      });
    } finally {
      db.close();
    }
  });

  it("checks artifact ownership and preserves only exact explicit proposal adoptions", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "author");
    const otherId = await confirmed(f, "foreign");
    f.store.setTaskContext({
      generation: "setup-tests",
      mode: "development",
      connections: setupConnections(),
    });
    const [{ id: ownConversation }] = value(await f.store.readConversations(projectId));
    const [{ id: otherConversation }] = value(await f.store.readConversations(otherId));
    const append = async (operationId: string, conversationId: string) =>
      value(
        await f.store.executeResearchCommand({
          command: "message.append",
          operationId,
          payload: { conversationId, content: "Synthetic supporting message" },
        }),
      ).resultId;
    const foreignMessage = await append("foreign-message", otherConversation);
    const ownMessage = await append("own-message", ownConversation);
    const supporting = (id: string) =>
      ({
        ...known("Researcher's source reference"),
        origin: {
          kind: "artifact_version",
          artifact: "conversation_message",
          id,
          revision: 1,
        },
      }) as const;

    expect(
      await f.store.executeResearchCommand(
        save(projectId, "foreign-origin", 0, {
          bibliography: { state: "known", items: [supporting(foreignMessage)] },
        }),
      ),
    ).toEqual(failure("record_not_found"));
    const first = value(
      await f.store.executeResearchCommand(
        save(projectId, "own-origin", 0, {
          bibliography: { state: "known", items: [supporting(ownMessage)] },
        }),
      ),
    );
    const thirdProjectRead = await f.store.readResearch(read(otherId, first.resultId));
    expect(thirdProjectRead).toEqual(failure("record_not_found"));

    const db = f.raw();
    try {
      const task = value(await f.store.prepareTask());
      expect(task).not.toBeNull();
      value(
        await f.store.recordTaskEvent(
          task!.dispatch.request.attempt,
          { type: "result", sequence: 1, result: { status: "completed" } },
          "Synthetic proposal discussion",
        ),
      );
      // Use the actual completed attempt and its project. The future guidance producer owns proposal creation.
      const attempt = db
        .prepare(
          `SELECT a.id, t.project_id FROM attempts a JOIN tasks t ON t.id=a.task_id
        WHERE a.state='completed' AND t.operation='direct_guidance'`,
        )
        .get() as { id: Uint8Array; project_id: Uint8Array };
      const producerProject = identifier(attempt.project_id);
      const base = producerProject === projectId ? bytes(first.resultId) : null;
      const proposal = newId();
      db.prepare("INSERT INTO thesis_profile_proposals VALUES (?,?,?,?,?,?)").run(
        proposal,
        attempt.project_id,
        attempt.id,
        base,
        "goals",
        canonicalJson("Describe the collection"),
      );
      const adoption = {
        ...known("Describe the collection"),
        origin: {
          kind: "adopted_proposal",
          producer: "virgilio",
          proposalId: identifier(proposal),
          attemptId: identifier(attempt.id),
        },
      } as const;
      const at = base === null ? 0 : 1;
      const wrong = save(producerProject, "fabricated-adoption", at, {
        goals: {
          state: "known",
          items: [{ ...adoption, value: "Altered value" }],
        },
      });
      expect(await f.store.executeResearchCommand(wrong)).toEqual(failure("record_not_found"));
      expect(
        await f.store.executeResearchCommand(
          save(producerProject, "wrong-field", at, {
            questions: { state: "known", items: [adoption] },
          }),
        ),
      ).toEqual(failure("record_not_found"));
      const adopted = value(
        await f.store.executeResearchCommand(
          save(producerProject, "adopted", at, {
            goals: { state: "known", items: [adoption] },
          }),
        ),
      );
      expect(
        value(await f.store.readResearch(read(producerProject, adopted.resultId))),
      ).toMatchObject({
        profile: { content: expect.stringContaining(identifier(attempt.id)) },
      });
      value(
        await f.store.executeResearchCommand(
          save(producerProject, "extend-adopted-list", at + 1, {
            goals: { state: "known", items: [adoption, known("Another goal")] },
          }),
        ),
      );
      // A milestone proposed before schema version 2 has no done mark and adopts as not done.
      const head = db
        .prepare("SELECT revision_id FROM thesis_profile_heads WHERE project_id=?")
        .pluck()
        .get(attempt.project_id) as Uint8Array;
      const legacyProposal = newId();
      db.prepare("INSERT INTO thesis_profile_proposals VALUES (?,?,?,?,?,?)").run(
        legacyProposal,
        attempt.project_id,
        attempt.id,
        head,
        "milestones",
        canonicalJson({ title: "Pilot interviews", date: "2027-03-01" }),
      );
      const milestone = (done: boolean) =>
        ({
          ...known({ title: "Pilot interviews", date: "2027-03-01", done }),
          origin: { ...adoption.origin, proposalId: identifier(legacyProposal) },
        }) as const;
      expect(
        await f.store.executeResearchCommand(
          save(producerProject, "legacy-milestone-done", at + 2, {
            milestones: { state: "known", items: [milestone(true)] },
          }),
        ),
      ).toEqual(failure("record_not_found"));
      value(
        await f.store.executeResearchCommand(
          save(producerProject, "legacy-milestone", at + 2, {
            milestones: { state: "known", items: [milestone(false)] },
          }),
        ),
      );
      value(
        await f.store.executeResearchCommand(
          save(producerProject, "extend-legacy-milestones", at + 3, {
            milestones: {
              state: "known",
              items: [milestone(false), known({ title: "Ethics form", done: false })],
            },
          }),
        ),
      );
      expect(() => db.exec("DELETE FROM thesis_profile_proposals")).toThrow(/Immutable/);
    } finally {
      db.close();
    }
  });

  it("reads a version 1 snapshot as not done and saves the next revision as version 2", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "milestones");
    const first = value(
      await f.store.executeResearchCommand(
        save(projectId, "first-milestones", 0, {
          milestones: {
            state: "known",
            items: [known({ title: "Draft", date: "2027-01-10", done: true })],
          },
        }),
      ),
    );
    // Rewrite the stored snapshot to the released version 1 shape, which has no done mark.
    const legacy = canonicalJson({
      schemaVersion: 1,
      fields: {
        milestones: { state: "known", items: [known({ title: "Draft", date: "2027-01-10" })] },
      },
    });
    const db = f.raw();
    try {
      db.exec("DROP TRIGGER thesis_profile_revision_update");
      db.prepare("UPDATE thesis_profile_revisions SET content=?").run(legacy);
      db.exec(profileObjects.thesis_profile_revision_update);
    } finally {
      db.close();
    }
    const stored = value(await f.store.readResearch(read(projectId))) as {
      profile: { content: string; revisionId: string };
    };
    expect(stored.profile).toMatchObject({ revisionId: first.resultId, content: legacy });
    expect(decodeProfileContent(legacy)).toBeUndefined();
    expect(decodeStoredProfileContent(legacy)).toEqual({
      schemaVersion: 2,
      fields: {
        milestones: {
          state: "known",
          items: [known({ title: "Draft", date: "2027-01-10", done: false })],
        },
      },
    });

    value(
      await f.store.executeResearchCommand(
        save(projectId, "after-legacy", 1, { topic: known("Care networks") }),
      ),
    );
    const next = value(await f.store.readResearch(read(projectId))) as {
      profile: { content: string; revision: number };
    };
    expect(next.profile.revision).toBe(2);
    expect(decodeProfileContent(next.profile.content)).toEqual({
      schemaVersion: 2,
      fields: {
        milestones: {
          state: "known",
          items: [known({ title: "Draft", date: "2027-01-10", done: false })],
        },
        topic: known("Care networks"),
      },
    });
  });
});
