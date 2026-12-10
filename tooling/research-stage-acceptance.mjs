import { expect } from "@playwright/test";
import { message } from "../packages/contracts/dist/index.js";

export async function verifyPackagedResearchStage(page, input) {
  const outcome = await page.evaluate(
    async ({ projectId, otherProjectId, subscriptionId, profileRevisionId }) => {
      const port = window.ohtia.foundation;
      const scope = { projectId, subscriptionId, stageId: "onboarding" };
      const before = await port.readResearchStage(scope).result;
      const later = await port.readResearchStage({ ...scope, stageId: "literature" }).result;
      const payload = {
        ...scope,
        expectedRevision: 0,
        decision: {
          profileRevisionId,
          reason: "Confirm the stage with the recorded context.",
          artifacts: [],
          remainingConditions: ["Check the requirements."],
          transition: { kind: "enter" },
        },
      };
      const blocked = await port.transitionResearchStage(crypto.randomUUID(), {
        ...payload,
        projectId: otherProjectId,
      }).result;
      const operationId = crypto.randomUUID();
      const original = await port.transitionResearchStage(operationId, payload).result;
      const receipt = await port.readStageReceipt({ ...payload, operationId }).result;
      const replay = await port.transitionResearchStage(operationId, payload).result;
      const after = await port.readResearchStage(scope).result;
      const history = await port.readStageDecision({ ...scope, revision: 1 }).result;
      return { before, later, blocked, original, receipt, replay, after, history };
    },
    input,
  );
  expect(outcome.before).toMatchObject({
    ok: true,
    value: { state: "not-started", revision: 0, enter: "available" },
  });
  expect(outcome.later).toMatchObject({
    ok: true,
    value: { state: "not-started", enter: "workflow_unavailable" },
  });
  expect(outcome.blocked).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(outcome.original).toMatchObject({
    ok: true,
    value: {
      stageDecision: {
        state: "in-progress",
        kind: "enter",
        revision: 1,
        actor: "researcher",
        profileRevisionId: input.profileRevisionId,
      },
    },
  });
  expect(outcome.receipt).toMatchObject({ ok: true, value: { receipt: outcome.original.value } });
  expect(outcome.replay).toEqual(outcome.original);
  expect(outcome.after).toMatchObject({
    ok: true,
    value: { state: "in-progress", revision: 1, decisionId: outcome.original.value.resultId },
  });
  expect(outcome.history).toEqual({ ok: true, value: outcome.original.value.stageDecision });
  await verifyCompletion(page, input);
  return {
    entry: true,
    milestoneCompletion: true,
    changedFocusRefused: true,
    approvedKeyboardAction: true,
    completionReceiptReplay: true,
    scopedCommand: true,
    unavailableLaterStage: true,
    exactHistory: true,
    operationReplay: true,
  };
}

