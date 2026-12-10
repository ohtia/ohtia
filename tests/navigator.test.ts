// @vitest-environment jsdom
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  catalogs,
  failure,
  localFocusSuggestions,
  message,
  researchFocusActions,
  projectWorkflows,
  researchStages,
  stageAction,
  type FocusSnapshot,
  type FocusWrite,
  type ResearchInputs,
  type StageCompletionResult,
  type StageReceiptResult,
  type Outcome,
  type ProfileFields,
  type ResearchStageId,
  type StageDecision,
  type StageSnapshot,
} from "@ohtia/contracts";
import {
  NavigatorController,
  navigatorSurfaceCommitted,
} from "../packages/renderer/src/navigator-controller.js";
import {
  NavigatorView,
  upcomingMilestones,
  type NavigatorViewProps,
} from "../packages/renderer/src/navigator-view.js";
import { call, deferred } from "./fixtures/settings.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const thesis = projectWorkflows.thesis;
const origin = { kind: "researcher_statement" } as const;
const text = (key: Parameters<typeof message>[1]) => message("en-US", key as never);
const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });

function snapshot(
  projectId: string,
  stageId: ResearchStageId,
  revision = 0,
  latestEntry: StageSnapshot["latestEntry"] = null,
): StageSnapshot {
  const state = revision ? "in-progress" : "not-started";
  return {
    projectId,
    stageId,
    state,
    revision,
    decisionId: revision ? `decision-${stageId}-${String(revision)}` : null,
    profileRevisionId: null,
    enter: stageAction(stageId, state, "not-started"),
    reopen: stageAction(stageId, state, "done"),
    latestEntry,
    completion:
      state === "in-progress" && stageId === "onboarding"
        ? { status: "profile_review_required" }
        : null,
  };
}
function record(projectId: string, stageId: ResearchStageId, revision: number): StageDecision {
  return {
    stageId,
    decisionId: `decision-${stageId}-${String(revision)}`,
    revision,
    projectId,
    operationId: "operation-1",
    expectedRevision: revision - 1,
    observedAt: "2026-11-12T15:00:00.000Z",
    actor: "researcher",
    profileRevisionId: null,
    reason: "Start recording the thesis context.",
    artifacts: [],
    remainingConditions: ["Confirm the deadline with the supervisor."],
    kind: "enter",
    precedingState: "not-started",
    state: "in-progress",
  };
}

function stagePort(started: ResearchStageId | null = "onboarding") {
  const entry = started
    ? { stageId: started, decisionId: `decision-${started}-1`, revision: 1 }
    : null;
  return {
    readResearchStage: vi.fn(({ projectId, stageId }: ResearchInputs["stage.read"]) =>
      call(ok(snapshot(projectId, stageId, stageId === started ? 1 : 0, entry))),
    ),
    readStageDecision: vi.fn(
      ({
        projectId,
        stageId,
        revision,
      }: {
        projectId: string;
        stageId: ResearchStageId;
        revision: number;
      }) => call(ok(record(projectId, stageId, revision))),
    ),
    transitionResearchStage: vi.fn(),
    completeResearchStage: vi.fn((_operationId: string, _input: ResearchInputs["stage.complete"]) =>
      call<StageCompletionResult>(failure("uncertain")),
    ),
    readStageReceipt: vi.fn(
      ({ projectId, stageId, operationId }: ResearchInputs["stage.receipt"]) =>
        call<StageReceiptResult>(ok({ projectId, stageId, operationId, receipt: null })),
    ),
    readResearchFocus: vi.fn(({ projectId }: ResearchInputs["focus.read"]) =>
      call(
        ok<FocusSnapshot>({
          projectId,
          currentProfileRevisionId: null,
          focus: null,
          changedFields: [],
          stageChanged: false,
          availableActions: researchFocusActions,
        }),
      ),
    ),
    selectResearchFocus: vi.fn((_id: string, _input: ResearchInputs["focus.select"]) =>
      call<FocusWrite>(failure("uncertain")),
    ),
    readFocusReceipt: vi.fn(({ projectId, operationId }: ResearchInputs["focus.receipt"]) =>
      call<{ projectId: string; operationId: string; receipt: FocusWrite | null }>(
        ok({
          projectId,
          operationId,
          receipt: null,
        }),
      ),
    ),
  };
}
const lease = (projectId: string, current = () => true) => ({ projectId, isCurrent: current });
const settle = () => act(async () => {});

describe("project workflows", () => {
  it("orders the thesis stages before the Delivery and defense milestone with unique identifiers", () => {
    expect(thesis.filter((step) => step.kind === "stage").map((step) => step.id)).toEqual([
      ...researchStages,
    ]);
    expect(thesis.at(-1)).toEqual({ kind: "milestone", id: "delivery" });
    expect(new Set(thesis.map((step) => step.id)).size).toBe(thesis.length);
    for (const catalog of Object.values(catalogs))
      for (const step of thesis) {
        expect(catalog.messages).toHaveProperty(`workflow.thesis.${step.id}.name`);
        if (step.kind === "stage") {
          expect(catalog.messages).toHaveProperty(`workflow.thesis.${step.id}.purpose`);
          expect(catalog.messages).toHaveProperty(`workflow.thesis.${step.id}.output`);
        }
      }
  });
});

