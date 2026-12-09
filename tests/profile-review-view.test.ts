// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  encodeProfileContent,
  failure,
  message,
  type Outcome,
  type ProfileFields,
  type ProfileReadResult,
  type ProfileReview,
  type ProfileReviewReceipt,
  type ProfileReviewSnapshot,
  type ProfileReviewWrite,
  type ResearchInputs,
} from "@ohtia/contracts";
import { ThesisProfileController } from "../packages/renderer/src/thesis-profile-controller.js";
import { ThesisProfileView } from "../packages/renderer/src/thesis-profile-view.js";
import { editFact } from "../packages/renderer/src/thesis-profile-fields.js";
import { call } from "./fixtures/settings.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("reviews the saved profile with attributed evidence and recovers a decision across a failed refresh", async () => {
  const projectId = "project-a";
  const lease = { projectId, isCurrent: () => true };
  const scope = { projectId, subscriptionId: "selected-project" };
  const revisionId = "019a8000-0000-7000-8000-000000000409";
  const researcher = { kind: "researcher_statement" } as const;
  const evidence: ProfileFields = {
    institutional_requirements: {
      state: "known",
      items: [
        { state: "known", value: "Hasta 60 páginas", origin: researcher },
        {
          state: "known",
          value: "Mínimo 75 páginas",
          origin: { kind: "described_material", description: "Reglamento del programa" },
        },
      ],
    },
    topic: {
      state: "known",
      value: "Synthetic proposal",
      origin: {
        kind: "adopted_proposal",
        proposalId: "019a8000-0000-7000-8000-000000000407",
        attemptId: "019a8000-0000-7000-8000-000000000408",
        producer: "virgilio",
      },
    },
    deadline: { state: "unknown" },
    integrity_conditions: {
      state: "known",
      items: [
        {
          state: "known",
          value: "Retain interview transcripts",
          origin: {
            kind: "described_material",
            description: "Programme handbook",
          },
        },
        {
          state: "known",
          value: "Delete interview transcripts",
          origin: {
            kind: "described_material",
            description: "Ethics letter",
          },
        },
      ],
    },
    goals: { state: "known", items: [] },
    weekly_availability_minutes: { state: "known", value: 0, origin: researcher },
    milestones: {
      state: "known",
      items: [
        {
          state: "known",
          value: { title: "Draft", date: "2020-06-12", done: false },
          origin: researcher,
        },
        {
          state: "known",
          value: { title: "Outline", done: true },
          origin: {
            kind: "artifact_version",
            artifact: "conversation_message",
            id: "019a8000-0000-7000-8000-000000000412",
            revision: 1,
          },
        },
      ],
    },
  };
  let number = 1;
  let last: ProfileReview | null = null;
  let reviewUnavailable = true;
  const state = (revision: number): Outcome<ProfileReadResult> => ({
    ok: true,
    value: {
      projectId,
      profile: {
        revision,
        revisionId: revision === 1 ? revisionId : "019a8000-0000-7000-8000-000000000410",
        previousRevisionId: revision === 1 ? null : revisionId,
        changedFields: ["deadline"],
        content: encodeProfileContent({
          schemaVersion: 2,
          fields:
            revision === 1
              ? evidence
              : {
                  ...evidence,
                  deadline: { state: "inapplicable" },
                },
        }),
      },
    },
  });
  const port = {
    readThesisProfile: vi.fn((input: ResearchInputs["profile.read"]) =>
      call(state(input.revisionId === revisionId ? 1 : number)),
    ),
    readThesisProfilePart: () => call(failure("storage_failed")),
    stageThesisProfilePart: () => call(failure("storage_failed")),
    saveThesisProfile: () => call(failure("storage_failed")),
    readThesisProfileReceipt: () => call(failure("storage_failed")),
    readProfileReview: vi.fn(() =>
      call<ProfileReviewSnapshot>(
        reviewUnavailable
          ? failure("storage_failed")
          : {
              ok: true,
              value: {
                projectId,
                currentProfileRevisionId:
                  number === 1 ? revisionId : "019a8000-0000-7000-8000-000000000410",
                review: last,
                changedFields: number === 1 ? [] : ["deadline"],
              },
            },
      ),
    ),
    recordProfileReview: vi.fn((operationId: string, input: ResearchInputs["profile.review"]) => {
      last = {
        ...input.intent,
        projectId,
        reviewId: "019a8000-0000-7000-8000-000000000413",
        profileRevision: 1,
        sequence: 1,
        actor: "researcher",
        observedAt: "2026-12-09T00:00:00.000Z",
        operationId,
        scope: "whole-profile",
        synthesisVersion: 1,
      };
      return call<ProfileReviewWrite>(failure("uncertain"));
    }),
    readProfileReviewReceipt: vi.fn((input: ResearchInputs["profile.reviewReceipt"]) =>
      call<ProfileReviewReceipt>({
        ok: true,
        value: {
          projectId,
          operationId: input.operationId,
          receipt: last && { resultId: last.reviewId, profileReview: last },
        },
      }),
    ),
  };
  let operation = 0;
  const controller = new ThesisProfileController(port, () =>
    operation++ === 0 ? "review-op" : "review-op-next",
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let detach: (() => void) | undefined;
  const view = () => container.querySelector(".profile-review")!;
  const button = (label: string) =>
    [...view().querySelectorAll("button")].find((item) => item.textContent === label)!;
  const click = async (label: string) => {
    await act(async () => {
      button(label).click();
    });
  };
  try {
    await act(async () => {
      detach = controller.attach(lease, scope.subscriptionId);
      root.render(
        h(ThesisProfileView, {
          controller,
          lease,
          subscriptionId: scope.subscriptionId,
          unavailable: false,
          retryConnection() {},
          locale: "en-US",
          language: "es-AR",
          title: "Thesis",
          subtitle: null,
          rename: undefined,
          target: undefined,
        }),
      );
    });
    expect(view().textContent).toContain(message("en-US", "profile.review.unavailable"));
    reviewUnavailable = false;
    await click(message("en-US", "taskNotice.tryAgain"));
    expect(view().textContent).toContain(message("en-US", "profile.review.none"));

    await act(async () => {
      controller.beginSection("research");
      controller.edit(
        "topic",
        editFact({ state: "known", value: "Pending correction", origin: researcher }),
      );
    });
    expect(view().textContent).toContain(message("en-US", "profile.review.unsaved"));
    expect(view().textContent).toContain("Mínimo 75 páginas");
    expect(view().textContent).toContain("Reglamento del programa");
    const comparison = [...view().querySelectorAll(".profile-review-synthesis p")].find((p) =>
      p.textContent.includes(message("en-US", "profile.review.compareOrigins")),
    );
    expect(comparison?.textContent).toContain(
      message("en-US", "profile.field.integrity_conditions"),
    );
    expect(view().textContent).toContain("Retain interview transcripts");
    expect(view().textContent).toContain("Delete interview transcripts");
    expect(view().textContent).toContain("Synthetic proposal");
    expect(view().textContent).toContain("019a8000-0000-7000-8000-000000000408");
    expect(view().textContent).toContain("019a8000-0000-7000-8000-000000000412");
    expect(view().textContent).toContain("Draft");
    expect(view().textContent).not.toContain("Pending correction");

    await click(message("en-US", "profile.review.leaveOpen"));
    expect(view().querySelector("textarea")?.getAttribute("aria-invalid")).toBe("true");
    await act(async () => {
      controller.editReview("Confirmar la extensión");
    });
    await click(message("en-US", "profile.review.confirm"));
    expect(port.recordProfileReview).toHaveBeenCalledExactlyOnceWith("review-op", {
      ...scope,
      intent: {
        profileRevisionId: revisionId,
        locale: "en-US",
        decision: "confirmed",
        expectedReviewId: null,
        remainingConditions: ["Confirmar la extensión"],
      },
    });
    expect(view().textContent).toContain(message("en-US", "profile.review.notice.uncertain"));
    port.readProfileReviewReceipt.mockReturnValueOnce(call(failure("storage_failed")));
    await click(message("en-US", "profile.review.check"));
    expect(view().textContent).toContain(message("en-US", "profile.review.notice.uncertain"));
    expect(controller.snapshot().review.intent?.operationId).toBe("review-op");
    expect(port.recordProfileReview).toHaveBeenCalledOnce();
    reviewUnavailable = true;
    await click(message("en-US", "profile.review.check"));
    expect(port.readProfileReviewReceipt).toHaveBeenCalledTimes(2);
    expect(port.readProfileReviewReceipt.mock.calls[0]).toEqual(
      port.readProfileReviewReceipt.mock.calls[1],
    );
    expect(view().textContent).toContain(message("en-US", "profile.review.notice.recorded"));
    expect(view().textContent).toContain(message("en-US", "profile.review.unavailable"));
    expect(view().textContent).toContain(message("en-US", "profile.review.latest", { number: 1 }));

    reviewUnavailable = false;
    await act(async () => {
      await controller.refreshReview();
    });
    expect(view().textContent).toContain("Confirmar la extensión");
    expect(view().textContent).toContain(message("en-US", "profile.review.latest", { number: 1 }));
    number = 2;
    await act(async () => {
      await controller.load(true);
    });
    expect(view().textContent).toContain(message("en-US", "profile.review.historical"));
    expect(view().textContent).toContain(message("en-US", "profile.review.changed"));
    port.readThesisProfile.mockReturnValueOnce(call(failure("storage_failed")));
    await act(async () => {
      const previous = view().querySelector("details")!;
      previous.open = true;
      await vi.waitFor(() => expect(controller.snapshot().review.previousFailed).toBe(true));
    });
    expect(view().querySelector("details")?.textContent).toContain(
      message("en-US", "profile.review.unavailable"),
    );
    await click(message("en-US", "taskNotice.tryAgain"));
    expect(view().querySelector("details")?.textContent).toContain("Mínimo 75 páginas");

    await act(async () => {
      controller.editReview("Check the condition");
    });
    port.recordProfileReview.mockReturnValueOnce(call(failure("uncertain")));
    await click(message("en-US", "profile.review.reject"));
    const request = port.recordProfileReview.mock.calls.at(-1);
    expect(request?.[1].intent).toMatchObject({
      decision: "rejected",
      expectedReviewId: "019a8000-0000-7000-8000-000000000413",
    });
    port.readProfileReviewReceipt.mockReturnValueOnce(
      call({
        ok: true,
        value: { projectId, operationId: "review-op-next", receipt: null },
      }),
    );
    port.recordProfileReview.mockReturnValueOnce(call(failure("input_changed")));
    await click(message("en-US", "profile.review.check"));
    expect(port.recordProfileReview.mock.calls.at(-1)).toEqual(request);
    expect(view().textContent).toContain(message("en-US", "profile.review.notice.stale"));
    expect(view().querySelector("textarea")?.value).toBe("Check the condition");
  } finally {
    await act(async () => {
      detach?.();
      root.unmount();
    });
    container.remove();
  }
});
