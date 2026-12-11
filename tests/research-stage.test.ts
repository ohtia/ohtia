import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  decodeText,
  encodeEnvelope,
  encodeProfileContent,
  isStageSnapshot,
  localFocusWording,
  type Envelope,
  type FocusIntent,
  type FocusReceipt,
  type FocusSnapshot,
  type ResearchInputs,
  type ResearchOperation,
  type ResearchOutputs,
  failure,
  message,
  policyId,
  researchResultMatches,
  researchStages,
  staleRevision,
  type DiagnosticEvent,
  type Outcome,
  type Request,
  type StageTransitionPayload,
  type StageTransitionDetails,
  type StageCompletionPayload,
  type ProfileReviewDecision,
} from "@ohtia/contracts";
import { bytes, identifier, newId } from "../packages/utility/src/research.js";
import type { DurableProvider } from "../packages/utility/src/durable-provider.js";
import { ResearchService } from "../packages/utility/src/research-service.js";
import {
  preResearchFocusSql,
  preOnboardingCompletionSql,
  preResearchStageSql,
} from "../tooling/storage-legacy-consultation-fixture.mjs";
import { proposeSetup } from "./fixtures/project-setup.js";
import { storageFixture } from "./fixtures/storage.js";

type Fixture = ReturnType<typeof storageFixture>;
const subscriptionId = "selected-thesis";
const stageId = "onboarding";
const scope = (projectId: string) => ({ projectId, stageId, subscriptionId }) as const;

function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(outcome.error.code);
  return outcome.value;
}

async function confirmed({ raw, store }: Fixture, name: string) {
  const { resultId: projectId } = value(
    await store.executeResearchCommand({
      command: "project.create",
      operationId: `project-${name}`,
      payload: {},
    }),
  );
  const proposalId = await proposeSetup(store, raw, projectId);
  value(
    await store.executeResearchCommand({
      command: "project.confirmSetup",
      operationId: `confirm-${name}`,
      payload: { proposalId },
    }),
  );
  return projectId;
}

function profile(projectId: string, expectedRevision: number) {
  return {
    command: "profile.save" as const,
    operationId: `profile-${expectedRevision}`,
    payload: {
      projectId,
      expectedRevision,
      patch: encodeProfileContent({
        schemaVersion: 2,
        fields: {
          topic: expectedRevision === 0 ? { state: "unknown" } : { state: "inapplicable" },
        },
      }),
    },
  };
}

function enter(
  projectId: string,
  {
    stageId = "onboarding",
    expectedRevision = 0,
    ...details
  }: Partial<Omit<StageTransitionPayload, "projectId" | "decision"> & StageTransitionDetails> = {},
) {
  return {
    command: "stage.transition" as const,
    operationId: "start-onboarding",
    payload: {
      projectId,
      stageId,
      expectedRevision,
      decision: {
        profileRevisionId: null,
        reason: "Confirm the initial stage after reviewing the available context.",
        artifacts: [],
        remainingConditions: ["Check institutional requirements."],
        transition: { kind: "enter" },
        ...details,
      },
    } satisfies StageTransitionPayload,
  };
}

function read(
  f: Fixture,
  input: Extract<Request, { operation: "stage.read" | "stage.history" | "stage.receipt" }>,
) {
  return f.store.readResearch(input);
}

const authority = {
  protocol: 1,
  policy: policyId,
  kind: "request",
  requestId: "request",
  operationId: "read-stage",
  windowGeneration: "window",
  serviceGeneration: "service",
} as const;

function snapshot(f: Fixture, projectId: string) {
  return read(f, { ...authority, operation: "stage.read", payload: scope(projectId) });
}

function history(f: Fixture, projectId: string, revision: number) {
  return read(f, {
    ...authority,
    operation: "stage.history",
    payload: { ...scope(projectId), revision },
  });
}

function receipt(f: Fixture, command: ReturnType<typeof enter> | ReturnType<typeof complete>) {
  return read(f, {
    ...authority,
    operation: "stage.receipt",
    payload: { ...command.payload, subscriptionId, operationId: command.operationId },
  });
}

async function researcherMessage(f: Fixture, projectId: string) {
  const { resultId: conversationId } = value(
    await f.store.executeResearchCommand({
      command: "conversation.start",
      operationId: `conversation-${projectId}`,
      payload: { projectId, content: "A synthetic source description the researcher reviewed." },
    }),
  );
  const messages = value(await f.store.readMessages(conversationId));
  return { artifact: "conversation_message", id: messages[0]!.id, revision: 1 } as const;
}

function persistLegacyCompletion(
  f: Fixture,
  projectId: string,
  previousId: string,
  profileId: string,
  messageId: string,
) {
  const db = f.raw();
  const id = newId();
  try {
    db.pragma("foreign_keys = ON");
    const trigger = db
      .prepare("SELECT sql FROM sqlite_schema WHERE name='onboarding_completion_receipt'")
      .pluck()
      .get() as string;
    db.transaction(() => {
      db.exec("DROP TRIGGER onboarding_completion_receipt");
      db.prepare(
        `INSERT INTO research_stage_decisions
        (id,project_id,stage,revision,project_order,kind,preceding_state,previous_decision_id,
         profile_revision_id,operation_id,actor,observed_at,reason,remaining_conditions,next_review_condition)
        VALUES (?,?,'onboarding',2,2,'complete','in-progress',?,?,'test-reviewed-milestone',
          'researcher','2026-01-01T11:00:00.000Z','Reviewed the attributed profile and first focus.','[]',NULL)`,
      ).run(id, bytes(projectId), bytes(previousId), bytes(profileId));
      db.prepare("INSERT INTO research_stage_artifacts VALUES (?,1,?)").run(id, bytes(messageId));
      db.prepare(
        `INSERT INTO command_receipts
        (operation_id,command,payload_sha256,result_id,created_at)
        VALUES ('test-reviewed-milestone','stage.complete',zeroblob(32),?,'2026-01-01T11:00:00.000Z')`,
      ).run(id);
      db.exec(trigger);
    })();
  } finally {
    db.close();
  }
  return identifier(id);
}

function complete(
  projectId: string,
  snapshot: Awaited<ReturnType<typeof completionSnapshot>>,
  operationId = "complete-onboarding",
) {
  return {
    command: "stage.complete" as const,
    operationId,
    payload: {
      projectId,
      stageId,
      expectedRevision: snapshot.revision,
      completion: {
        profileRevisionId: snapshot.profileRevisionId!,
        references: snapshot.review.references,
        reason: "The reviewed context supports a useful local focus.",
        artifacts: [],
        remainingConditions: [
          ...snapshot.review.remainingConditions,
          "Ask about the bibliography later.",
        ],
      },
    } satisfies StageCompletionPayload,
  };
}