describe("NavigatorController", () => {
  it("reads every stage of the project type and the latest stage record without starting work", async () => {
    const port = stagePort();
    const controller = new NavigatorController(port);
    controller.attach(lease("project-a"), thesis);
    expect(port.readResearchStage).not.toHaveBeenCalled();
    controller.setSubscription("subscription-a");
    await settle();
    const { stages, reading, readFailed } = controller.snapshot();
    expect([reading, readFailed]).toEqual([false, false]);
    expect([...(stages?.keys() ?? [])]).toEqual([...researchStages]);
    expect(port.readResearchStage).toHaveBeenCalledTimes(researchStages.length);
    expect(port.readStageDecision).toHaveBeenCalledOnce();
    expect(port.readStageDecision).toHaveBeenCalledWith({
      projectId: "project-a",
      subscriptionId: "subscription-a",
      stageId: "onboarding",
      revision: 1,
    });
    expect(stages?.get("onboarding")?.latest?.remainingConditions).toEqual([
      "Confirm the deadline with the supervisor.",
    ]);
    expect(port.transitionResearchStage).not.toHaveBeenCalled();
  });

  it("keeps one stage read in flight while loading focus", async () => {
    const port = stagePort();
    const firstStage = deferred<Outcome<StageSnapshot>>();
    const firstRecord = deferred<Outcome<StageDecision>>();
    port.readResearchStage.mockReturnValueOnce({ result: firstStage.promise, cancel() {} });
    port.readStageDecision.mockReturnValueOnce({ result: firstRecord.promise, cancel() {} });
    const controller = new NavigatorController(port);
    controller.attach(lease("project-a"), thesis);
    controller.setSubscription("subscription-a");
    await settle();

    expect(port.readResearchFocus).toHaveBeenCalledOnce();
    expect(port.readResearchStage).toHaveBeenCalledOnce();
    expect(controller.snapshot()).toMatchObject({ reading: true, stages: undefined });

    firstStage.resolve(ok(snapshot("project-a", "onboarding", 1)));
    await settle();
    expect(port.readStageDecision).toHaveBeenCalledOnce();
    expect(port.readResearchStage).toHaveBeenCalledOnce();
    expect(controller.snapshot().stages).toBeUndefined();

    firstRecord.resolve(ok(record("project-a", "onboarding", 1)));
    await settle();
    expect(port.readResearchStage.mock.calls.map(([input]) => input.stageId)).toEqual(
      researchStages,
    );
    expect(controller.snapshot().stages?.size).toBe(researchStages.length);
  });

  it("abandons the remaining stage reads when the same project gets a new subscription", async () => {
    const port = stagePort(null);
    const delayed = deferred<Outcome<StageSnapshot>>();
    port.readResearchStage.mockReturnValueOnce({ result: delayed.promise, cancel() {} });
    const controller = new NavigatorController(port);
    controller.attach(lease("project-a"), thesis);
    controller.setSubscription("subscription-old");
    controller.setSubscription("subscription-new");
    delayed.resolve(ok(snapshot("project-a", "onboarding", 1)));
    await settle();

    expect(port.readStageDecision).not.toHaveBeenCalled();
    expect(port.readResearchStage.mock.calls.map(([input]) => input.subscriptionId)).toEqual([
      "subscription-old",
      ...researchStages.map(() => "subscription-new"),
    ]);
    expect(controller.snapshot().stages?.get("onboarding")?.snapshot.revision).toBe(0);
  });

  it("discards a stage record that arrives after its subscription changes", async () => {
    const port = stagePort();
    const delayed = deferred<Outcome<StageDecision>>();
    port.readStageDecision.mockReturnValueOnce({ result: delayed.promise, cancel() {} });
    const controller = new NavigatorController(port);
    const committed: string[] = [];
    controller.subscribe(() => {
      const reason = controller.snapshot().stages?.get("onboarding")?.latest?.reason;
      if (reason && reason !== committed.at(-1)) committed.push(reason);
    });
    controller.attach(lease("project-a"), thesis);
    controller.setSubscription("subscription-old");
    await settle();
    expect(port.readStageDecision).toHaveBeenCalledOnce();
    controller.setSubscription("subscription-new");
    delayed.resolve(ok({ ...record("project-a", "onboarding", 1), reason: "Obsolete scope" }));
    await settle();

    expect(port.readResearchStage.mock.calls.map(([input]) => input.subscriptionId)).toEqual([
      "subscription-old",
      ...researchStages.map(() => "subscription-new"),
    ]);
    expect(committed).toEqual(["Start recording the thesis context."]);
  });

  it("finishes a queued refresh without publishing the superseded stage map", async () => {
    const port = stagePort();
    const laterStage = deferred<Outcome<StageSnapshot>>();
    port.readResearchStage
      .mockImplementationOnce(({ projectId, stageId }) => call(ok(snapshot(projectId, stageId))))
      .mockReturnValueOnce({ result: laterStage.promise, cancel() {} });
    const controller = new NavigatorController(port);
    const committed: number[] = [];
    controller.subscribe(() => {
      const revision = controller.snapshot().stages?.get("onboarding")?.snapshot.revision;
      if (revision !== undefined && revision !== committed.at(-1)) committed.push(revision);
    });
    controller.attach(lease("project-a"), thesis);
    controller.setSubscription("subscription-a");
    await settle();
    expect(port.readResearchStage).toHaveBeenCalledTimes(2);
    controller.retry();
    const secondStage = port.readResearchStage.mock.calls[1]?.[0].stageId;
    if (!secondStage) throw new Error("The second stage request did not start.");
    laterStage.resolve(ok(snapshot("project-a", secondStage)));
    await settle();

    expect(port.readResearchStage).toHaveBeenCalledTimes(researchStages.length * 2);
    expect(committed).toEqual([1]);
    expect(controller.snapshot()).toMatchObject({ reading: false, readFailed: false });
  });

  it("discards an old project's delayed reply after the selection changes", async () => {
    const port = stagePort(null);
    const delayed = deferred<Outcome<StageSnapshot>>();
    const cancel = vi.fn();
    port.readResearchStage.mockReturnValueOnce({ result: delayed.promise, cancel });
    const controller = new NavigatorController(port);
    let selectedA = true;
    const detach = controller.attach(
      lease("project-a", () => selectedA),
      thesis,
    );
    controller.setSubscription("subscription-a");
    await settle();
    selectedA = false;
    detach();
    controller.attach(lease("project-b"), thesis);
    controller.setSubscription("subscription-b");
    await settle();
    await act(async () => {
      delayed.resolve(ok(snapshot("project-a", "onboarding", 3)));
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(port.readResearchStage.mock.calls.map(([input]) => input.projectId)).toEqual([
      "project-a",
      ...researchStages.map(() => "project-b"),
    ]);
    const state = controller.snapshot();
    expect(state.projectId).toBe("project-b");
    expect(state.stages?.get("onboarding")?.snapshot.projectId).toBe("project-b");
    expect(state.stages?.get("onboarding")?.snapshot.revision).toBe(0);
  });

  it("rereads after a committed stage record, including one announced during a read", async () => {
    const port = stagePort(null);
    const controller = new NavigatorController(port);
    controller.attach(lease("project-a"), thesis);
    controller.setSubscription("subscription-a");
    controller.changed("project-a", 1);
    await settle();
    expect(port.readResearchStage).toHaveBeenCalledTimes(researchStages.length * 2);
    controller.changed("project-a", 1);
    controller.changed("project-b", 9);
    await settle();
    expect(port.readResearchStage).toHaveBeenCalledTimes(researchStages.length * 2);
    controller.changed("project-a", 2);
    await settle();
    expect(port.readResearchStage).toHaveBeenCalledTimes(researchStages.length * 3);
  });

  it("reports a failed read and retries on request", async () => {
    const port = stagePort(null);
    port.readResearchStage.mockImplementationOnce(() => call(failure("storage_failed")));
    const controller = new NavigatorController(port);
    controller.attach(lease("project-a"), thesis);
    controller.setSubscription("subscription-a");
    await settle();
    expect(controller.snapshot()).toMatchObject({ readFailed: true, stages: undefined });
    controller.retry();
    await settle();
    expect(controller.snapshot().readFailed).toBe(false);
    expect(controller.snapshot().stages?.size).toBe(researchStages.length);
  });

  it("reports a failed reread after a successful read instead of keeping it silent", async () => {
    const port = stagePort(null);
    const controller = new NavigatorController(port);
    controller.attach(lease("project-a"), thesis);
    controller.setSubscription("subscription-a");
    await settle();
    expect(controller.snapshot().readFailed).toBe(false);
    port.readResearchStage.mockImplementationOnce(() => call(failure("storage_failed")));
    controller.changed("project-a", 1);
    await settle();
    expect(controller.snapshot().readFailed).toBe(true);
    controller.retry();
    await settle();
    expect(controller.snapshot().readFailed).toBe(false);
  });

  it("treats the surface as committed only while stages render in a visible panel", () => {
    const loaded = { projectId: "project-a", stages: new Map(), reading: false, readFailed: false };
    expect(navigatorSurfaceCommitted(true, true, loaded)).toBe(true);
    expect(navigatorSurfaceCommitted(false, true, loaded)).toBe(false);
    expect(navigatorSurfaceCommitted(true, false, loaded)).toBe(false);
    expect(navigatorSurfaceCommitted(true, true, { ...loaded, stages: undefined })).toBe(false);
    // A failed reread keeps the earlier map but shows the failure instead of the stages.
    expect(navigatorSurfaceCommitted(true, true, { ...loaded, readFailed: true })).toBe(false);
  });

  it("announces the committed and selected surface only for the current selection", () => {
    const controller = new NavigatorController(stagePort());
    const events: unknown[] = [];
    controller.observeSurface((event) => events.push(event));
    const current = lease("project-a");
    controller.attach(current, thesis);
    controller.committed(current);
    controller.selected(current);
    controller.committed(lease("project-a"));
    expect(events).toEqual([
      { kind: "committed", projectId: "project-a" },
      { kind: "selected", projectId: "project-a" },
    ]);
  });
});

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});
const render = async (element: ReactElement) => {
  await act(async () => {
    root.render(element);
  });
};
const milestone = (title: string, date: string | undefined, done = false) => ({
  state: "known" as const,
  value: { title, ...(date ? { date } : {}), done },
  origin,
});
function stagesState(started = true): NavigatorViewProps["stages"] {
  const entry = started
    ? { stageId: "onboarding" as const, decisionId: "decision-onboarding-1", revision: 1 }
    : null;
  return {
    projectId: "project-a",
    reading: false,
    readFailed: false,
    stages: new Map(
      researchStages.map((stageId) => [
        stageId,
        {
          snapshot: snapshot(
            "project-a",
            stageId,
            started && stageId === "onboarding" ? 1 : 0,
            entry,
          ),
          latest: started && stageId === "onboarding" ? record("project-a", stageId, 1) : null,
        },
      ]),
    ),
  };
}
function props(overrides: Partial<NavigatorViewProps> = {}): NavigatorViewProps {
  return {
    locale: "en-US",
    title: "First-generation university students",
    subtitle: "A qualitative study",
    projectType: "thesis",
    steps: thesis,
    stages: stagesState(),
    retryStages: vi.fn(),
    profile: { saved: { fields: {} }, readFailed: false, retry: vi.fn() },
    openProfile: vi.fn(),
    today: "2026-11-28",
    ...overrides,
  };
}
const deadline = () => container.querySelector(".navigator-deadline")?.textContent;
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((node) => node.textContent === label);

