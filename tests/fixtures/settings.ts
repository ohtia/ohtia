import { vi } from "vitest";
import {
  failure,
  researchFocusActions,
  type ResearchInputs,
  stageAction,
  staleRevision,
  type ResearchStageId,
  type FoundationPort,
  type PresentationSnapshot,
  type Outcome,
  type AppearanceChange,
  type PresentationChange,
} from "@ohtia/contracts";
import { SettingsController } from "../../packages/renderer/src/settings-controller.js";
export function call<T>(value: Outcome<T>) {
  return { result: Promise.resolve(value), cancel: vi.fn() };
}
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
export function snapshot(): PresentationSnapshot {
  return {
    serviceGeneration: "service-1",
    appearance: { schemaVersion: 1, revision: 0, value: "system", source: "default" },
    character: { schemaVersion: 1, revision: 0, value: "animated", source: "default" },
    sourceQuote: { schemaVersion: 1, revision: 0, value: 144, source: "default" },
    entryText: { schemaVersion: 1, revision: 0, value: 288, source: "default" },
    zoom: { schemaVersion: 1, revision: 0, value: 100, source: "default" },
  };
}
export function harness() {
  let current = snapshot();
  let listener: (value: Outcome<PresentationSnapshot>) => void = () => {};
  let id = 0;
  const stop = vi.fn();
  const apply = vi.fn();
  const replace = (
    feature: "appearance" | "character" | "zoom" | "sourceQuote" | "entryText",
    command: AppearanceChange | PresentationChange<string | number>,
  ) => {
    const value = {
      schemaVersion: 1 as const,
      revision: command.expectedRevision + 1,
      value: command.value,
      source: "saved" as const,
    };
    current = { ...current, [feature]: value } as PresentationSnapshot;
    return call({ ok: true as const, value });
  };
  const port = {
    // A setup-confirmed thesis has no stage records until a stage is entered.
    readResearchStage: ({ projectId, stageId }: { projectId: string; stageId: ResearchStageId }) =>
      call({
        ok: true as const,
        value: {
          projectId,
          stageId,
          state: "not-started" as const,
          revision: 0,
          decisionId: null,
          profileRevisionId: null,
          enter: stageAction(stageId, "not-started", "not-started"),
          reopen: stageAction(stageId, "not-started", "done"),
          latestEntry: null,
          completion: null,
        },
      }),
    readStageDecision: () => call(failure("record_not_found")),
    readResearchFocus: ({ projectId }: ResearchInputs["focus.read"]) =>
      call({
        ok: true,
        value: {
          projectId,
          currentProfileRevisionId: null,
          focus: null,
          changedFields: [],
          stageChanged: false,
          availableActions: researchFocusActions,
        },
      }),
    // A thesis starts with no private notes; writes are not expected unless a test supplies them.
    listPrivateNotes: ({ projectId }: { projectId: string }) =>
      call({ ok: true as const, value: { projectId, notes: [], next: null, hasMore: false } }),
    readPrivateNote: () => call(failure("record_not_found")),
    readPrivateNotePart: () => call(failure("record_not_found")),
    stagePrivateNotePart: () => call(failure("storage_failed")),
    createPrivateNote: () => call(failure("storage_failed")),
    savePrivateNote: () => call(failure("storage_failed")),
    readPrivateNoteReceipt: () => call(failure("record_not_found")),
    readExecutionLimits: () =>
      call({
        ok: true as const,
        value: {
          serviceGeneration: "service-1",
          revision: 2,
          max_concurrent_inference: 10,
          running: 0,
        },
      }),
    replaceExecutionLimits: () => call(failure("service_unavailable")),
    readExecutionLimitsReceipt: () =>
      call({ ok: true as const, value: { state: "not_found" as const } }),
    subscribeResearch: () => ({
      ready: Promise.resolve({ ok: true as const, value: { subscriptionId: "research" } }),
      dispose() {},
    }),
    listProjectAttention: () =>
      call({ ok: true as const, value: { items: [], next: null, hasMore: false, revision: 1 } }),
    listProjects: () =>
      call({ ok: true as const, value: { items: [], next: null, hasMore: false } }),
    readConnection: () => call(failure("service_unavailable")),
    subscribeConnection: () => ({
      ready: Promise.resolve(failure("service_unavailable")),
      dispose: vi.fn(),
    }),
    readPresentation: vi.fn(() => call({ ok: true as const, value: current })),
    subscribePresentation: vi.fn((notify: typeof listener) => {
      listener = notify;
      return {
        ready: Promise.resolve({ ok: true as const, value: { subscriptionId: "settings" } }),
        dispose: stop,
      };
    }),
    replaceAppearance: vi.fn((command: AppearanceChange) => replace("appearance", command)),
    replaceCharacter: vi.fn((command: PresentationChange<string>) => replace("character", command)),
    replaceSourceQuote: vi.fn((command: PresentationChange<number>) =>
      replace("sourceQuote", command),
    ),
    readSourceQuoteReceipt: vi.fn(() =>
      call({ ok: true as const, value: { state: "not_found" as const } }),
    ),
    replaceEntryText: vi.fn((command: PresentationChange<number>) => replace("entryText", command)),
    readEntryTextReceipt: vi.fn(() =>
      call({ ok: true as const, value: { state: "not_found" as const } }),
    ),
    replaceZoom: vi.fn((command: PresentationChange<number>) => replace("zoom", command)),
    adjustZoom: vi.fn((operationId: string, intent: string) =>
      replace("zoom", {
        operationId,
        expectedRevision: current.zoom.revision,
        value: intent === "increase" ? 110 : intent === "decrease" ? 90 : 100,
      }),
    ),
    readAppearanceReceipt: vi.fn(() =>
      call({ ok: true as const, value: { state: "not_found" as const } }),
    ),
    readCharacterReceipt: vi.fn(() =>
      call({ ok: true as const, value: { state: "not_found" as const } }),
    ),
    readZoomReceipt: vi.fn(() =>
      call({ ok: true as const, value: { state: "not_found" as const } }),
    ),
  };
  const controller = new SettingsController(
    port as unknown as FoundationPort,
    apply,
    () => `operation-${++id}`,
  );
  return {
    controller,
    port,
    apply,
    stop,
    get current() {
      return current;
    },
    notify(value: Outcome<PresentationSnapshot>) {
      if (value.ok) current = value.value;
      listener(value);
    },
  };
}