async function completionSnapshot(f: Fixture, projectId: string) {
  const stage = value(await snapshot(f, projectId)) as import("@ohtia/contracts").StageSnapshot;
  expect(stage.completion?.status).toBe("ready");
  if (stage.completion?.status !== "ready") throw new Error("Completion inputs unavailable");
  return { ...stage, review: stage.completion };
}

async function reviewProfile(
  f: Fixture,
  projectId: string,
  profileRevisionId: string,
  operationId: string,
  expectedReviewId: string | null = null,
  decision: ProfileReviewDecision = "confirmed",
) {
  return value(
    await f.store.executeResearchCommand({
      command: "profile.review",
      operationId,
      payload: {
        projectId,
        intent: {
          profileRevisionId,
          expectedReviewId,
          decision,
          locale: "en-US",
          remainingConditions: ["The institution has yet to confirm a date."],
        },
      },
    }),
  ).resultId;
}

describe("Onboarding milestone completion", () => {
  it("revalidates the exact profile review and focus after changes, then persists a single partial-profile completion", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "complete");
    const saved = value(await f.store.executeResearchCommand(profile(projectId, 0)));
    const reviewed = await reviewProfile(f, projectId, saved.resultId, "review-1");
    const beforeStart = value(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "focus-before-stage", {
          expectedRevision: 0,
          action: "clarify_question",
          inputs: { profileRevisionId: saved.resultId, stage: null },
        }),
      ),
    );
    const first = value(
      await f.store.executeResearchCommand(enter(projectId, { profileRevisionId: saved.resultId })),
    );
    const firstSnapshot = await completionSnapshot(f, projectId);
    expect(firstSnapshot.review.references).toEqual({
      profileReviewId: reviewed,
      focusId: beforeStart.resultId,
      focusRevision: 1,
    });
    const candidate = complete(projectId, firstSnapshot);
    expect(
      await f.store.executeResearchCommand({
        ...candidate,
        payload: { ...candidate.payload, expectedRevision: 0 },
      }),
    ).toEqual(staleRevision(1));
    // A second thesis remains at revision zero even if named input IDs resolve in the first thesis.
    const otherProject = await confirmed(f, "not-started");
    expect(
      await f.store.executeResearchCommand({
        ...candidate,
        payload: { ...candidate.payload, projectId: otherProject, expectedRevision: 0 },
      }),
    ).toEqual(failure("stage_state_changed"));
    expect(await history(f, otherProject, 1)).toEqual(failure("record_not_found"));

    const current = value(await f.store.executeResearchCommand(profile(projectId, 1)));
    expect(await snapshot(f, projectId)).toMatchObject({
      value: { completion: { status: "profile_review_required" } },
    });
    expect(await f.store.executeResearchCommand(candidate)).toEqual(failure("input_changed"));
    const updatedReview = await reviewProfile(f, projectId, current.resultId, "review-2", reviewed);
    expect(await snapshot(f, projectId)).toMatchObject({
      value: { completion: { status: "feasible_focus_required" } },
    });
    expect(
      await f.store.executeResearchCommand({
        ...candidate,
        payload: {
          ...candidate.payload,
          completion: {
            ...candidate.payload.completion,
            profileRevisionId: current.resultId,
            references: {
              ...candidate.payload.completion.references,
              profileReviewId: updatedReview,
            },
          },
        },
      }),
    ).toEqual(failure("input_changed"));
    const choose = async (revision: number, action: "take_notes" | "write_manuscript") =>
      value(
        await f.store.executeResearchCommand(
          focusChoice(projectId, `focus-${String(revision)}`, {
            expectedRevision: revision,
            action,
            inputs: {
              profileRevisionId: current.resultId,
              stage: { stageId, decisionId: first.resultId, revision: 1 },
            },
          }),
        ),
      );
    await choose(1, "take_notes");
    const previousFocus = complete(projectId, await completionSnapshot(f, projectId));
    const focus = await choose(2, "write_manuscript");
    expect(await f.store.executeResearchCommand(previousFocus)).toEqual(failure("input_changed"));
    const beforeBlocker = complete(projectId, await completionSnapshot(f, projectId));
    const blocker = await reviewProfile(
      f,
      projectId,
      current.resultId,
      "blocked-review",
      updatedReview,
      "unresolved",
    );
    expect(await snapshot(f, projectId)).toMatchObject({
      value: { state: "in-progress", completion: { status: "profile_review_required" } },
    });
    expect(await f.store.executeResearchCommand(beforeBlocker)).toEqual(failure("input_changed"));
    expect(await history(f, projectId, 2)).toEqual(failure("record_not_found"));
    const finalReview = await reviewProfile(
      f,
      projectId,
      current.resultId,
      "final-review",
      blocker,
    );
    const request = complete(projectId, await completionSnapshot(f, projectId));
    expect(
      await f.store.executeResearchCommand({
        ...request,
        payload: {
          ...request.payload,
          completion: { ...request.payload.completion, remainingConditions: [] },
        },
      }),
    ).toEqual(failure("input_changed"));
    const result = value(await f.store.executeResearchCommand(request));
    expect(result.stageDecision).toMatchObject({
      kind: "complete",
      state: "done",
      revision: 2,
      actor: "researcher",
      profileRevisionId: current.resultId,
      reason: request.payload.completion.reason,
      remainingConditions: request.payload.completion.remainingConditions,
      references: { profileReviewId: finalReview, focusId: focus.resultId, focusRevision: 3 },
    });
    expect(
      await f.store.executeResearchCommand({
        ...request,
        operationId: "duplicate-confirmation",
        payload: { ...request.payload, expectedRevision: 2 },
      }),
    ).toEqual(failure("stage_state_changed"));
    expect(await history(f, projectId, 3)).toEqual(failure("record_not_found"));
    await f.store.close();
    await f.store.open();
    expect(await f.store.executeResearchCommand(request)).toEqual({ ok: true, value: result });
    expect(await receipt(f, request)).toMatchObject({ ok: true, value: { receipt: result } });
    expect(await history(f, projectId, 2)).toEqual({ ok: true, value: result.stageDecision });
    expect(
      await receipt(f, {
        ...request,
        payload: {
          ...request.payload,
          completion: { ...request.payload.completion, reason: "Changed" },
        },
      }),
    ).toEqual(failure("operation_conflict"));
    expect(
      await receipt(f, { ...candidate, operationId: first.stageDecision!.operationId }),
    ).toEqual(failure("operation_conflict"));
    expect(
      await f.store.executeResearchCommand({ ...request, command: "stage.transition" } as never),
    ).toEqual(failure("invalid_message"));
  });

  it("requires a useful next focus after the selected profile review has been performed", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "complete-suggestion");
    const command = profile(projectId, 0);
    const saved = value(
      await f.store.executeResearchCommand({
        ...command,
        payload: {
          ...command.payload,
          patch: encodeProfileContent({
            schemaVersion: 2,
            fields: {
              working_point: {
                state: "known",
                value: "Working notes",
                origin: { kind: "researcher_statement" },
              },
            },
          }),
        },
      }),
    );
    const stage = value(
      await f.store.executeResearchCommand(enter(projectId, { profileRevisionId: saved.resultId })),
    );
    const inputs = {
      profileRevisionId: saved.resultId,
      stage: { stageId, decisionId: stage.resultId, revision: 1 },
    };
    const choose = (
      actionId: "review_profile" | "report_question",
      action: "review_existing_work" | "clarify_question",
      expectedRevision: number,
    ) =>
      f.store.executeResearchCommand(
        focusChoice(projectId, actionId, {
          action,
          inputs,
          expectedRevision,
          suggestion: {
            actionId,
            inputs,
            locale: "en-US",
            wording: localFocusWording("en-US", actionId, action),
          },
        }),
      );
    value(await choose("review_profile", "review_existing_work", 0));
    await reviewProfile(f, projectId, saved.resultId, "reviewed-for-focus");
    expect(await snapshot(f, projectId)).toMatchObject({
      value: { state: "in-progress", completion: { status: "feasible_focus_required" } },
    });
    value(await choose("report_question", "clarify_question", 1));
    const ready = value(await snapshot(f, projectId));
    expect(isStageSnapshot(ready)).toBe(true);
    expect(ready).toMatchObject({
      completion: {
        status: "ready",
        focusSuggestion: {
          locale: "en-US",
          wording: localFocusWording("en-US", "report_question", "clarify_question"),
        },
      },
    });
  });

  it("upgrades schema 46 with retained inputs and rolls back completion when its receipt cannot be committed", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "complete-upgrade");
    const saved = value(await f.store.executeResearchCommand(profile(projectId, 0)));
    const started = value(
      await f.store.executeResearchCommand(enter(projectId, { profileRevisionId: saved.resultId })),
    );
    expect(await snapshot(f, projectId)).toMatchObject({
      value: { completion: { status: "profile_review_required" } },
    });
    await reviewProfile(f, projectId, saved.resultId, "review-upgrade");
    expect(await snapshot(f, projectId)).toMatchObject({
      value: { completion: { status: "feasible_focus_required" } },
    });
    await f.store.executeResearchCommand(
      focusChoice(projectId, "focus-upgrade", {
        expectedRevision: 0,
        action: "take_notes",
        inputs: { profileRevisionId: saved.resultId, stage: null },
      }),
    );
    await f.store.close();
    const prior = f.raw();
    prior.exec(preOnboardingCompletionSql);
    expect(prior.pragma("user_version", { simple: true })).toBe(46);
    prior.close();
    await f.store.open();
    const upgraded = f.raw();
    expect(upgraded.pragma("user_version", { simple: true })).toBe(47);
    const request = complete(projectId, await completionSnapshot(f, projectId));
    upgraded.exec(
      "CREATE TRIGGER refuse_completion BEFORE INSERT ON command_receipts WHEN NEW.command='stage.complete' BEGIN SELECT RAISE(ABORT,'Synthetic receipt refusal'); END",
    );
    expect(await f.store.executeResearchCommand(request)).toEqual(failure("storage_failed"));
    expect(await history(f, projectId, 1)).toEqual({ ok: true, value: started.stageDecision });
    expect(await history(f, projectId, 2)).toEqual(failure("record_not_found"));
    expect(
      upgraded.prepare("SELECT count(*) AS hits FROM onboarding_completion_inputs").get(),
    ).toEqual({ hits: 0 });
    upgraded.exec("DROP TRIGGER refuse_completion");
    const completed = value(await f.store.executeResearchCommand(request));
    expect(() => upgraded.exec("UPDATE onboarding_completion_inputs SET focus_revision=0")).toThrow(
      "Immutable Onboarding completion inputs",
    );
    expect(() => upgraded.exec("DELETE FROM onboarding_completion_inputs")).toThrow(
      "Immutable Onboarding completion inputs",
    );
    upgraded.close();
    const reopen = enter(projectId, {
      expectedRevision: 2,
      profileRevisionId: saved.resultId,
      transition: {
        kind: "reopen",
        reviewedDecisionId: completed.resultId,
        nextReviewCondition: "Recheck the focus.",
      },
    });
    value(
      await f.store.executeResearchCommand({ ...reopen, operationId: "reopen-real-completion" }),
    );
    expect(await receipt(f, request)).toMatchObject({ value: { receipt: completed } });
    expect(await history(f, projectId, 2)).toEqual({ ok: true, value: completed.stageDecision });
  });
});