describe("NavigatorView", () => {
  it("shows the saved deadline as the same calendar date in two time zones", async () => {
    const zone = process.env.TZ;
    const fields: ProfileFields = { deadline: { state: "known", value: "2027-06-30", origin } };
    try {
      for (const tz of ["America/Argentina/Buenos_Aires", "Asia/Seoul"]) {
        process.env.TZ = tz;
        await render(
          h(
            NavigatorView,
            props({ profile: { saved: { fields }, readFailed: false, retry: vi.fn() } }),
          ),
        );
        expect(deadline()).toContain("June 30, 2027");
      }
    } finally {
      process.env.TZ = zone;
    }
  });

  it("distinguishes pending, unknown, inapplicable and unavailable deadlines", async () => {
    const cases: [ProfileFields["deadline"], string][] = [
      [undefined, text("navigator.deadline.pending")],
      [{ state: "unknown" }, text("navigator.deadline.unknown")],
      [{ state: "inapplicable" }, text("navigator.deadline.inapplicable")],
    ];
    for (const [fact, label] of cases) {
      const fields: ProfileFields = fact ? { deadline: fact } : {};
      await render(
        h(
          NavigatorView,
          props({ profile: { saved: { fields }, readFailed: false, retry: vi.fn() } }),
        ),
      );
      expect(deadline()).toContain(label);
    }
    const retry = vi.fn();
    await render(
      h(NavigatorView, props({ profile: { saved: undefined, readFailed: true, retry } })),
    );
    expect(deadline()).toBeUndefined();
    expect(container.textContent).toContain(text("navigator.scheduleFailed"));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(".navigator-schedule .navigator-failure button")
        ?.click();
    });
    expect(retry).toHaveBeenCalledOnce();
    await render(
      h(NavigatorView, props({ profile: { saved: undefined, readFailed: false, retry } })),
    );
    expect(container.querySelector(".navigator-schedule")?.textContent).toContain(
      text("profile.loading"),
    );
  });

  it("lists up to three pending milestones by date, then undated ones in profile order", async () => {
    const fields: ProfileFields = {
      milestones: {
        state: "known",
        items: [
          milestone("Present to the committee", undefined),
          milestone("Draft chapter 2", "2027-02-28"),
          milestone("Submit the plan", "2026-09-15", true),
          milestone("Finish pilot interviews", "2026-11-10"),
          milestone("Ask for the corpus", undefined),
        ],
      },
    };
    expect(upcomingMilestones(fields).pending.map((item) => item.title)).toEqual([
      "Finish pilot interviews",
      "Draft chapter 2",
      "Present to the committee",
      "Ask for the corpus",
    ]);
    await render(
      h(
        NavigatorView,
        props({ profile: { saved: { fields }, readFailed: false, retry: vi.fn() } }),
      ),
    );
    const rows = [...container.querySelectorAll(".navigator-milestones li")];
    expect(rows.map((row) => row.querySelector("bdi")?.textContent)).toEqual([
      "Finish pilot interviews",
      "Draft chapter 2",
      "Present to the committee",
    ]);
    expect(rows[0]?.textContent).toContain(text("profile.datePassed"));
    expect(rows[1]?.textContent).not.toContain(text("profile.datePassed"));
    expect(container.textContent).toContain(
      message("en-US", "navigator.moreMilestones", { count: 1 }),
    );
  });

  it("tells no recorded milestones apart from milestones that are all done", async () => {
    await render(h(NavigatorView, props()));
    expect(container.textContent).toContain(text("navigator.noMilestones"));
    const fields: ProfileFields = {
      milestones: { state: "known", items: [milestone("Submit", undefined, true)] },
    };
    await render(
      h(
        NavigatorView,
        props({ profile: { saved: { fields }, readFailed: false, retry: vi.fn() } }),
      ),
    );
    expect(container.textContent).toContain(text("navigator.noPendingMilestones"));
    expect(container.textContent).not.toContain(text("navigator.noMilestones"));
  });

  it("selects the latest started stage and shows its record date, conditions and profile links", async () => {
    const openProfile = vi.fn();
    const fields: ProfileFields = {
      questions: {
        state: "known",
        items: [{ state: "known", value: "Which support do they use?", origin }],
      },
    };
    await render(
      h(
        NavigatorView,
        props({ openProfile, profile: { saved: { fields }, readFailed: false, retry: vi.fn() } }),
      ),
    );
    const pressed = container.querySelector('.research-stage-select[aria-pressed="true"]');
    expect(pressed?.textContent).toContain(text("workflow.thesis.onboarding.name"));
    const detail = container.querySelector(".navigator-stage")!;
    expect(detail.textContent).toContain(text("workflow.thesis.onboarding.purpose"));
    expect(detail.textContent).toContain("In progress since Nov 12, 2026");
    expect(detail.textContent).toContain("Confirm the deadline with the supervisor.");
    expect(detail.textContent).not.toContain("Start recording the thesis context.");
    expect(detail.textContent).toContain(text("navigator.searchUnavailable"));
    expect(detail.textContent).toContain("Which support do they use?");
    await act(async () => {
      button(text("profile.section.requirements"))?.click();
    });
    await act(async () => {
      button(text("navigator.openQuestions"))?.click();
    });
    await act(async () => {
      button(text("profile.openSchedule"))?.click();
    });
    expect(openProfile.mock.calls).toEqual([["requirements"], ["research"], ["schedule"]]);
  });

  it("shows a later stage's unavailable workflow and the pending Delivery and defense milestone", async () => {
    await render(h(NavigatorView, props({ stages: stagesState(false) })));
    expect(
      container.querySelector('.research-stage-select[aria-pressed="true"]')?.textContent,
    ).toContain(text("workflow.thesis.onboarding.name"));
    expect(container.querySelector(".navigator-stage")?.textContent).toContain(
      text("navigator.notStarted"),
    );
    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>(".research-stage-select")[3]?.click();
    });
    expect(container.querySelector(".navigator-stage")?.textContent).toContain(
      text("navigator.laterStage"),
    );
    const delivery = container.querySelector('.research-stage[data-kind="milestone"]')!;
    expect(delivery.textContent).toContain(text("navigator.milestone.pending"));
    expect(
      delivery.querySelector('.research-milestone-mark[data-state="pending"] svg'),
    ).not.toBeNull();
    await act(async () => {
      delivery.querySelector("button")?.click();
    });
    expect(container.querySelector(".navigator-stage")?.textContent).toContain(
      text("navigator.milestone.notReached"),
    );
  });

  it("replaces earlier data with the failure and Retry when a later read fails", async () => {
    const fields: ProfileFields = {
      deadline: { state: "known", value: "2027-06-30", origin },
      questions: { state: "known", items: [{ state: "known", value: "Earlier question", origin }] },
    };
    const retry = vi.fn();
    const retryStages = vi.fn();
    await render(
      h(
        NavigatorView,
        props({
          retryStages,
          stages: { ...stagesState(), readFailed: true },
          profile: { saved: { fields }, readFailed: true, retry },
        }),
      ),
    );
    expect(deadline()).toBeUndefined();
    expect(container.querySelector(".research-stages")).toBeNull();
    expect(container.textContent).not.toContain("Earlier question");
    expect(container.textContent).toContain(text("navigator.scheduleFailed"));
    expect(container.textContent).toContain(text("navigator.stagesFailed"));
    const retries = container.querySelectorAll<HTMLButtonElement>(".navigator-failure button");
    expect(retries).toHaveLength(2);
    await act(async () => {
      retries.forEach((node) => {
        node.click();
      });
    });
    expect([retry.mock.calls.length, retryStages.mock.calls.length]).toEqual([1, 1]);
  });

  it("shows loading and failed stage reads and renders eligible stage actions in the slot", async () => {
    const retryStages = vi.fn();
    await render(
      h(
        NavigatorView,
        props({
          stages: { projectId: "project-a", stages: undefined, reading: true, readFailed: false },
        }),
      ),
    );
    expect(container.textContent).toContain(text("navigator.stagesLoading"));
    await render(
      h(
        NavigatorView,
        props({
          retryStages,
          stages: { projectId: "project-a", stages: undefined, reading: false, readFailed: true },
        }),
      ),
    );
    expect(container.textContent).toContain(text("navigator.stagesFailed"));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(".navigator-failure:not(.navigator-schedule *) button")
        ?.click();
    });
    expect(retryStages).toHaveBeenCalledOnce();
    await render(h(NavigatorView, props()));
    expect(container.querySelector(".navigator-stage-actions")).toBeNull();
    await render(h(NavigatorView, props({ stageActions: () => [] })));
    expect(container.querySelector(".navigator-stage-actions")).toBeNull();
    await render(
      h(
        NavigatorView,
        props({
          stageActions: (step) =>
            step.id === "onboarding" ? h("button", { type: "button" }, "Eligible") : null,
        }),
      ),
    );
    const action = container.querySelector<HTMLButtonElement>(".navigator-stage-actions button")!;
    action.focus();
    expect(document.activeElement).toBe(action);
  });
});