async function verifyCompletion(page, input) {
  const prepared = await page.evaluate(
    async ({ projectId, otherProjectId, subscriptionId, profileRevisionId }) => {
      const port = window.ohtia.foundation;
      const scope = { projectId, subscriptionId };
      const stage = { ...scope, stageId: "onboarding" };
      const value = async (call) => {
        const result = await call.result;
        if (!result.ok) throw new Error(result.error.code);
        return result.value;
      };
      const missedDeadline = "Ask about the deadline later.";
      await value(
        port.recordProfileReview(crypto.randomUUID(), {
          ...scope,
          intent: {
            profileRevisionId,
            expectedReviewId: null,
            locale: "en-US",
            decision: "confirmed",
            remainingConditions: [missedDeadline],
          },
        }),
      );
      const pick = (expectedRevision, action) =>
        value(
          port.selectResearchFocus(crypto.randomUUID(), {
            ...scope,
            intent: {
              expectedRevision,
              action,
              inputs: { profileRevisionId, stage: null },
              suggestion: null,
            },
          }),
        );
      await pick(0, "take_notes");
      const previous = await value(port.readResearchStage(stage));
      await pick(1, "write_manuscript");
      const current = await value(port.readResearchStage(stage));
      const reason = "The reviewed context supports local writing.";
      const request = {
        ...stage,
        expectedRevision: current.revision,
        completion: {
          profileRevisionId,
          reason,
          artifacts: [],
          remainingConditions: [missedDeadline],
          references: current.completion.references,
        },
      };
      const stale = await port.completeResearchStage(crypto.randomUUID(), {
        ...request,
        completion: {
          ...request.completion,
          references: previous.completion.references,
        },
      }).result;
      const wrongProject = await port.completeResearchStage(crypto.randomUUID(), {
        ...request,
        projectId: otherProjectId,
      }).result;
      const unchanged = await port.readStageDecision({ ...stage, revision: 2 }).result;
      return { request, stale, wrongProject, unchanged };
    },
    input,
  );
  expect(prepared.stale).toMatchObject({ ok: false, error: { code: "input_changed" } });
  expect(prepared.wrongProject).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(prepared.unchanged).toMatchObject({ ok: false, error: { code: "record_not_found" } });
  const locale = await page.locator("html").getAttribute("lang");
  const text = (key) => message(locale, key);
  await page.getByRole("tab", { name: text("workspace.navigator"), exact: true }).press("Enter");
  const navigator = page.locator(".navigator");
  await navigator
    .getByRole("button", { name: text("navigator.completion.review"), exact: true })
    .press("Enter");
  const reason = navigator.getByRole("textbox", { name: text("navigator.completion.reason") });
  await expect(reason).toBeFocused();
  await reason.fill(prepared.request.completion.reason);
  await expect(navigator.locator(".navigator-completion-form")).toContainText(
    text("navigator.focus.action.write_manuscript"),
  );
  const blocker = navigator.getByRole("checkbox", { name: text("navigator.completion.blocker") });
  await blocker.press("Space");
  const confirm = navigator.getByRole("button", { name: text("navigator.completion.confirm") });
  await expect(confirm).toBeDisabled();
  await blocker.press("Space");
  await confirm.focus();
  const changed = await page.evaluate(async ({ projectId, subscriptionId, completion }) => {
    const port = window.ohtia.foundation;
    return port.selectResearchFocus(crypto.randomUUID(), {
      projectId,
      subscriptionId,
      intent: {
        expectedRevision: completion.references.focusRevision,
        action: "take_notes",
        inputs: { profileRevisionId: completion.profileRevisionId, stage: null },
        suggestion: null,
      },
    }).result;
  }, prepared.request);
  expect(changed).toMatchObject({
    ok: true,
    value: { focus: { revision: 3, action: "take_notes" } },
  });
  const refresh = navigator.getByRole("button", { name: text("navigator.completion.refresh") });
  await expect(refresh).toBeFocused();
  await refresh.press("Enter");
  await expect(reason).toBeFocused();
  await expect(reason).toHaveValue(prepared.request.completion.reason);
  await expect(navigator.locator(".navigator-completion-form")).toContainText(
    text("navigator.focus.action.take_notes"),
  );
  const stillOpen = await page.evaluate(
    async ({ projectId, subscriptionId, stageId }) =>
      window.ohtia.foundation.readStageDecision({ projectId, subscriptionId, stageId, revision: 2 })
        .result,
    prepared.request,
  );
  expect(stillOpen).toMatchObject({ ok: false, error: { code: "record_not_found" } });
  prepared.request.completion.references = {
    ...prepared.request.completion.references,
    focusRevision: changed.value.focus.revision,
    focusId: changed.value.focus.focusId,
  };
  await confirm.press("Enter");
  await expect(
    navigator.getByText(text("navigator.completion.saved"), { exact: true }),
  ).toBeVisible();
  await expect(navigator.locator(".research-stage").first()).toContainText(
    text("navigator.state.done"),
  );
  const outcomes = await page.evaluate(async (request) => {
    const port = window.ohtia.foundation;
    const { projectId, subscriptionId, stageId } = request;
    const history = await port.readStageDecision({
      projectId,
      subscriptionId,
      stageId,
      revision: 2,
    }).result;
    if (!history.ok) return { history };
    const { operationId } = history.value;
    const receipt = await port.readStageReceipt({ ...request, operationId }).result;
    const replay = await port.completeResearchStage(operationId, request).result;
    return { history, receipt, replay };
  }, prepared.request);
  expect(outcomes.history).toMatchObject({
    ok: true,
    value: {
      kind: "complete",
      stageId: "onboarding",
      state: "done",
      revision: 2,
      remainingConditions: prepared.request.completion.remainingConditions,
      references: prepared.request.completion.references,
    },
  });
  expect(outcomes.receipt).toMatchObject({
    ok: true,
    value: {
      receipt: {
        resultId: outcomes.history.value.decisionId,
        stageDecision: outcomes.history.value,
      },
    },
  });
  expect(outcomes.replay).toEqual({ ok: true, value: outcomes.receipt.value.receipt });
}