describe("research stage decisions in file-backed SQLite", () => {
  it("upgrades schema 39 with its profile and receipt intact and reads each stage without opening it", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "previous-schema");
    const command = profile(projectId, 0);
    const saved = value(await f.store.executeResearchCommand(command));
    await f.store.close();
    const prior = f.raw();
    prior.exec(preResearchStageSql);
    expect(prior.pragma("user_version", { simple: true })).toBe(39);
    prior.close();
    await f.store.open();
    const upgraded = f.raw();
    expect(upgraded.pragma("user_version", { simple: true })).toBe(47);
    upgraded.close();
    const checkpointDir = path.join(f.root, "recovery", "migrations");
    expect(
      fs.readdirSync(checkpointDir).some((id) => {
        const manifest = path.join(checkpointDir, id, "manifest.json");
        return (
          fs.existsSync(manifest) &&
          JSON.parse(fs.readFileSync(manifest, "utf8")).sourceRevision === 39
        );
      }),
    ).toBe(true);
    expect(await f.store.executeResearchCommand(command)).toEqual({ ok: true, value: saved });
    expect(
      await f.store.readResearch({
        ...authority,
        operation: "profile.read",
        payload: { projectId, subscriptionId, revisionId: saved.resultId },
      }),
    ).toMatchObject({
      ok: true,
      value: { profile: { revisionId: saved.resultId, content: command.payload.patch } },
    });
    for (const stageId of researchStages) {
      expect(
        value(
          await read(f, {
            ...authority,
            operation: "stage.read",
            payload: { projectId, stageId, subscriptionId },
          }),
        ),
      ).toEqual({
        projectId,
        stageId,
        profileRevisionId: saved.resultId,
        state: "not-started",
        decisionId: null,
        revision: 0,
        latestEntry: null,
        completion: null,
        enter: stageId === "onboarding" ? "available" : "workflow_unavailable",
        reopen: stageId === "onboarding" ? "wrong_state" : "workflow_unavailable",
      });
    }
    expect(await history(f, projectId, 1)).toEqual(failure("record_not_found"));
    expect(
      await f.store.executeResearchCommand(
        enter(projectId, { stageId: "literature", profileRevisionId: saved.resultId }),
      ),
    ).toEqual(failure("stage_unavailable"));
  });

  it("serializes two first entries and reconciles only the canonical winning request", async () => {
    const diagnostics: DiagnosticEvent[] = [];
    const f = storageFixture((event) => diagnostics.push(event));
    await f.store.open();
    const projectId = await confirmed(f, "concurrent");
    const command = enter(projectId);
    const contender = { ...command, operationId: "competing-entry" };
    const [first, concurrent] = await Promise.all([
      f.store.executeResearchCommand(command),
      f.store.executeResearchCommand(contender),
    ]);
    expect(concurrent).toEqual(failure("busy"));
    expect(await f.store.executeResearchCommand(contender)).toEqual(staleRevision(1));
    const saved = value(first);
    expect(value(await history(f, projectId, 1))).toEqual(saved.stageDecision);
    expect(value(await snapshot(f, projectId))).toMatchObject({
      state: "in-progress",
      revision: 1,
      decisionId: saved.resultId,
      latestEntry: { stageId, revision: 1, decisionId: saved.resultId },
    });
    expect(
      await f.store.executeResearchCommand({
        ...contender,
        payload: { ...contender.payload, expectedRevision: 1 },
      }),
    ).toEqual(failure("stage_state_changed"));
    expect(value(await receipt(f, contender))).toEqual({
      projectId,
      stageId,
      operationId: contender.operationId,
      receipt: null,
    });
    expect(value(await receipt(f, command))).toMatchObject({ receipt: saved });
    const changed = {
      ...command,
      payload: {
        ...command.payload,
        decision: { ...command.payload.decision, reason: "A different choice" },
      },
    };
    expect(await receipt(f, changed)).toEqual(failure("operation_conflict"));
    expect(await f.store.executeResearchCommand(changed)).toEqual(failure("operation_conflict"));
    expect(await f.store.executeResearchCommand(command)).toEqual(first);
    expect(await history(f, projectId, 2)).toEqual(failure("record_not_found"));
    expect(
      await f.store.executeResearchCommand({
        ...contender,
        payload: { ...contender.payload, stageId: "literature" },
      }),
    ).toEqual(failure("stage_unavailable"));
    const failures = diagnostics.filter(({ event_name }) => event_name === "ohtia.research.failed");
    expect(failures.map(({ error_code }) => error_code)).toEqual([
      "busy",
      "stale_revision",
      "stage_state_changed",
      "operation_conflict",
      "stage_unavailable",
    ]);
  });

  it("enforces the stage chain, artifact ownership, receipt pairing and immutability in SQLite", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "schema");
    const otherProject = await confirmed(f, "schema-other");
    const local = await researcherMessage(f, projectId);
    const foreign = await researcherMessage(f, otherProject);
    const entered = value(await f.store.executeResearchCommand(enter(projectId)));
    const db = f.raw();
    try {
      db.pragma("foreign_keys = ON");
      const previousId = bytes(entered.resultId);
      const project = bytes(projectId);
      const completionId = newId();
      const append = db.prepare(`INSERT INTO research_stage_decisions
        (id,project_id,stage,revision,project_order,kind,preceding_state,previous_decision_id,
         operation_id,actor,observed_at,reason,remaining_conditions,next_review_condition)
        VALUES (?,?,'onboarding',?,2,?,?,?,'raw-stage-fixture',
          'researcher','2026-01-01T11:00:00.000Z','Reviewed the attributed context.','[]',?)`);
      const attach = db.prepare("INSERT INTO research_stage_artifacts VALUES (?,1,?)");
      const receipt = db.prepare(`INSERT INTO command_receipts
        (operation_id,command,payload_sha256,result_id,created_at)
        VALUES ('raw-stage-fixture',?,zeroblob(32),?,'2026-01-01T11:00:00.000Z')`);

      expect(() => append.run(newId(), project, 1, "enter", "not-started", null, null)).toThrow(
        "Invalid research stage predecessor",
      );
      expect(() =>
        append.run(newId(), project, 3, "reopen", "done", previousId, "Recheck scope."),
      ).toThrow("Invalid research stage predecessor");

      const complete = () =>
        append.run(completionId, project, 2, "complete", "in-progress", previousId, null);
      expect(() =>
        db.transaction(() => {
          complete();
        })(),
      ).toThrow("FOREIGN KEY");
      expect(() =>
        db.transaction(() => {
          complete();
          receipt.run("stage.transition", completionId);
        })(),
      ).toThrow("Invalid research stage receipt");

      expect(() =>
        db.transaction(() => {
          complete();
          receipt.run("stage.complete", completionId);
        })(),
      ).toThrow("Invalid Onboarding completion receipt");
      const trigger = db
        .prepare("SELECT sql FROM sqlite_schema WHERE name='onboarding_completion_receipt'")
        .pluck()
        .get() as string;
      db.transaction(() => {
        db.exec("DROP TRIGGER onboarding_completion_receipt");
        complete();
        expect(() => attach.run(completionId, bytes(foreign.id))).toThrow(
          "Invalid research stage artifact",
        );
        attach.run(completionId, bytes(local.id));
        receipt.run("stage.complete", completionId);
        db.exec(trigger);
      })();

      expect(() => attach.run(previousId, bytes(local.id))).toThrow(
        "Invalid research stage artifact",
      );
      expect(() =>
        db
          .prepare("UPDATE research_stage_decisions SET reason=? WHERE id=?")
          .run("A different decision.", completionId),
      ).toThrow("Immutable research stage decision");
      expect(() =>
        db.prepare("DELETE FROM research_stage_artifacts WHERE decision_id=?").run(completionId),
      ).toThrow("Immutable research stage artifact");
    } finally {
      db.close();
    }
    expect(value(await history(f, projectId, 2))).toMatchObject({
      kind: "complete",
      artifacts: [local],
      decisionId: expect.any(String),
    });
    expect(await history(f, otherProject, 2)).toEqual(failure("record_not_found"));
  });

  it("rejects stale profile context, cross-project evidence, and failed receipt writes without changing history", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "current");
    const outside = await confirmed(f, "outside");
    const artifact = await researcherMessage(f, outside);
    const { resultId: profileRevisionId } = value(
      await f.store.executeResearchCommand(profile(projectId, 0)),
    );
    const earlier = enter(projectId);
    expect(await f.store.executeResearchCommand(earlier)).toEqual(failure("input_changed"));
    const command = enter(projectId, { profileRevisionId });
    const profileRead = {
      ...authority,
      operation: "profile.read",
      payload: { projectId, subscriptionId, revisionId: null },
    } as const;
    const previousProfile = value(await f.store.readResearch(profileRead));
    expect(
      await f.store.executeResearchCommand(
        enter(projectId, { profileRevisionId, artifacts: [artifact] }),
      ),
    ).toEqual(failure("record_not_found"));
    expect(await f.store.executeResearchCommand(enter(projectId, { reason: "  " }))).toEqual(
      failure("invalid_message"),
    );
    expect(
      await f.store.executeResearchCommand(enter(projectId, { reason: "📝".repeat(257) })),
    ).toEqual(failure("invalid_message"));
    const raw = f.raw();
    raw.exec(`CREATE TRIGGER reject_stage_receipt BEFORE INSERT ON command_receipts
      WHEN NEW.command='stage.transition' BEGIN SELECT RAISE(ABORT,'Synthetic receipt rejection'); END`);
    expect(await f.store.executeResearchCommand(command)).toEqual(failure("storage_failed"));
    raw.exec("DROP TRIGGER reject_stage_receipt");
    raw.close();
    expect(value(await snapshot(f, projectId))).toMatchObject({
      revision: 0,
      state: "not-started",
      latestEntry: null,
      profileRevisionId,
    });
    expect(value(await f.store.readResearch(profileRead))).toEqual(previousProfile);
    expect(value(await receipt(f, command))).toMatchObject({ receipt: null });
    const saved = value(await f.store.executeResearchCommand(command));
    expect(value(await history(f, projectId, 1))).toEqual(saved.stageDecision);
    expect(await history(f, outside, 1)).toEqual(failure("record_not_found"));
    expect(
      await receipt(f, { ...command, payload: { ...command.payload, projectId: outside } }),
    ).toEqual(failure("operation_conflict"));
  });

  it("reopens an exact persisted milestone and retains its reviewed context after restart", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "reviewed");
    const artifact = await researcherMessage(f, projectId);
    const { resultId: oldProfile } = value(
      await f.store.executeResearchCommand(profile(projectId, 0)),
    );
    const first = enter(projectId, { profileRevisionId: oldProfile });
    const started = value(await f.store.executeResearchCommand(first));
    const reviewedDecisionId = persistLegacyCompletion(
      f,
      projectId,
      started.resultId,
      oldProfile,
      artifact.id,
    );
    const complete = value(await history(f, projectId, 2));
    expect(complete).toMatchObject({
      decisionId: reviewedDecisionId,
      kind: "complete",
      state: "done",
      profileRevisionId: oldProfile,
      artifacts: [artifact],
    });
    expect(value(await snapshot(f, projectId))).toMatchObject({
      state: "done",
      enter: "wrong_state",
      reopen: "available",
      latestEntry: { decisionId: started.resultId },
    });
    const { resultId: profileRevisionId } = value(
      await f.store.executeResearchCommand(profile(projectId, 1)),
    );
    const command = {
      ...enter(projectId, {
        expectedRevision: 2,
        profileRevisionId,
        reason: "A scope change calls for another review.",
        artifacts: [artifact],
        transition: {
          kind: "reopen",
          reviewedDecisionId,
          nextReviewCondition: "Confirm the revised focus.",
        },
      }),
      operationId: "reopen-onboarding",
    };
    expect(
      await f.store.executeResearchCommand({
        ...command,
        payload: { ...command.payload, expectedRevision: 1 },
      }),
    ).toEqual(staleRevision(2));
    expect(
      await f.store.executeResearchCommand({
        ...command,
        payload: {
          ...command.payload,
          decision: {
            ...command.payload.decision,
            transition: {
              kind: "reopen",
              reviewedDecisionId: started.resultId,
              nextReviewCondition: "Review.",
            },
          },
        },
      }),
    ).toEqual(failure("input_changed"));
    const saved = value(await f.store.executeResearchCommand(command));
    expect(saved.stageDecision).toMatchObject({
      revision: 3,
      precedingState: "done",
      state: "in-progress",
      kind: "reopen",
      actor: "researcher",
      profileRevisionId,
      reviewedDecisionId,
      affectedProfileRevisionId: oldProfile,
      affectedOutputs: [artifact],
      nextReviewCondition: "Confirm the revised focus.",
    });
    expect(value(await snapshot(f, projectId))).toMatchObject({
      revision: 3,
      latestEntry: { decisionId: saved.resultId },
    });
    await f.store.close();
    await f.store.open();
    expect(value(await history(f, projectId, 2))).toEqual(complete);
    expect(value(await history(f, projectId, 3))).toEqual(saved.stageDecision);
    expect(value(await receipt(f, command))).toMatchObject({ receipt: saved });
    expect(value(await f.store.executeResearchCommand(first))).toEqual(started);
    await f.store.close();
    const verification = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { DurableStore } from "./packages/utility/dist/index.js";
       const [options, history, profile, command] = process.argv.slice(1).map(JSON.parse);
       const store = new DurableStore({ ...options, assertAdmission() {} });
       await store.open();
       const reviewed = await store.readResearch(history);
       const exactProfile = await store.readResearch(profile);
       const replay = await store.executeResearchCommand(command);
       await store.close();
       process.stdout.write(JSON.stringify({ reviewed, exactProfile, replay }));`,
        JSON.stringify(f.options),
        JSON.stringify({
          ...authority,
          operation: "stage.history",
          payload: { ...scope(projectId), revision: 2 },
        }),
        JSON.stringify({
          ...authority,
          operation: "profile.read",
          payload: { projectId, subscriptionId, revisionId: oldProfile },
        }),
        JSON.stringify(command),
      ],
      { encoding: "utf8" },
    );
    expect(JSON.parse(verification)).toMatchObject({
      reviewed: { ok: true, value: complete },
      exactProfile: { ok: true, value: { profile: { revisionId: oldProfile } } },
      replay: { ok: true, value: saved },
    });
  });
});

function focusChoice(projectId: string, operationId: string, intent: Partial<FocusIntent> = {}) {
  return {
    command: "focus.select",
    operationId,
    payload: {
      projectId,
      intent: {
        expectedRevision: 0,
        action: "capture_context",
        inputs: { profileRevisionId: null, stage: null },
        suggestion: null,
        ...intent,
      },
    },
  } as const;
}

async function focusSnapshot(f: Fixture, projectId: string, revision: number | null = null) {
  return value(
    await f.store.readResearch({
      ...authority,
      operation: "focus.read",
      payload: { projectId, subscriptionId, revision },
    }),
  ) as FocusSnapshot;
}

describe("research focus in file-backed SQLite", () => {
  it("checks weekly suggestion eligibility and the active stage inside the focus write", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "weekly-scope");
    const inputs = { profileRevisionId: null, stage: null };
    const interest = {
      actionId: "capture_interests",
      locale: "en-US",
      wording: message("en-US", "navigator.weekly.capture_interests.what"),
      inputs,
    } as const;
    expect(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "unavailable-deadline", {
          suggestion: {
            ...interest,
            actionId: "clarify_deadline",
            wording: message("en-US", "navigator.weekly.clarify_deadline.what"),
          },
        }),
      ),
    ).toEqual(failure("input_changed"));
    const stage = value(
      await f.store.executeResearchCommand(enter(projectId, { profileRevisionId: null })),
    );
    expect(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "old-suggestion-scope", {
          suggestion: interest,
        }),
      ),
    ).toEqual(failure("input_changed"));
    expect((await focusSnapshot(f, projectId)).focus).toBeNull();
    const current = { ...inputs, stage: { stageId, revision: 1, decisionId: stage.resultId } };
    const command = focusChoice(projectId, "current-weekly-action", {
      inputs: current,
      suggestion: { ...interest, inputs: current },
    });
    const saved = value(await f.store.executeResearchCommand(command));
    expect(saved.focus?.suggestion).toEqual(command.payload.intent.suggestion);
    const profileSave = value(await f.store.executeResearchCommand(profile(projectId, 0)));
    expect(value(await f.store.executeResearchCommand(command))).toEqual(saved);
    expect((await focusSnapshot(f, projectId)).focus?.suggestion).toEqual(
      command.payload.intent.suggestion,
    );

    const latest = {
      ...current,
      profileRevisionId: profileSave.profileChange!.revision.revisionId,
    };
    const continued = {
      actionId: "continue_current_focus",
      locale: "en-US",
      wording: message("en-US", "navigator.focus.action.take_notes"),
      inputs: latest,
    } as const;
    expect(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "unavailable-continuation", {
          expectedRevision: 1,
          action: "take_notes",
          inputs: latest,
          suggestion: continued,
        }),
      ),
    ).toEqual(failure("input_changed"));
    value(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "choose-notes", {
          expectedRevision: 1,
          action: "take_notes",
          inputs: latest,
        }),
      ),
    );
    const kept = value(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "continue-notes", {
          expectedRevision: 2,
          action: "take_notes",
          inputs: latest,
          suggestion: continued,
        }),
      ),
    );
    expect(kept.focus?.suggestion).toEqual(continued);

    const update = profile(projectId, 1);
    const work = value(
      await f.store.executeResearchCommand({
        ...update,
        payload: {
          ...update.payload,
          patch: encodeProfileContent({
            schemaVersion: 2,
            fields: {
              working_point: {
                state: "known",
                value: "Interview notes",
                origin: { kind: "researcher_statement" },
              },
            },
          }),
        },
      }),
    );
    const reviewInputs = { ...latest, profileRevisionId: work.profileChange!.revision.revisionId };
    const toReview = {
      actionId: "review_profile",
      locale: "en-US",
      inputs: reviewInputs,
      wording: message("en-US", "navigator.weekly.review_profile.what"),
    } as const;
    const reviewChoice = focusChoice(projectId, "choose-profile-review", {
      expectedRevision: 3,
      action: "review_existing_work",
      inputs: reviewInputs,
      suggestion: toReview,
    });
    expect(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "wrong-catalog-wording", {
          ...reviewChoice.payload.intent,
          suggestion: { ...toReview, wording: "Arbitrary wording" },
        }),
      ),
    ).toEqual(failure("input_changed"));
    expect(value(await f.store.executeResearchCommand(reviewChoice)).focus?.suggestion).toEqual(
      toReview,
    );
    value(
      await f.store.executeResearchCommand({
        command: "profile.review",
        operationId: "finish-profile-review",
        payload: {
          projectId,
          intent: {
            profileRevisionId: reviewInputs.profileRevisionId,
            expectedReviewId: null,
            locale: "en-US",
            decision: "unresolved",
            remainingConditions: ["Check interview provenance."],
          },
        },
      }),
    );
    expect(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "duplicate-profile-review", {
          ...reviewChoice.payload.intent,
          expectedRevision: 4,
        }),
      ),
    ).toEqual(failure("input_changed"));
  });

  it("upgrades the previous schema, preserves independent stage state and appends choices with exact receipts", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "focus-upgrade");
    const foreign = await confirmed(f, "focus-foreign");
    const originalProfile = value(await f.store.executeResearchCommand(profile(projectId, 0)));
    const profileId = originalProfile.profileChange!.revision.revisionId;
    await f.store.close();
    const prior = f.raw();
    prior.exec(preResearchFocusSql);
    expect(prior.pragma("user_version", { simple: true })).toBe(45);
    prior.close();
    await f.store.open();
    expect(await focusSnapshot(f, projectId)).toMatchObject({
      currentProfileRevisionId: profileId,
      focus: null,
    });
    const first = focusChoice(projectId, "first-focus", {
      inputs: { profileRevisionId: profileId, stage: null },
    });
    const initial = value(await f.store.executeResearchCommand(first));
    expect(initial.focus).toMatchObject({
      revision: 1,
      action: "capture_context",
      actor: "researcher",
    });
    expect(value(await snapshot(f, projectId))).toMatchObject({
      state: "not-started",
      revision: 0,
    });
    const saved = value(await f.store.executeResearchCommand(profile(projectId, 1)));
    const editedId = saved.profileChange!.revision.revisionId;
    expect((await focusSnapshot(f, projectId)).changedFields).toEqual(["topic"]);
    const stale = focusChoice(projectId, "stale-focus", {
      expectedRevision: 1,
      inputs: { profileRevisionId: profileId, stage: null },
    });
    expect(await f.store.executeResearchCommand(stale)).toEqual(failure("input_changed"));
    const stage = value(
      await f.store.executeResearchCommand(enter(projectId, { profileRevisionId: editedId })),
    );
    const stageRef = { stageId, decisionId: stage.resultId, revision: 1 } as const;
    const inputs = { profileRevisionId: editedId, stage: stageRef };
    const suggestion = {
      actionId: "ask-question-1",
      wording: "Préciser la question retenue",
      locale: "fr-FR",
      inputs,
    } as const;
    const second = focusChoice(projectId, "second-focus", {
      expectedRevision: 1,
      action: "clarify_question",
      inputs,
      suggestion,
    });
    expect(
      await f.store.executeResearchCommand(
        focusChoice(foreign, "wrong-stage", {
          inputs: { profileRevisionId: null, stage: stageRef },
        }),
      ),
    ).toEqual(failure("input_changed"));
    expect(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "missing-work", {
          expectedRevision: 1,
          action: "review_existing_work",
          inputs,
        }),
      ),
    ).toEqual(failure("input_changed"));
    expect(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "wrong-suggestion", {
          ...second.payload.intent,
          suggestion: { ...suggestion, inputs: { ...inputs, stage: null } },
        }),
      ),
    ).toEqual(failure("invalid_message"));
    const concurrent = focusChoice(projectId, "concurrent-focus", {
      expectedRevision: 1,
      action: "take_notes",
      inputs,
    });
    const [chosen, competing] = await Promise.all([
      f.store.executeResearchCommand(second),
      f.store.executeResearchCommand(concurrent),
    ]);
    expect(competing).toEqual(failure("busy"));
    expect(await f.store.executeResearchCommand(concurrent)).toEqual(staleRevision(2));
    const committed = value(chosen);
    await f.store.close();
    await f.store.open();
    expect(await focusSnapshot(f, projectId)).toMatchObject({
      focus: { suggestion, revision: 2, inputs },
      changedFields: [],
      stageChanged: false,
    });
    expect((await focusSnapshot(f, projectId, 1)).focus).toEqual(initial.focus);
    expect(await f.store.executeResearchCommand(first)).toEqual({ ok: true, value: initial });
    expect(
      await f.store.executeResearchCommand({
        ...first,
        payload: { ...first.payload, intent: { ...first.payload.intent, action: "take_notes" } },
      }),
    ).toEqual(failure("operation_conflict"));
    const receipt = value(
      await f.store.readResearch({
        ...authority,
        operation: "focus.receipt",
        payload: { ...second.payload, subscriptionId, operationId: second.operationId },
      }),
    ) as FocusReceipt;
    expect(receipt.receipt).toEqual(committed);
    value(
      await f.store.executeResearchCommand({
        command: "profile.save",
        operationId: "focus-suggestion-context",
        payload: {
          projectId,
          expectedRevision: 2,
          patch: encodeProfileContent({
            schemaVersion: 2,
            fields: { deadline: { state: "unknown" } },
          }),
        },
      }),
    );
    expect(await focusSnapshot(f, projectId)).toMatchObject({
      focus: { suggestion, revision: 2 },
      changedFields: ["deadline"],
    });
  });

  it("retains related edits across restoration and keeps local writing feasible during stage changes", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "returning");
    const initial = value(await f.store.executeResearchCommand(profile(projectId, 0)));
    const initialId = initial.profileChange!.revision.revisionId;
    const stage = value(
      await f.store.executeResearchCommand(enter(projectId, { profileRevisionId: initialId })),
    );
    const inputs = {
      profileRevisionId: initialId,
      stage: { stageId, decisionId: stage.resultId, revision: 1 },
    } as const;
    value(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "returning-focus", {
          action: "clarify_question",
          inputs,
        }),
      ),
    );
    value(await f.store.executeResearchCommand(profile(projectId, 1)));
    const restored = value(
      await f.store.executeResearchCommand({
        ...profile(projectId, 0),
        operationId: "restore-profile",
        payload: { ...profile(projectId, 0).payload, expectedRevision: 2 },
      }),
    ).profileChange!.revision.revisionId;
    const message = await researcherMessage(f, projectId);
    const done = persistLegacyCompletion(f, projectId, stage.resultId, restored, message.id);
    expect(await focusSnapshot(f, projectId)).toMatchObject({
      changedFields: ["topic"],
      stageChanged: true,
      availableActions: expect.arrayContaining(["write_manuscript", "take_notes"]),
    });
    const reopened = value(
      await f.store.executeResearchCommand({
        ...enter(projectId),
        operationId: "reopen-current-focus",
        payload: {
          ...enter(projectId).payload,
          expectedRevision: 2,
          decision: {
            ...enter(projectId).payload.decision,
            profileRevisionId: restored,
            transition: {
              kind: "reopen",
              reviewedDecisionId: done,
              nextReviewCondition: "Check draft.",
            },
          },
        },
      }),
    );
    expect(value(await snapshot(f, projectId))).toMatchObject({
      latestEntry: { stageId, decisionId: reopened.resultId, revision: 3 },
    });
    const replacement = focusChoice(projectId, "write-current-focus", {
      expectedRevision: 1,
      action: "write_manuscript",
      inputs: { profileRevisionId: restored, stage: null },
    });
    const db = f.raw();
    db.exec(`CREATE TRIGGER reject_focus_receipt BEFORE INSERT ON command_receipts
      WHEN NEW.command='focus.select' BEGIN SELECT RAISE(ABORT,'Synthetic rejection'); END`);
    expect(await f.store.executeResearchCommand(replacement)).toEqual(failure("storage_failed"));
    db.exec("DROP TRIGGER reject_focus_receipt");
    db.close();
    expect((await focusSnapshot(f, projectId)).focus?.revision).toBe(1);
    value(await f.store.executeResearchCommand(replacement));
    expect((await focusSnapshot(f, projectId)).focus?.action).toBe("write_manuscript");
  });

  it("enforces the focus history and receipt constraints in SQLite", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "focus-constraints");
    const other = await confirmed(f, "foreign-focus-constraints");
    const saved = value(await f.store.executeResearchCommand(profile(projectId, 0)));
    const profileId = saved.resultId;
    const stage = value(
      await f.store.executeResearchCommand(enter(projectId, { profileRevisionId: profileId })),
    );
    const selected = value(
      await f.store.executeResearchCommand(
        focusChoice(projectId, "checked-focus", {
          inputs: {
            profileRevisionId: profileId,
            stage: { stageId, revision: 1, decisionId: stage.resultId },
          },
        }),
      ),
    );
    const db = f.raw();
    const candidate = newId();
    const timestamp = "2026-01-01T11:00:00.000Z";
    try {
      db.pragma("foreign_keys = ON");
      const insert = db.prepare(`INSERT INTO research_focus_revisions
        (id,project_id,revision,action,profile_revision_id,stage,stage_decision_id,stage_revision,actor,observed_at,operation_id)
        VALUES (?, ?, ?, 'take_notes', ?, ?, ?, ?, 'researcher', ?, 'synthetic-focus')`);
      const attempt = (
        owner: string,
        revision: number,
        profileVersion: string | null,
        stageDecision: string | null,
        stageRevision: number | null,
      ) =>
        insert.run(
          candidate,
          bytes(owner),
          revision,
          profileVersion ? bytes(profileVersion) : null,
          stageDecision ? stageId : null,
          stageDecision ? bytes(stageDecision) : null,
          stageRevision,
          timestamp,
        );
      expect(() => attempt(projectId, 1, profileId, null, null)).toThrow(
        /Invalid research focus inputs/,
      );
      expect(() => attempt(other, 1, profileId, null, null)).toThrow(
        /Invalid research focus inputs/,
      );
      expect(() => attempt(other, 1, null, stage.resultId, 1)).toThrow(
        /Invalid research focus inputs/,
      );
      expect(() =>
        db
          .prepare("UPDATE research_focus_revisions SET action='take_notes' WHERE id=?")
          .run(bytes(selected.resultId)),
      ).toThrow(/Immutable research focus revision/);
      expect(() =>
        db.prepare("DELETE FROM research_focus_revisions WHERE id=?").run(bytes(selected.resultId)),
      ).toThrow(/Immutable research focus revision/);

      const edited = value(await f.store.executeResearchCommand(profile(projectId, 1)));
      const evidence = await researcherMessage(f, projectId);
      const completed = persistLegacyCompletion(
        f,
        projectId,
        stage.resultId,
        edited.resultId,
        evidence.id,
      );
      expect(() => attempt(projectId, 2, profileId, null, null)).toThrow(
        /Invalid research focus inputs/,
      );
      expect(() => attempt(projectId, 2, edited.resultId, stage.resultId, 1)).toThrow(
        /Invalid research focus inputs/,
      );
      expect(() => attempt(projectId, 2, edited.resultId, completed, 2)).toThrow(
        /Invalid research focus inputs/,
      );

      const insertReceipt = db.prepare(`INSERT INTO command_receipts
        (operation_id,command,payload_sha256,result_id,created_at)
        VALUES (?, 'focus.select', zeroblob(32), ?, ?)`);
      expect(() => insertReceipt.run("no-focus", candidate, timestamp)).toThrow(
        /Invalid research focus receipt/,
      );
      expect(
        db.transaction(() => {
          attempt(projectId, 2, edited.resultId, null, null);
          insertReceipt.run("synthetic-focus", bytes(selected.resultId), timestamp);
        }),
      ).toThrow(/Invalid research focus receipt/);
      expect(db.prepare("SELECT count(*) FROM research_focus_revisions").pluck().get()).toBe(1);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("uses the scoped research wire for choices, subscriptions and replay without invoking a provider", async () => {
    const f = storageFixture();
    await f.store.open();
    const projectId = await confirmed(f, "focus-ipc");
    const foreign = await confirmed(f, "focus-ipc-foreign");
    const wire: Envelope[] = [];
    const pump = vi.fn();
    const service = new ResearchService(
      f.store,
      "service",
      (envelope) => {
        wire.push(value(decodeText(value(encodeEnvelope(envelope)))));
      },
      { pump } as unknown as DurableProvider,
      vi.fn(),
    );
    async function send<K extends ResearchOperation>(
      operation: K,
      payload: ResearchInputs[K],
      operationId: string,
    ) {
      const request = {
        ...authority,
        operation,
        requestId: `request-${wire.length}`,
        operationId,
        payload,
      } as Extract<Request, { operation: K }>;
      await service.dispatch(value(decodeText(value(encodeEnvelope(request)))) as Request);
      const result = wire.findLast(
        (event) => event.kind === "result" && event.requestId === request.requestId,
      );
      if (!result || result.kind !== "result") throw new Error("Missing research response.");
      return result.payload as Outcome<ResearchOutputs[K]>;
    }
    const scope = { projectId, subscriptionId };
    value(await send("research.subscribe", { ...scope, conversationId: null }, "subscribe"));
    const command = focusChoice(projectId, "wire-focus", { action: "take_notes" });
    const payload = { ...scope, intent: command.payload.intent };
    expect(await send("focus.select", { ...payload, projectId: foreign }, "foreign")).toEqual(
      failure("unauthorized"),
    );
    const committed = value(await send("focus.select", payload, command.operationId));
    expect(researchResultMatches("focus.select", payload, committed, command.operationId)).toBe(
      true,
    );
    expect(researchResultMatches("focus.select", payload, committed, "unrelated-operation")).toBe(
      false,
    );
    expect(
      researchResultMatches(
        "focus.select",
        {
          ...payload,
          intent: { ...payload.intent, action: "write_manuscript" },
        },
        committed,
        command.operationId,
      ),
    ).toBe(false);
    expect(value(await send("focus.read", { ...scope, revision: null }, "read")).focus).toEqual(
      committed.focus,
    );
    expect(
      value(await send("focus.receipt", { ...payload, operationId: command.operationId }, "check"))
        .receipt,
    ).toEqual(committed);
    expect(value(await send("focus.select", payload, command.operationId))).toEqual(committed);
    const changes = wire.filter(
      (event) =>
        event.kind === "event" &&
        event.topic === "research" &&
        event.payload.kind === "changed" &&
        event.payload.record === "researchFocus",
    );
    expect(changes).toMatchObject([{ subscriptionId, payload: { id: projectId, revision: 1 } }]);
    expect(pump).not.toHaveBeenCalled();
  });
});