it("requires explicit focus confirmation and keeps the chosen focus separate from the stage map", async () => {
  const port = stagePort("onboarding");
  const controller = new NavigatorController(port, () => "focus-operation");
  const active = lease("thesis-a");
  controller.attach(active, thesis);
  controller.setSubscription("subscription-a");
  await settle();
  const draw = () =>
    render(
      h(
        NavigatorView,
        props({
          stages: controller.snapshot(),
          focusActions: controller,
        }),
      ),
    );
  await draw();
  const control = container.querySelector<HTMLSelectElement>(".navigator-focus select")!;
  expect(control.labels?.[0]?.textContent).toBe("Local activity");
  await act(async () => {
    control.value = "clarify_question";
    control.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelectorAll<HTMLButtonElement>(".research-stage-select")[2]?.click();
  });
  expect(port.selectResearchFocus).not.toHaveBeenCalled();
  expect(port.transitionResearchStage).not.toHaveBeenCalled();
  expect(container.textContent).toContain(text("navigator.laterStage"));
  expect(container.querySelector(".navigator-focus")?.textContent).toContain(
    message("en-US", "navigator.focus.scope", { stage: text("workflow.thesis.onboarding.name") }),
  );
  await draw();
  const confirm = button(text("navigator.focus.confirm"));
  expect(confirm?.getAttribute("aria-disabled")).toBe("false");
  expect(
    document.getElementById(confirm?.getAttribute("aria-describedby") ?? "")?.textContent,
  ).toBe(
    message("en-US", "navigator.focus.scope", { stage: text("workflow.thesis.onboarding.name") }),
  );
  await act(async () => {
    confirm?.click();
  });
  expect(port.selectResearchFocus).toHaveBeenCalledExactlyOnceWith("focus-operation", {
    projectId: "thesis-a",
    subscriptionId: "subscription-a",
    intent: {
      expectedRevision: 0,
      action: "clarify_question",
      inputs: {
        profileRevisionId: null,
        stage: {
          stageId: "onboarding",
          revision: 1,
          decisionId: "decision-onboarding-1",
        },
      },
      suggestion: null,
    },
  });
  await draw();
  expect(container.textContent).toContain(text("navigator.focus.notice.uncertain"));
  await act(async () => {
    button(text("navigator.focus.check"))?.click();
  });
  expect(port.readFocusReceipt).toHaveBeenCalledOnce();
  expect(port.selectResearchFocus.mock.calls.map(([id]) => id)).toEqual([
    "focus-operation",
    "focus-operation",
  ]);
});

it("recovers only the original focus operation after switching away and back", async () => {
  const port = stagePort(null);
  const pending = deferred<Outcome<FocusWrite>>();
  port.selectResearchFocus.mockImplementationOnce(() => ({ result: pending.promise, cancel() {} }));
  const controller = new NavigatorController(port, () => "first-choice");
  controller.attach(lease("project-a"), thesis);
  controller.setSubscription("scope-a");
  await settle();
  controller.chooseFocus("take_notes");
  controller.confirmFocus(undefined);
  controller.attach(lease("project-b"), thesis);
  controller.setSubscription("scope-b");
  await settle();
  const [operationId, request] = port.selectResearchFocus.mock.calls[0]!;
  const focus = {
    ...request.intent,
    projectId: "project-a",
    operationId,
    focusId: "focus-a",
    revision: 1,
    actor: "researcher" as const,
    observedAt: "2026-11-12T15:00:00.000Z",
  };
  const write = { resultId: focus.focusId, focus };
  controller.attach(lease("project-a"), thesis);
  controller.setSubscription("scope-a-new");
  await settle();
  pending.resolve(ok(write));
  await settle();
  expect(controller.snapshot().focus?.notice).toBe("uncertain");
  expect(controller.snapshot().focus?.snapshot?.focus).toBeNull();
  port.readFocusReceipt.mockReturnValueOnce(
    call(ok({ projectId: "project-a", operationId, receipt: write })),
  );
  port.readResearchFocus.mockReturnValueOnce(call(failure("storage_failed")));
  controller.reconcileFocus();
  await settle();
  expect(port.selectResearchFocus).toHaveBeenCalledOnce();
  expect(port.readFocusReceipt).toHaveBeenCalledExactlyOnceWith({
    ...request,
    subscriptionId: "scope-a-new",
    operationId,
  });
  expect(controller.snapshot().focus).toMatchObject({
    notice: "saved",
    readFailed: true,
    snapshot: { focus },
  });
});

it("keeps a deliberate focus choice through stale inputs and shows what needs review", async () => {
  const port = stagePort("onboarding");
  const empty = (profileId: string): FocusSnapshot => ({
    projectId: "thesis-a",
    currentProfileRevisionId: profileId,
    focus: null,
    changedFields: [],
    stageChanged: false,
    availableActions: researchFocusActions,
  });
  port.readResearchFocus.mockReturnValueOnce(call(ok(empty("first-profile"))));
  const id = vi.fn().mockReturnValueOnce("first-focus").mockReturnValueOnce("updated-focus");
  const controller = new NavigatorController(port, id);
  controller.attach(lease("thesis-a"), thesis);
  controller.setSubscription("scope");
  await settle();
  controller.chooseFocus("clarify_question");
  port.selectResearchFocus.mockReturnValueOnce(call(failure("input_changed")));
  port.readResearchFocus.mockReturnValueOnce(call(ok(empty("second-profile"))));
  controller.confirmFocus("onboarding");
  await settle();
  expect(controller.snapshot().focus).toMatchObject({
    notice: "stale",
    draft: { action: "clarify_question" },
    snapshot: { currentProfileRevisionId: "second-profile" },
  });
  const intent = {
    expectedRevision: 0,
    action: "clarify_question",
    inputs: {
      profileRevisionId: "second-profile",
      stage: { stageId: "onboarding", decisionId: "decision-onboarding-1", revision: 1 },
    },
    suggestion: null,
  } as const;
  const chosen = {
    ...intent,
    projectId: "thesis-a",
    focusId: "selected-focus",
    revision: 1,
    actor: "researcher" as const,
    observedAt: "2026-11-12T15:00:00.000Z",
    operationId: "updated-focus",
  };
  port.selectResearchFocus.mockReturnValueOnce(
    call(ok({ resultId: chosen.focusId, focus: chosen })),
  );
  port.readResearchFocus.mockReturnValueOnce(
    call(ok({ ...empty("second-profile"), focus: chosen })),
  );
  controller.confirmFocus("onboarding");
  await settle();
  expect(port.selectResearchFocus).toHaveBeenLastCalledWith("updated-focus", {
    projectId: "thesis-a",
    subscriptionId: "scope",
    intent,
  });

  port.readResearchFocus.mockReturnValueOnce(
    call(
      ok({
        ...empty("third-profile"),
        focus: chosen,
        changedFields: ["questions"],
        stageChanged: true,
      }),
    ),
  );
  controller.focusChanged("thesis-a", "profile", 3);
  await settle();
  await render(
    h(NavigatorView, props({ stages: controller.snapshot(), focusActions: controller })),
  );
  expect(container.querySelector(".navigator-focus")?.textContent).toContain(
    text("navigator.focus.review"),
  );
  expect(container.querySelector(".navigator-focus li")?.textContent).toBe(
    text("profile.field.questions"),
  );
  expect(container.querySelector(".research-stage-select")?.textContent).toContain(
    text("navigator.focus.marker"),
  );
  expect(
    container.querySelector<HTMLSelectElement>(
      ".navigator-focus select option[value=write_manuscript]",
    ),
  ).not.toBeNull();
});

it("shows accepted suggestion wording and preserves an unavailable draft when a focus read needs retry", async () => {
  const stage = {
    stageId: "onboarding",
    decisionId: "decision-onboarding-1",
    revision: 1,
  } as const;
  const inputs = { profileRevisionId: "earlier-profile", stage };
  const suggestion = {
    actionId: "profile-next-step",
    wording: "Relire la question retenue",
    locale: "fr-FR",
    inputs,
  } as const;
  const snapshot: FocusSnapshot = {
    projectId: "project-a",
    currentProfileRevisionId: "current-profile",
    focus: {
      expectedRevision: 0,
      action: "clarify_question",
      inputs,
      suggestion,
      projectId: "project-a",
      focusId: "current-focus",
      revision: 1,
      operationId: "first-focus",
      actor: "researcher",
      observedAt: "2026-11-12T15:00:00.000Z",
    },
    changedFields: ["questions"],
    stageChanged: false,
    availableActions: ["capture_context", "clarify_question", "take_notes", "write_manuscript"],
  };
  const actions = {
    chooseFocus: vi.fn(),
    chooseSuggestion: vi.fn(),
    confirmFocus: vi.fn(),
    refreshFocus: vi.fn(),
    reconcileFocus: vi.fn(),
  };
  const failed = {
    snapshot,
    draft: { action: "review_existing_work" as const },
    reading: false,
    readFailed: true,
    saving: false,
  };
  const draw = (state: typeof failed) =>
    render(
      h(
        NavigatorView,
        props({
          stages: { ...stagesState(), focus: state },
          focusActions: actions,
        }),
      ),
    );
  await draw(failed);
  const wording = container.querySelector(".navigator-focus-current");
  expect(wording?.getAttribute("lang")).toBe("fr-FR");
  expect(wording?.textContent).toBe(suggestion.wording);
  expect(container.textContent).toContain(text("navigator.focus.activityUnavailable"));
  const option = container.querySelector<HTMLOptionElement>('option[value="review_existing_work"]');
  expect(option?.disabled).toBe(true);
  expect(button(text("navigator.focus.confirm"))?.getAttribute("aria-disabled")).toBe("true");
  await act(async () => {
    button(text("retry"))?.click();
  });
  expect(actions.refreshFocus).toHaveBeenCalledOnce();
  expect(actions.confirmFocus).not.toHaveBeenCalled();
  await draw({ ...failed, readFailed: false, saving: true });
  expect(container.querySelector(".navigator-focus [role=status]")?.textContent).toBe(
    text("navigator.focus.saving"),
  );
});

it("keeps the operation after a receipt read failure and preserves the choice after a definite rejection", async () => {
  const port = stagePort(null);
  const controller = new NavigatorController(port);
  controller.attach(lease("project-a"), thesis);
  controller.setSubscription("scope");
  await settle();
  controller.focusChanged("elsewhere", "researchFocus", 2);
  controller.focusChanged("project-a", "researchFocus", 0);
  expect(port.readResearchFocus).toHaveBeenCalledOnce();
  controller.chooseFocus("write_manuscript");
  controller.confirmFocus(undefined);
  await settle();
  const [operationId] = port.selectResearchFocus.mock.calls[0]!;
  expect(operationId).toMatch(/^[a-f0-9-]{36}$/u);
  port.readFocusReceipt.mockReturnValueOnce(call(failure("storage_failed")));
  controller.reconcileFocus();
  await settle();
  expect(controller.snapshot().focus).toMatchObject({
    notice: "uncertain",
    draft: { action: "write_manuscript", pending: { operationId } },
  });
  expect(port.selectResearchFocus).toHaveBeenCalledOnce();
  port.readFocusReceipt.mockReturnValueOnce(call(failure("operation_conflict")));
  controller.reconcileFocus();
  await settle();
  expect(controller.snapshot().focus).toMatchObject({
    notice: "failed",
    draft: { action: "write_manuscript" },
  });
  expect(controller.snapshot().focus?.draft?.pending).toBeUndefined();
  port.selectResearchFocus.mockReturnValueOnce(call(failure("storage_failed")));
  controller.confirmFocus(undefined);
  await settle();
  expect(port.selectResearchFocus.mock.calls[1]?.[0]).not.toBe(operationId);
  expect(controller.snapshot().focus?.draft?.action).toBe("write_manuscript");
  controller.chooseFocus(undefined);
  expect(controller.snapshot().focus?.draft).toBeUndefined();
  port.readResearchFocus.mockImplementationOnce(() => {
    throw new Error("Synthetic port failure.");
  });
  await controller.refreshFocus();
  expect(controller.snapshot().focus?.readFailed).toBe(true);
  await controller.refreshFocus();
  expect(controller.snapshot().focus?.readFailed).toBe(false);
});

it("preserves a known stage-review warning when reconciling a saved focus", async () => {
  const port = stagePort("onboarding");
  const controller = new NavigatorController(port, () => "focus-operation");
  controller.attach(lease("project-a"), thesis);
  controller.setSubscription("scope");
  await settle();
  controller.chooseFocus("clarify_question");
  controller.confirmFocus("onboarding");
  await settle();
  const [operationId, request] = port.selectResearchFocus.mock.calls[0]!;
  const focus = {
    ...request.intent,
    projectId: "project-a",
    operationId,
    focusId: "recorded-focus",
    revision: 1,
    actor: "researcher" as const,
    observedAt: "2026-11-12T15:00:00.000Z",
  };
  port.readResearchFocus.mockReturnValueOnce(
    call(
      ok({
        projectId: "project-a",
        currentProfileRevisionId: null,
        focus,
        changedFields: [],
        stageChanged: true,
        availableActions: researchFocusActions,
      }),
    ),
  );
  controller.focusChanged("project-a", "researchFocus", 1);
  await settle();
  expect(controller.snapshot().focus?.snapshot?.stageChanged).toBe(true);
  port.readFocusReceipt.mockReturnValueOnce(
    call(
      ok({
        projectId: "project-a",
        operationId,
        receipt: { resultId: focus.focusId, focus },
      }),
    ),
  );
  port.readResearchFocus.mockReturnValueOnce(call(failure("storage_failed")));
  controller.reconcileFocus();
  await settle();
  expect(controller.snapshot().focus).toMatchObject({
    notice: "saved",
    readFailed: true,
    snapshot: { focus, stageChanged: true },
  });
  expect(port.selectResearchFocus).toHaveBeenCalledOnce();
});

it("confirms a recovered save without projecting its focus while the linked stage is unknown", async () => {
  const port = stagePort("onboarding");
  const controller = new NavigatorController(port, () => "uncertain-stage-focus");
  controller.attach(lease("project-a"), thesis);
  controller.setSubscription("scope-a");
  await settle();
  controller.chooseFocus("clarify_question");
  controller.confirmFocus("onboarding");
  await settle();
  const [operationId, request] = port.selectResearchFocus.mock.calls[0]!;
  const focus = {
    ...request.intent,
    projectId: "project-a",
    operationId,
    focusId: "confirmed-focus",
    revision: 1,
    actor: "researcher" as const,
    observedAt: "2026-11-12T15:00:00.000Z",
  };

  controller.attach(lease("project-b"), thesis);
  controller.setSubscription("scope-b");
  await settle();
  const lateStage = deferred<Outcome<StageSnapshot>>();
  port.readResearchStage.mockImplementationOnce(() => ({ result: lateStage.promise, cancel() {} }));
  controller.attach(lease("project-a"), thesis);
  controller.setSubscription("scope-a-new");
  await settle();
  expect(controller.snapshot().reading).toBe(true);
  expect(controller.snapshot().focus?.snapshot?.focus).toBeNull();
  port.readFocusReceipt.mockReturnValueOnce(
    call(
      ok({
        projectId: "project-a",
        operationId,
        receipt: { resultId: focus.focusId, focus },
      }),
    ),
  );
  port.readResearchFocus.mockReturnValueOnce(call(failure("storage_failed")));
  controller.reconcileFocus();
  await settle();

  expect(controller.snapshot().focus).toMatchObject({
    notice: "saved",
    readFailed: true,
    snapshot: { focus: null },
  });
  lateStage.resolve(ok(snapshot("project-a", "onboarding", 2)));
  await settle();
  port.readResearchFocus.mockReturnValueOnce(
    call(
      ok({
        projectId: "project-a",
        currentProfileRevisionId: null,
        focus,
        changedFields: [],
        stageChanged: true,
        availableActions: researchFocusActions,
      }),
    ),
  );
  await controller.refreshFocus();
  expect(controller.snapshot().focus).toMatchObject({
    notice: "saved",
    readFailed: false,
    snapshot: { focus, stageChanged: true },
  });
  expect(port.selectResearchFocus).toHaveBeenCalledOnce();
});

it("grounds weekly actions in saved context and keeps unavailable inputs distinct", async () => {
  const available = researchFocusActions;
  const interested: ProfileFields = {
    interests: { state: "known", items: [{ state: "known", value: "Migration", origin }] },
    questions: { state: "inapplicable" },
    restrictions: { state: "known", items: [{ state: "known", value: "Local archive", origin }] },
  };
  expect(localFocusSuggestions(interested, available, true).map(({ id }) => id)).toEqual([
    "clarify_deadline",
  ]);
  const blocked: ProfileFields = {
    interests: { state: "inapplicable" },
    questions: { state: "inapplicable" },
    restrictions: { state: "unknown" },
    deadline: { state: "inapplicable" },
  };
  expect(localFocusSuggestions(blocked, available, true).map(({ id }) => id)).toEqual([
    "report_constraint",
  ]);
  expect(
    localFocusSuggestions({ ...blocked, restrictions: { state: "inapplicable" } }, available, true),
  ).toEqual([]);
  const port = stagePort("onboarding");
  const controller = new NavigatorController(port);
  controller.attach(lease("project-a"), thesis);
  controller.setSubscription("scope");
  await settle();
  const snapshot = controller.snapshot();
  const draw = (
    profile: NavigatorViewProps["profile"],
    revisionId: string | null,
    focus: FocusSnapshot["focus"] = null,
    availableActions: FocusSnapshot["availableActions"] = researchFocusActions,
  ) =>
    render(
      h(
        NavigatorView,
        props({
          focusActions: controller,
          stages: {
            ...snapshot,
            focus: {
              ...snapshot.focus!,
              snapshot: {
                ...snapshot.focus!.snapshot!,
                currentProfileRevisionId: revisionId,
                focus,
                availableActions,
              },
            },
          },
          profile,
        }),
      ),
    );
  const retry = vi.fn();
  const weekly = () => container.querySelector(".navigator-weekly")!;
  const titles = () =>
    [...weekly().querySelectorAll(".research-weekly-what")].map((item) => item.textContent);
  await draw({ saved: null, readFailed: false, retry }, null);
  expect(titles()).toEqual([text("navigator.weekly.capture_interests.what")]);
  expect(weekly().textContent).toContain(text("navigator.weekly.noWork"));
  const fields: ProfileFields = {
    deadline: { state: "unknown" },
    questions: {
      state: "known",
      items: [{ state: "known", value: "What changed? لماذا؟", origin }],
    },
  };
  const saved = { revisionId: "profile-a", fields };
  await draw({ saved, readFailed: false, retry, reviewAvailable: true }, saved.revisionId);
  expect(titles()).toEqual([
    text("navigator.weekly.review_profile.what"),
    text("navigator.weekly.clarify_deadline.what"),
    text("navigator.weekly.report_constraint.what"),
  ]);
  expect(weekly().querySelectorAll("[data-session]")).toHaveLength(1);
  expect(weekly().querySelector("[data-session]")?.textContent).toContain(
    text("navigator.weekly.review_profile.why"),
  );
  expect(weekly().textContent).not.toContain(text("navigator.weekly.report_question.what"));
  const statusElement = weekly().querySelector('[role="status"]');
  weekly().querySelector<HTMLButtonElement>("button")?.focus();
  const outside = container.querySelector<HTMLButtonElement>(".navigator-schedule button")!;
  outside.focus();
  outside.blur();
  await draw({ saved, readFailed: false, retry, reviewLoading: true }, saved.revisionId);
  expect(weekly().textContent).toContain(text("navigator.weekly.reviewLoading"));
  expect(weekly().textContent).not.toContain(text("navigator.weekly.reviewUnavailable"));
  expect(document.activeElement).toBe(document.body);
  await draw({ saved, readFailed: false, retry, reviewAvailable: true }, saved.revisionId);
  const action = weekly().querySelector<HTMLButtonElement>("button")!;
  action.focus();
  await draw(
    { saved, readFailed: false, retry, reviewAvailable: true, reviewed: true },
    saved.revisionId,
  );
  expect(titles()).not.toContain(text("navigator.weekly.review_profile.what"));
  expect(weekly().textContent).toContain(text("navigator.weekly.covered"));
  expect(document.activeElement).toBe(weekly().querySelector("h3"));
  await draw({ saved, readFailed: false, retry }, saved.revisionId, {
    projectId: "project-a",
    actor: "researcher",
    action: "take_notes",
    focusId: "focus-a",
    expectedRevision: 0,
    revision: 1,
    operationId: "manual-focus",
    observedAt: "2026-11-12T15:00:00.000Z",
    inputs: { profileRevisionId: saved.revisionId, stage: null },
    suggestion: null,
  });
  expect(titles()[0]).toBe(text("navigator.focus.action.take_notes"));
  await draw({ saved, readFailed: false, retry }, saved.revisionId, null, []);
  expect(titles()).toHaveLength(0);
  expect(weekly().textContent).toContain(text("navigator.weekly.noCapability"));
  await draw({ saved, readFailed: false, retry }, "other-profile");
  expect(titles()).toHaveLength(0);
  await act(async () => weekly().querySelector("button")?.click());
  expect(retry).toHaveBeenCalledOnce();

  await draw(
    {
      saved: { ...saved, fields: { ...fields, deadline: { state: "inapplicable" } } },
      reviewAvailable: true,
      readFailed: false,
      retry,
    },
    saved.revisionId,
  );
  expect(titles()).toHaveLength(2);
  expect(weekly().textContent).not.toContain(text("navigator.weekly.clarify_deadline.what"));
  await draw({ saved, readFailed: true, retry }, saved.revisionId);
  expect(weekly().querySelector("h3")?.textContent).toBe(text("navigator.weekly.title"));
  expect(weekly().querySelector('[role="status"]')).toBe(statusElement);
  expect(statusElement?.textContent).toBe(text("profile.readFailed"));
  expect(titles()).toHaveLength(0);
  expect(port.selectResearchFocus).not.toHaveBeenCalled();
  expect(port.transitionResearchStage).not.toHaveBeenCalled();
});

it("confirms only a current weekly preview and keeps the wording of its matching receipt", async () => {
  const port = stagePort(null);
  const focusResult = (currentProfileRevisionId: string, focus: FocusSnapshot["focus"] = null) =>
    call(
      ok<FocusSnapshot>({
        projectId: "project-a",
        currentProfileRevisionId,
        focus,
        changedFields: [],
        stageChanged: false,
        availableActions: researchFocusActions,
      }),
    );
  port.readResearchFocus.mockReturnValue(focusResult("profile-a"));
  const controller = new NavigatorController(port, () => "suggestion-confirmed");
  controller.attach(lease("project-a"), thesis);
  controller.setSubscription("scope");
  await settle();
  const fields = { deadline: { state: "unknown" } } as const;
  const draw = (revisionId: string, locale: NavigatorViewProps["locale"] = "en-US") =>
    render(
      h(
        NavigatorView,
        props({
          stages: controller.snapshot(),
          focusActions: controller,
          locale,
          profile: { saved: { revisionId, fields }, readFailed: false, retry: vi.fn() },
        }),
      ),
    );
  const wording = text("navigator.weekly.clarify_deadline.what");
  const choose = () => button(message("en-US", "navigator.weekly.choose", { action: wording }))!;
  const confirm = () => button(text("navigator.focus.confirm"))!;
  await draw("profile-a");
  await act(async () => choose().click());
  expect(port.selectResearchFocus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(confirm());
  port.readResearchFocus.mockReturnValue(focusResult("profile-b"));
  controller.focusChanged("project-a", "profile", 2);
  await settle();
  await draw("profile-b");
  expect(confirm().getAttribute("aria-disabled")).toBe("true");
  expect(
    confirm()
      .getAttribute("aria-describedby")
      ?.split(" ")
      .map((id) => document.getElementById(id)?.textContent),
  ).toContain(text("navigator.weekly.reselect"));
  controller.confirmFocus(undefined);
  expect(port.selectResearchFocus).not.toHaveBeenCalled();
  await act(async () => choose().click());
  await draw("profile-b");

  const pending = deferred<Outcome<FocusWrite>>();
  port.selectResearchFocus.mockReturnValueOnce({ result: pending.promise, cancel() {} });
  await act(async () => confirm().click());
  const [operationId, request] = port.selectResearchFocus.mock.calls[0]!;
  expect(request.intent.suggestion).toEqual({
    actionId: "clarify_deadline",
    wording,
    locale: "en-US",
    inputs: { profileRevisionId: "profile-b", stage: null },
  });
  await draw("profile-b");
  expect(container.querySelector(".navigator-focus-current")?.textContent).toBe(
    text("navigator.focus.empty"),
  );
  const focus = {
    ...request.intent,
    operationId,
    projectId: "project-a",
    revision: 1,
    focusId: "focus-a",
    actor: "researcher",
    observedAt: "2026-11-12T15:00:00.000Z",
  } as const;
  port.readResearchFocus.mockReturnValue(focusResult("profile-b", focus));
  controller.focusChanged("project-a", "researchFocus", 1);
  await settle();
  await draw("profile-b");
  expect(container.querySelector(".navigator-focus-current")?.textContent).toBe(
    text("navigator.focus.empty"),
  );
  pending.resolve(ok({ resultId: focus.focusId, focus }));
  await settle();
  await draw("profile-b", "es-AR");
  const current = container.querySelector(".navigator-focus-current");
  expect(current?.textContent).toBe(wording);
  expect(current?.getAttribute("lang")).toBe("en-US");
  expect(container.querySelector("[data-session] .research-weekly-what")?.textContent).toBe(
    message("es-AR", "navigator.weekly.clarify_deadline.what"),
  );
  expect(port.transitionResearchStage).not.toHaveBeenCalled();
});

it("keeps a newer linked stage warning when the matching weekly receipt arrives", async () => {
  const port = stagePort("onboarding");
  const pending = deferred<Outcome<FocusWrite>>();
  port.selectResearchFocus.mockReturnValueOnce({ result: pending.promise, cancel() {} });
  const controller = new NavigatorController(port, () => "weekly-stage-warning");
  controller.attach(lease("project-a"), thesis);
  controller.setSubscription("scope");
  await settle();
  const inputs = {
    profileRevisionId: null,
    stage: { stageId: "onboarding", revision: 1, decisionId: "decision-onboarding-1" },
  } as const;
  const intent = {
    action: "capture_context",
    expectedRevision: 0,
    inputs,
    suggestion: {
      actionId: "capture_interests",
      wording: "Record an interest",
      locale: "en-US",
      inputs,
    },
  } as const;
  expect(controller.chooseSuggestion("project-a", intent)).toBe(true);
  controller.confirmFocus("onboarding");
  const focus = {
    ...intent,
    projectId: "project-a",
    operationId: "weekly-stage-warning",
    focusId: "focus-a",
    revision: 1,
    actor: "researcher",
    observedAt: "2026-11-12T15:00:00.000Z",
  } as const;
  port.readResearchFocus.mockReturnValueOnce(
    call(
      ok({
        projectId: "project-a",
        currentProfileRevisionId: null,
        focus,
        changedFields: [],
        stageChanged: false,
        availableActions: researchFocusActions,
      }),
    ),
  );
  controller.focusChanged("project-a", "researchFocus", 1);
  await settle();
  expect(controller.snapshot().focus?.snapshot?.focus).toBeNull();
  const entry = {
    stageId: "onboarding",
    decisionId: "decision-onboarding-2",
    revision: 2,
  } as const;
  port.readResearchStage.mockImplementation(({ projectId, stageId }) =>
    call(ok(snapshot(projectId, stageId, stageId === "onboarding" ? 2 : 0, entry))),
  );
  port.readResearchFocus.mockReturnValue(call(failure("storage_failed")));
  controller.changed("project-a", 2);
  await settle();
  pending.resolve(ok({ resultId: focus.focusId, focus }));
  await settle();
  expect(controller.snapshot().focus).toMatchObject({
    notice: "saved",
    readFailed: true,
    snapshot: { focus, stageChanged: true },
  });
});

function completionPort() {
  const port = stagePort();
  const profileRevisionId = "019b0000-0000-7000-8000-000000000001";
  const profileReviewId = "019b0000-0000-7000-8000-000000000002";
  const focusId = "019b0000-0000-7000-8000-000000000003";
  let reviewId = profileReviewId;
  let focusVersion = 1;
  let completed: StageCompletionResult | undefined;
  const replaceInputs = () => {
    reviewId = "019b0000-0000-7000-8000-000000000004";
    focusVersion++;
  };
  port.readResearchStage.mockImplementation(({ projectId, stageId }) => {
    const current = snapshot(projectId, stageId, stageId === "onboarding" ? 1 : 0);
    if (stageId !== "onboarding") return call(ok(current));
    if (completed)
      return call(
        ok({
          ...current,
          state: "done",
          revision: 2,
          completion: null,
          decisionId: completed.resultId,
        }),
      );
    return call(
      ok({
        ...current,
        profileRevisionId,
        completion: {
          status: "ready",
          references: { profileReviewId: reviewId, focusId, focusRevision: focusVersion },
          focusAction: "take_notes",
          focusSuggestion: null,
          profileRevision: 1,
          profileReviewSequence: focusVersion,
          remainingConditions: ["Confirm the committee date later."],
        },
      }),
    );
  });
  port.readStageDecision.mockImplementation(({ projectId, stageId, revision }) =>
    call(ok(completed?.stageDecision ?? record(projectId, stageId, revision))),
  );
  const save = (operationId: string, input: ResearchInputs["stage.complete"]) => {
    const {
      completion: { references, ...details },
      expectedRevision,
      projectId,
      stageId,
    } = input;
    completed = {
      resultId: "019b0000-0000-7000-8000-000000000005",
      stageDecision: {
        ...details,
        references,
        stageId,
        expectedRevision,
        projectId,
        operationId,
        decisionId: "019b0000-0000-7000-8000-000000000005",
        revision: 2,
        kind: "complete",
        precedingState: "in-progress",
        state: "done",
        actor: "researcher",
        observedAt: "2026-11-12T15:00:00.000Z",
      },
    };
    return completed;
  };
  return { port, save, replaceInputs };
}

it("keeps researcher input after stale completion, then reconciles the same operation across A–B–A", async () => {
  const { port, save, replaceInputs } = completionPort();
  const projectId = "019b0000-0000-7000-8000-000000000006";
  const nextId = vi
    .fn()
    .mockReturnValueOnce("stale-completion")
    .mockReturnValueOnce("confirmed-completion");
  const controller = new NavigatorController(port, nextId);
  await act(async () => {
    controller.attach(lease(projectId), thesis);
    controller.setSubscription("a");
  });
  controller.confirmCompletion();
  expect(port.completeResearchStage).not.toHaveBeenCalled();
  controller.reviewCompletion();
  controller.confirmCompletion();
  expect(controller.snapshot().completion?.notice).toBe("invalid");
  controller.editCompletion({
    reason: "Prepared to take attributable notes",
    questions: "How should I format the bibliography?",
  });
  controller.editCompletion({ blocked: true });
  controller.confirmCompletion();
  expect(port.completeResearchStage).not.toHaveBeenCalled();
  controller.editCompletion({ blocked: false });
  const stale = deferred<Outcome<StageCompletionResult>>();
  port.completeResearchStage.mockReturnValueOnce({ result: stale.promise, cancel() {} });
  controller.confirmCompletion();
  controller.confirmCompletion();
  expect(port.completeResearchStage).toHaveBeenCalledTimes(1);
  replaceInputs();
  stale.resolve(failure("input_changed"));
  await settle();
  expect(controller.snapshot().completion).toMatchObject({
    draft: { reason: "Prepared to take attributable notes" },
    notice: "stale",
  });
  controller.confirmCompletion();
  expect(port.completeResearchStage).toHaveBeenCalledTimes(1);
  controller.reviewCompletion();
  const pending = deferred<Outcome<StageCompletionResult>>();
  const cancel = vi.fn();
  port.completeResearchStage.mockReturnValueOnce({ result: pending.promise, cancel });
  controller.confirmCompletion();
  const [operationId, sent] = port.completeResearchStage.mock.calls[1]!;
  expect(sent.completion).toMatchObject({
    references: { focusRevision: 2 },
    remainingConditions: [
      "Confirm the committee date later.",
      "How should I format the bibliography?",
    ],
  });
  await act(async () => {
    controller.attach(lease("project-b"), thesis);
    controller.setSubscription("b");
    expect(controller.snapshot().completion?.draft).toBeUndefined();
    controller.attach(lease(projectId), thesis);
    controller.setSubscription("a-return");
  });
  expect(cancel).toHaveBeenCalledOnce();
  pending.resolve(ok(save(operationId, sent)));
  await settle();
  expect(controller.snapshot().completion?.notice).toBe("uncertain");
  const confirmed = save(operationId, sent);
  port.readStageReceipt.mockReturnValueOnce(
    call(ok({ projectId, stageId: "onboarding", operationId, receipt: confirmed })),
  );
  controller.reconcileCompletion();
  await settle();
  expect(port.readStageReceipt).toHaveBeenCalledWith({
    ...sent,
    subscriptionId: "a-return",
    operationId,
  });
  expect(port.completeResearchStage).toHaveBeenCalledTimes(2);
  expect(controller.snapshot().completion).toMatchObject({ draft: undefined, notice: "saved" });
  controller.cancelCompletion();
  expect(controller.snapshot().completion?.draft).toBeUndefined();
});

it("lets the researcher resolve an uncertain completion without changing its identity", async () => {
  const { port, save } = completionPort();
  const projectId = "019b0000-0000-7000-8000-000000000006";
  const controller = new NavigatorController(port, () => "completion-retry");
  await act(async () => {
    controller.attach(lease(projectId), thesis);
    controller.setSubscription("a");
  });
  controller.reviewCompletion();
  controller.editCompletion({ reason: "The focus is feasible." });
  port.completeResearchStage.mockImplementationOnce(() => {
    throw new Error("Transient port loss");
  });
  controller.confirmCompletion();
  await settle();
  expect(controller.snapshot().completion?.notice).toBe("uncertain");
  port.readStageReceipt.mockReturnValueOnce(call(failure("storage_failed")));
  controller.reconcileCompletion();
  await settle();
  expect(controller.snapshot().completion?.notice).toBe("uncertain");
  expect(port.completeResearchStage).toHaveBeenCalledOnce();
  port.completeResearchStage.mockImplementationOnce((operationId, input) => {
    const result = save(operationId, input);
    return call(
      ok({ ...result, stageDecision: { ...result.stageDecision, reason: "Different reason" } }),
    );
  });
  controller.reconcileCompletion();
  await settle();
  expect(controller.snapshot().completion?.notice).toBe("uncertain");
  expect(port.completeResearchStage.mock.calls[1]).toEqual(
    port.completeResearchStage.mock.calls[0],
  );
  port.readStageReceipt.mockReturnValueOnce(call(failure("operation_conflict")));
  controller.reconcileCompletion();
  await settle();
  expect(controller.snapshot().completion).toMatchObject({
    draft: { reason: "The focus is feasible." },
    notice: "failed",
  });
  port.completeResearchStage.mockReturnValueOnce(call(failure("storage_failed")));
  controller.confirmCompletion();
  await settle();
  expect(controller.snapshot().completion?.draft?.pending).toBeUndefined();
});

it("offers localized and labelled Onboarding confirmation, while a blocker keeps it in progress", async () => {
  const { port, save, replaceInputs } = completionPort();
  const controller = new NavigatorController(port);
  const projectId = "019b0000-0000-7000-8000-000000000006";
  await act(async () => {
    controller.attach(lease(projectId), thesis);
    controller.setSubscription("a");
  });
  const openProfile = vi.fn();
  const show = (stages = controller.snapshot()) =>
    render(
      h(
        NavigatorView,
        props({ completionActions: controller, stages, openProfile, locale: "ca-AD" }),
      ),
    );
  await show();
  const button = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent === name,
    )!;
  const originalStage = controller.snapshot().stages!.get("onboarding")!.snapshot;
  const background = deferred<Outcome<StageSnapshot>>();
  port.readResearchStage.mockReturnValueOnce({ result: background.promise, cancel() {} });
  const opener = button(message("ca-AD", "navigator.completion.review"));
  await act(async () => {
    opener.focus();
    controller.retry();
  });
  await show();
  expect(document.activeElement).toBe(opener);
  expect(opener.getAttribute("aria-disabled")).toBe("true");
  await act(async () => {
    opener.click();
  });
  expect(controller.snapshot().completion?.draft).toBeUndefined();
  background.resolve(ok(originalStage));
  await settle();
  await show();
  await act(async () => {
    button(message("ca-AD", "navigator.completion.review")).click();
  });
  await show();
  const region = container.querySelector<HTMLFormElement>("form.navigator-completion-form")!;
  const reason = region.querySelector("textarea")!;
  expect(reason.labels?.[0]?.textContent).toBe(message("ca-AD", "navigator.completion.reason"));
  expect(document.activeElement).toBe(reason);
  expect(region.textContent).toContain("Confirm the committee date later.");
  expect(region.textContent).toContain(message("ca-AD", "navigator.focus.action.take_notes"));
  const blocker = region.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => {
    blocker.click();
  });
  await show();
  expect(
    button(message("ca-AD", "navigator.completion.confirm")).getAttribute("aria-disabled"),
  ).toBe("true");
  await act(async () => {
    button(message("ca-AD", "navigator.completion.confirm")).click();
  });
  expect(port.completeResearchStage).not.toHaveBeenCalled();
  const duringCancel = deferred<Outcome<StageSnapshot>>();
  port.readResearchStage.mockReturnValueOnce({ result: duringCancel.promise, cancel() {} });
  await act(async () => {
    controller.retry();
  });
  await show();
  await act(async () => {
    button(message("ca-AD", "profile.cancelEdit")).click();
  });
  await show();
  expect(document.activeElement).toBe(button(message("ca-AD", "navigator.completion.review")));
  duringCancel.resolve(ok(originalStage));
  await settle();
  await show();

  const live = controller.snapshot();
  const stage = live.stages!.get("onboarding")!;
  const stagesWith = (status: "profile_review_required" | "feasible_focus_required") => ({
    ...live,
    stages: new Map(live.stages).set("onboarding", {
      ...stage,
      snapshot: { ...stage.snapshot, completion: { status } },
    }),
  });
  await show(stagesWith("profile_review_required"));
  await act(async () => {
    button(message("ca-AD", "navigator.completion.profile")).click();
  });
  expect(openProfile).toHaveBeenCalledOnce();
  await show(stagesWith("feasible_focus_required"));
  expect(container.textContent).toContain(message("ca-AD", "navigator.completion.focus"));
  await show();
  await act(async () => {
    button(message("ca-AD", "navigator.completion.review")).click();
  });
  await show();
  const [reasonInput, questionsInput] = container.querySelectorAll<HTMLTextAreaElement>(
    ".navigator-completion textarea",
  );
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    for (const [field, value] of [
      [reasonInput!, "A feasible local step."],
      [questionsInput!, "When is the next review?"],
    ] as const) {
      valueSetter.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  expect(controller.snapshot().completion?.draft).toMatchObject({
    reason: "A feasible local step.",
    questions: "When is the next review?",
  });
  replaceInputs();
  await act(async () => {
    button(message("ca-AD", "navigator.completion.confirm")).focus();
    controller.focusChanged(projectId, "profileReview", 2);
  });
  await show();
  expect(container.textContent).toContain(message("ca-AD", "navigator.completion.stale"));
  expect(document.activeElement).toBe(button(message("ca-AD", "navigator.completion.refresh")));
  await act(async () => {
    const refresh = new MouseEvent("click", { bubbles: true, cancelable: true });
    button(message("ca-AD", "navigator.completion.refresh")).dispatchEvent(refresh);
    expect(refresh.defaultPrevented).toBe(true);
  });
  await show();
  expect(reasonInput!.value).toBe("A feasible local step.");
  expect(port.completeResearchStage).not.toHaveBeenCalled();
  const pending = deferred<Outcome<StageCompletionResult>>();
  port.completeResearchStage.mockReturnValueOnce({ result: pending.promise, cancel() {} });
  await act(async () => {
    button(message("ca-AD", "navigator.completion.confirm")).click();
  });
  await show();
  expect(container.textContent).toContain(message("ca-AD", "navigator.completion.saving"));
  pending.resolve(failure("uncertain"));
  await settle();
  await show();
  const [operationId, input] = port.completeResearchStage.mock.calls[0]!;
  port.readStageReceipt.mockReturnValueOnce(
    call(
      ok({
        projectId,
        stageId: "onboarding",
        operationId,
        receipt: save(operationId, input),
      }),
    ),
  );
  await act(async () => {
    button(message("ca-AD", "navigator.focus.check")).click();
  });
  await show();
  const status = container.querySelector(".navigator-completion [role=status]")!;
  expect(status.textContent).toBe(message("ca-AD", "navigator.completion.saved"));
  expect(document.activeElement).toBe(status);
});

it("returns focus to the stage heading when cancelling after another window completes Onboarding", async () => {
  const { port, save } = completionPort();
  const controller = new NavigatorController(port);
  const projectId = "019b0000-0000-7000-8000-000000000006";
  await act(async () => {
    controller.attach(lease(projectId), thesis);
    controller.setSubscription("a");
  });
  controller.reviewCompletion();
  const draft = controller.snapshot().completion?.draft;
  expect(draft).toBeDefined();
  await render(
    h(NavigatorView, props({ completionActions: controller, stages: controller.snapshot() })),
  );
  save("another-window", {
    projectId,
    subscriptionId: "b",
    stageId: "onboarding",
    expectedRevision: draft!.stageRevision,
    completion: {
      profileRevisionId: draft!.profileRevisionId,
      references: draft!.review.references,
      reason: "The other window reviewed this material.",
      artifacts: [],
      remainingConditions: draft!.review.remainingConditions,
    },
  });
  await act(async () => {
    controller.changed(projectId, 2);
  });
  expect(controller.snapshot().stages?.get("onboarding")?.snapshot.state).toBe("done");
  await render(
    h(NavigatorView, props({ completionActions: controller, stages: controller.snapshot() })),
  );
  const cancel = [
    ...container.querySelectorAll<HTMLButtonElement>(".navigator-completion button"),
  ].find((button) => button.textContent === message("en-US", "profile.cancelEdit"))!;
  await act(async () => {
    cancel.focus();
    cancel.click();
  });
  await render(
    h(NavigatorView, props({ completionActions: controller, stages: controller.snapshot() })),
  );
  expect(container.querySelector(".navigator-completion")).toBeNull();
  expect(document.activeElement).toBe(container.querySelector(".navigator-stage h3"));
});
