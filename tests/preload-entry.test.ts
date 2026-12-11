import { proposeSetup } from "./fixtures/project-setup.js";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageController } from "../packages/renderer/src/language-controller.js";
import {
  desktopChannels,
  diagnosticBundleHeader,
  diagnosticBundleFooter,
  decodeText,
  encodeEnvelope,
  isFocusWrite,
  portLimits,
  failure,
  type DesktopBridge,
  type Envelope,
  type Request,
} from "../packages/contracts/src/index.js";

const descriptors = new Map<string, PropertyDescriptor | undefined>();
function flag(key: string, value: boolean) {
  if (!descriptors.has(key)) descriptors.set(key, Object.getOwnPropertyDescriptor(process, key));
  Object.defineProperty(process, key, { configurable: true, value });
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(process, key, descriptor);
    else Reflect.deleteProperty(process, key);
  }
  descriptors.clear();
  vi.doUnmock("electron");
});
async function load(
  session: unknown = { serviceGeneration: "service-1", windowGeneration: "window-1" },
  motion: unknown = { sequence: 0, value: "unknown" },
) {
  vi.resetModules();
  vi.useFakeTimers();
  flag("contextIsolated", true);
  flag("sandboxed", true);
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  const ipcRenderer = Object.assign(new EventEmitter(), {
    sendSync: vi.fn((channel: string) =>
      channel === desktopChannels.systemMotion ? motion : session,
    ),
    send: vi.fn(),
    invoke: vi.fn(async () => ({ version: 1, locale: "en-US", state: "pending_create" })),
  });
  const contextBridge = { exposeInMainWorld: vi.fn() };
  vi.doMock("electron", () => ({ ipcRenderer, contextBridge }));
  let error: unknown;
  try {
    await import("../packages/preload/src/entry.js");
  } catch (caught) {
    error = caught;
  }
  return {
    ipcRenderer,
    contextBridge,
    window,
    error,
    bridge: contextBridge.exposeInMainWorld.mock.calls[0]?.[1] as DesktopBridge,
  };
}
describe("sandbox preload composition", () => {
  it.each([
    null,
    "not-a-session",
    {},
    { serviceGeneration: "service-1", windowGeneration: "window-1", extra: true },
    { serviceGeneration: "bad space", windowGeneration: "window-1" },
    { serviceGeneration: "service-1", windowGeneration: false },
  ])("rejects malformed session authority %j before exposure", async (session) => {
    const h = await load(session);
    expect(h.error).toBeInstanceOf(Error);
    expect(h.contextBridge.exposeInMainWorld).not.toHaveBeenCalled();
  });
  it("validates bundle requests and keeps the native picker open beyond an ordinary IPC deadline", async () => {
    const { ipcRenderer, bridge } = await load();
    const id = "00000000-0000-4000-8000-000000000001";
    const from = "2000-01-01T00:00:00.000Z";
    const range = { from, through: from };
    const request = { action: "prepare", id, slots: 2, ...range } as const;
    const save = { action: "save", token: id } as const;
    expect(await bridge.diagnostics.bundle({ ...save, path: "/private" } as never)).toEqual({
      status: "invalid_request",
    });
    expect(ipcRenderer.invoke).not.toHaveBeenCalled();
    const preview = {
      status: "preview",
      token: id,
      json: diagnosticBundleHeader(range) + diagnosticBundleFooter,
      invalid: 0,
      unsupported: 0,
    };
    ipcRenderer.invoke.mockResolvedValueOnce(preview as never);
    expect(await bridge.diagnostics.bundle(request)).toEqual(preview);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(desktopChannels.diagnosticsBundle, request);
    ipcRenderer.invoke.mockResolvedValueOnce({ ...preview, json: "PRIVATE" } as never);
    expect(await bridge.diagnostics.bundle(request)).toEqual({ status: "unavailable" });
    ipcRenderer.invoke.mockResolvedValueOnce(preview as never);
    expect(await bridge.diagnostics.bundle(save)).toEqual({ status: "uncertain" });
    for (const status of ["saved", "uncertain", "cancelled"]) {
      ipcRenderer.invoke.mockResolvedValueOnce({ status } as never);
      expect(await bridge.diagnostics.bundle(request)).toEqual({ status: "unavailable" });
    }
    ipcRenderer.invoke.mockResolvedValueOnce({ status: "stale" } as never);
    expect(await bridge.diagnostics.bundle({ action: "discard", id })).toEqual({ status: "stale" });
    ipcRenderer.invoke.mockResolvedValueOnce({ status: "cancelled" } as never);
    expect(await bridge.diagnostics.bundle(save)).toEqual({ status: "cancelled" });

    let resolve!: (result: unknown) => void;
    ipcRenderer.invoke.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }) as never,
    );
    const settled = vi.fn();
    const saving = bridge.diagnostics.bundle(save).then(settled);
    await vi.advanceTimersByTimeAsync(portLimits.request_deadline_ms + 1);
    expect(settled).not.toHaveBeenCalled();
    resolve({ status: "saved" });
    await saving;
    expect(settled).toHaveBeenCalledWith({ status: "saved" });
  });
  it("passes only closed diagnostic requests and validated projections through the named channel", async () => {
    const { ipcRenderer, bridge } = await load();
    const read = bridge.diagnostics.readPage;
    const token = "a".repeat(64);
    for (const invalid of [
      null,
      {},
      { slot: -1 },
      { slot: 5 },
      { slot: "0" },
      { slot: 0.5 },
      { slot: 1, path: "/synthetic/private" },
      { slot: 1, continuation: undefined },
      { slot: 1, continuation: { token, offset: 0, extra: true } },
      new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("synthetic refusal");
          },
        },
      ),
    ])
      expect(await read(invalid as never)).toEqual({ status: "invalid_request" });
    expect(ipcRenderer.invoke).not.toHaveBeenCalled();
    const request = { slot: 1, continuation: { token, offset: 123 } };
    const result = {
      status: "ready",
      entries: [
        { time: "2026-01-01T00:00:00.000Z", severity: "INFO", event: "ohtia.application.started" },
      ],
      invalid: 1,
      unsupported: 0,
    };
    ipcRenderer.invoke.mockResolvedValueOnce(result as never);
    expect(await read(request)).toEqual(result);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(desktopChannels.diagnosticsRead, request);
    ipcRenderer.invoke.mockResolvedValueOnce({ ...result, path: "/synthetic/private" } as never);
    expect(await read({ slot: 0 })).toEqual({ status: "unavailable" });
    ipcRenderer.invoke.mockRejectedValueOnce(new Error("synthetic private failure"));
    expect(await read({ slot: 0 })).toEqual({ status: "unavailable" });
  });
  it("validates diagnostic deletion and treats lost replies as uncertain without retrying", async () => {
    const { ipcRenderer, bridge } = await load();
    const remove = bridge.diagnostics.deleteLogs;
    for (const invalid of [
      null,
      { confirmed: false },
      { confirmed: 1 },
      { confirmed: true, slot: 0 },
      new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("synthetic refusal");
          },
        },
      ),
    ])
      expect(await remove(invalid as never)).toEqual({ status: "invalid_request" });
    expect(ipcRenderer.invoke).not.toHaveBeenCalled();
    const request = { confirmed: true } as const;
    for (const valid of [
      { status: "ready", deleted: 5 },
      { status: "ready", deleted: 0 },
      { status: "incomplete", deleted: 2 },
      { status: "busy" },
      { status: "invalid_request" },
      { status: "unavailable" },
      { status: "uncertain" },
    ]) {
      ipcRenderer.invoke.mockResolvedValueOnce(valid as never);
      expect(await remove(request)).toEqual(valid);
      expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(
        desktopChannels.diagnosticsDelete,
        request,
      );
    }
    for (const invalid of [
      null,
      { status: "ready" },
      { status: "ready", deleted: -1 },
      { status: "ready", deleted: 1.5 },
      { status: "ready", deleted: 6 },
      { status: "incomplete", deleted: 0 },
      { status: "ready", deleted: 1, path: "/synthetic/private" },
      { status: "busy", deleted: 1 },
      { status: "ok" },
      new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("synthetic refusal");
          },
        },
      ),
    ]) {
      ipcRenderer.invoke.mockResolvedValueOnce(invalid as never);
      expect(await remove(request)).toEqual({ status: "uncertain" });
    }
    ipcRenderer.invoke.mockRejectedValueOnce(new Error("synthetic failure"));
    expect(await remove(request)).toEqual({ status: "uncertain" });

    vi.useFakeTimers();
    ipcRenderer.invoke.mockClear();
    let reply!: (value: never) => void;
    ipcRenderer.invoke.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    const blocked = remove(request);
    await vi.advanceTimersByTimeAsync(portLimits.request_deadline_ms);
    expect(await blocked).toEqual({ status: "uncertain" });
    reply({ status: "ready", deleted: 1 } as never);
    expect(await blocked).toEqual({ status: "uncertain" });
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      desktopChannels.diagnosticsDelete,
      request,
    );
  });
  it("correlates model pages and agent preference receipts on the fixed desktop port", async () => {
    const { ipcRenderer, bridge } = await load();
    const port = bridge.foundation;
    const reference = "019a8000-0000-7000-8000-000000000204";
    const model = {
      id: "model-a",
      name: "Model A",
      effortSupport: "supported",
      effortLevels: [{ name: "high", supported: true }],
      defaultEffort: "high",
      maxOutput: 5000,
      origin: "catalog",
      retiring: false,
    } as const;
    const row = {
      target: "default",
      revision: 1,
      connection: "chatgpt",
      model: model.id,
      modelName: model.name,
      effort: null,
      inherit: false,
      source: "first_connection",
      seedPending: false,
    };
    const saved = {
      preferences: [row],
      lists: [
        {
          connection: "chatgpt",
          kind: "subscription",
          list_revision: 1,
          count: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
          current: true,
        },
      ],
    };
    const send = (operation: string, value: object) => {
      const [channel, text] = ipcRenderer.send.mock.calls.at(-1)!;
      expect(channel).toBe(desktopChannels.port);
      const request = JSON.parse(text);
      expect(request.operation).toBe(operation);
      ipcRenderer.emit(
        desktopChannels.reply,
        {},
        JSON.stringify({
          ...request,
          kind: "result",
          payload: { ok: true, value },
        }),
      );
      return request;
    };
    const read = port.listAgentPreferences();
    expect(send("agentPreference.list", saved).payload).toEqual({});
    expect(await read.result).toEqual({ ok: true, value: saved });
    const choice = {
      target: "default",
      expectedRevision: 0,
      connection: "chatgpt",
      model: model.id,
      effort: null,
      inherit: false,
      source: "first_connection",
    } as const;
    const write = port.replaceAgentPreference("first-model", choice);
    expect(send("agentPreference.replace", { resultId: reference })).toMatchObject({
      operationId: "first-model",
      payload: choice,
    });
    expect(await write.result).toEqual({ ok: true, value: { resultId: reference } });
    const checked = port.listAgentPreferences("first-model");
    expect(send("agentPreference.list", { ...saved, receipt: "recorded" }).payload).toEqual({
      operationId: "first-model",
    });
    expect(await checked.result).toMatchObject({ ok: true, value: { receipt: "recorded" } });
    const uncorrelated = port.listAgentPreferences("first-model");
    send("agentPreference.list", saved);
    expect(await uncorrelated.result).toEqual(failure("invalid_service_result"));

    const observed = vi.fn();
    const stream = port.subscribeResearch({ projectId: null, conversationId: null }, observed);
    const request = JSON.parse(ipcRenderer.send.mock.calls.at(-1)![1]);
    send("research.subscribe", { subscriptionId: request.payload.subscriptionId });
    expect(await stream.ready).toMatchObject({ ok: true });
    for (const [index, payload] of [
      { kind: "agentPreferenceChanged", target: "default", revision: 1, source: "replace" },
      { kind: "providerModelsChanged", connection: "chatgpt", list_revision: 1 },
      { kind: "destinationChanged", connection: "chatgpt" },
    ].entries()) {
      ipcRenderer.emit(
        desktopChannels.reply,
        {},
        JSON.stringify({
          protocol: request.protocol,
          policy: request.policy,
          kind: "event",
          windowGeneration: request.windowGeneration,
          serviceGeneration: request.serviceGeneration,
          subscriptionId: request.payload.subscriptionId,
          sequence: index + 1,
          topic: "research",
          payload,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(observed).toHaveBeenLastCalledWith({ ok: true, value: payload });
    }
    stream.dispose();

    const input = { connection: "chatgpt", list_revision: 1, cursor: 0, count: 1 };
    const response = {
      connection: input.connection,
      list_revision: 1,
      models: [model],
      nextCursor: 1,
      hasMore: false,
    };
    const page = port.listProviderModels(input);
    expect(send("providerModel.list", response).payload).toEqual(input);
    expect(await page.result).toEqual({ ok: true, value: response });
    for (const invalid of [
      { ...response, connection: "anthropic" },
      { ...response, list_revision: 2 },
      { ...response, nextCursor: 3 },
      { ...response, models: [model, { ...model, id: "model-b" }], nextCursor: 2 },
      { ...response, models: [], nextCursor: 0, hasMore: true },
    ]) {
      const page = port.listProviderModels(input);
      send("providerModel.list", invalid);
      expect(await page.result).toEqual(failure("invalid_service_result"));
    }
  });
  it("exposes only named operations, forwards them on fixed channels and validates bootstrap snapshots", async () => {
    const h = await load();
    expect(h.error).toBeUndefined();
    expect(h.contextBridge.exposeInMainWorld).toHaveBeenCalledWith("ohtia", h.bridge);
    for (const [method, action] of [
      ["read", "read"],
      ["retryService", "retry_service"],
      ["newWindow", "new_window"],
      ["exit", "exit"],
      ["openStorage", "open_storage"],
    ] as const) {
      expect(await h.bridge.bootstrap[method]()).toMatchObject({ state: "pending_create" });
      expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(desktopChannels.bootstrap, action);
    }
    const verification = "19dfd574-ee10-4aef-935c-c66afbf0cb6a";
    await expect(h.bridge.bootstrap.restoreCheckpoint(verification)).resolves.toMatchObject({
      state: "pending_create",
    });
    expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      desktopChannels.bootstrap,
      "restore_checkpoint",
      verification,
    );
    await expect(h.bridge.bootstrap.restoreCheckpoint("/ohtia.db3")).rejects.toThrow(
      /verification/,
    );
    expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      desktopChannels.bootstrap,
      "restore_checkpoint",
      verification,
    );
    h.ipcRenderer.invoke.mockResolvedValueOnce({ injected: true } as never);
    await expect(h.bridge.bootstrap.read()).rejects.toThrow(/bootstrap response/);
    const calls = [
      h.bridge.foundation.readStatus(),
      h.bridge.foundation.readAppearance(),
      h.bridge.foundation.readAppearanceReceipt("operation-1"),
      h.bridge.foundation.replaceAppearance({
        operationId: "operation-2",
        expectedRevision: 0,
        value: "dark",
      }),
    ];
    expect(
      h.ipcRenderer.send.mock.calls.slice(0, 4).map(([, text]) => JSON.parse(text).operation),
    ).toEqual(["status.read", "appearance.read", "appearance.receipt", "appearance.replace"]);
    const localeCalls = [
      h.bridge.foundation.readLocale(),
      h.bridge.foundation.readLocaleReceipt("language-op"),
      h.bridge.foundation.replaceLocale({
        operationId: "language-op",
        expectedRevision: 0,
        value: "ko-KR",
      }),
    ];
    const language = h.bridge.foundation.subscribeLocale(() => {});
    const layout = {
      version: 1 as const,
      visible: { explorer: true, documents: true, chat: true },
      preferredWidths: { explorer: 256, documents: 656, chat: 360 },
    };
    calls.push(
      h.bridge.foundation.readLayout() as never,
      h.bridge.foundation.replaceLayout({
        operationId: "layout",
        expectedRevision: 0,
        value: layout,
      }) as never,
      h.bridge.foundation.readLayoutReceipt("layout") as never,
      h.bridge.foundation.claimLayoutFailureNotice() as never,
    );
    const conversationId = "019a8000-0000-7000-8000-000000000202";
    const proposalId = "019a8000-0000-7000-8000-000000000203";
    const handoffs = [
      h.bridge.foundation.acceptHandoff("accept-handoff", { proposalId, expectedOwnerRevision: 1 }),
      h.bridge.foundation.declineHandoff("decline-handoff", { proposalId }),
      h.bridge.foundation.returnHandoff("return-handoff", {
        conversationId,
        expectedOwnerRevision: 2,
        selection: "",
      }),
      h.bridge.foundation.listHandoffSelection({
        conversationId,
        expectedOwnerRevision: 2,
        after: 0,
      }),
    ];
    expect(
      h.ipcRenderer.send.mock.calls.slice(-4).map(([, text]) => JSON.parse(text).operation),
    ).toEqual(["handoff.accept", "handoff.decline", "handoff.return", "handoff.selection"]);
    const sent = h.ipcRenderer.send.mock.calls.slice(-4).map(([, text]) => JSON.parse(text));
    sent.forEach((request, index) =>
      h.ipcRenderer.emit(
        desktopChannels.reply,
        {},
        JSON.stringify({
          ...request,
          kind: "result",
          payload: {
            ok: true,
            value:
              index === 3
                ? {
                    priorReply: true,
                    messages: [
                      { position: 4, agentId: "josefa", prefix: "Reply", truncated: false },
                    ],
                    next: 4,
                  }
                : { resultId: proposalId },
          },
        }),
      ),
    );
    for (const handoff of handoffs) expect(await handoff.result).toMatchObject({ ok: true });
    const projectId = "019a8000-0000-7000-8000-000000000204";
    const replyInput = { projectId, taskId: proposalId };
    const replyDetails = h.bridge.foundation.readReplyDetails(replyInput);
    const [replyChannel, replyText] = h.ipcRenderer.send.mock.calls.at(-1)!;
    expect(replyChannel).toBe(desktopChannels.port);
    const replyRequest = JSON.parse(replyText);
    expect(replyRequest).toMatchObject({ operation: "reply.details", payload: replyInput });
    const replyFailure = failure("storage_failed");
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({ ...replyRequest, kind: "result", payload: replyFailure }),
    );
    expect(await replyDetails.result).toEqual(replyFailure);
    const subscription = h.bridge.foundation.subscribeStatus(() => {});
    const appearance = h.bridge.foundation.subscribeAppearance(() => {});
    calls[0].cancel();
    expect(await calls[0].result).toMatchObject({ ok: false, error: { code: "cancelled" } });
    subscription.dispose();
    appearance.dispose();
    language.dispose();
    await subscription.ready;
    await appearance.ready;
    h.ipcRenderer.emit(desktopChannels.ended, {}, "other-generation");
    h.ipcRenderer.emit(desktopChannels.ended, {}, "service-1");
    expect(await calls[1].result).toMatchObject({ ok: false, error: { code: "disposed" } });
    expect(await localeCalls[2].result).toMatchObject({ error: { code: "uncertain" } });
    expect(await calls[3].result).toMatchObject({ ok: false, error: { code: "uncertain" } });
    h.ipcRenderer.sendSync.mockReturnValue({
      serviceGeneration: "service-2",
      windowGeneration: "window-2",
    });
    h.ipcRenderer.emit(desktopChannels.reconnect);
    const fresh = h.bridge.foundation.readStatus();
    expect(JSON.parse(h.ipcRenderer.send.mock.calls.at(-1)![1]).serviceGeneration).toBe(
      "service-2",
    );
    const location = h.bridge.foundation.readManagedStoreLocation();
    const [locationChannel, locationText] = h.ipcRenderer.send.mock.calls.at(-1)!;
    expect(locationChannel).toBe(desktopChannels.port);
    const locationRequest = JSON.parse(locationText);
    expect(locationRequest).toMatchObject({
      operation: "managedStore.readLocation",
      payload: {},
      serviceGeneration: "service-2",
    });
    const locationReply = {
      ok: true,
      value: { state: "unavailable", reason: "locator_unreadable" },
    };
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({ ...locationRequest, kind: "result", payload: locationReply }),
    );
    expect(await location.result).toEqual(locationReply);
    const planId = "019a8000-0000-7000-8000-000000000227";
    const planCalls = [
      h.bridge.foundation.readPlan({ planId }),
      h.bridge.foundation.listPlanEvents({ planId, afterSequence: 0 }),
      h.bridge.foundation.cancelPlan("plan-cancel", { planId }),
      h.bridge.foundation.acceptPlan("plan-accept", {
        planId,
        connections: { josefa: "openai", virgilio: "chatgpt" },
      }),
      h.bridge.foundation.declinePlan("plan-decline", { planId }),
    ];
    expect(
      h.ipcRenderer.send.mock.calls.slice(-5).map(([, text]) => JSON.parse(text).operation),
    ).toEqual(["plan.read", "planEvent.list", "plan.cancel", "plan.accept", "plan.decline"]);
    expect(JSON.parse(h.ipcRenderer.send.mock.calls.at(-2)![1]).payload).toEqual({
      planId,
      connections: { josefa: "openai", virgilio: "chatgpt" },
    });
    const planChanges = [
      h.bridge.foundation.readPlanChange({ conversationId, proposalId }),
      h.bridge.foundation.applyPlanChange("apply-change", { proposalId }),
      h.bridge.foundation.declinePlanChange("decline-change", { proposalId }),
    ];
    const changeRequests = h.ipcRenderer.send.mock.calls.slice(-3).map(([channel, text]) => {
      expect(channel).toBe(desktopChannels.port);
      return JSON.parse(text);
    });
    expect(changeRequests).toMatchObject([
      {
        operation: "planChange.read",
        operationId: expect.any(String),
        payload: { conversationId, proposalId },
      },
      { operation: "planChange.apply", operationId: "apply-change", payload: { proposalId } },
      { operation: "planChange.decline", operationId: "decline-change", payload: { proposalId } },
    ]);
    const undoMemory = h.bridge.foundation.undoMemory("memory-undo", { taskId: proposalId });
    const undoRequest = JSON.parse(h.ipcRenderer.send.mock.calls.at(-1)![1]);
    expect(undoRequest).toMatchObject({
      operation: "memory.undo",
      operationId: "memory-undo",
      payload: { taskId: proposalId },
    });
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({
        ...undoRequest,
        kind: "result",
        payload: { ok: true, value: { resultId: proposalId } },
      }),
    );
    await expect(undoMemory.result).resolves.toEqual({ ok: true, value: { resultId: proposalId } });

    const otherUndo = h.bridge.foundation.undoMemory("memory-undo-mismatch", {
      taskId: proposalId,
    });
    const otherUndoRequest = JSON.parse(h.ipcRenderer.send.mock.calls.at(-1)![1]);
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({
        ...otherUndoRequest,
        kind: "result",
        payload: { ok: true, value: { resultId: conversationId } },
      }),
    );
    await expect(otherUndo.result).resolves.toMatchObject({
      error: { code: "invalid_service_result" },
    });

    const entryId = "019a8000-0000-7000-8000-000000000235";
    const memory = [
      [
        "memory.add",
        h.bridge.foundation.addMemory("memory-add", {
          projectId: conversationId,
          kind: "note",
          text: "Memory",
        }),
        { resultId: entryId },
      ],
      [
        "memory.edit",
        h.bridge.foundation.editMemory("memory-edit", {
          entryId,
          expectedVersion: 1,
          kind: "note",
          text: "Edited",
        }),
        { resultId: entryId },
      ],
      [
        "memory.withdraw",
        h.bridge.foundation.withdrawMemory("memory-withdraw", { entryId, expectedVersion: 2 }),
        { resultId: entryId },
      ],
      [
        "memory.list",
        h.bridge.foundation.listMemory({ projectId: conversationId, after: null }),
        {
          projectId: conversationId,
          revision: 3,
          entries: [],
          next: null,
          bytes: 0,
          active: 0,
        },
      ],
      [
        "memory.history",
        h.bridge.foundation.readMemoryHistory({ projectId: conversationId, entryId, before: null }),
        {
          entryId,
          versions: [3, 2, 1].map((number) => ({
            number,
            kind: "note",
            text: "Memory",
            state: number === 3 ? "withdrawn" : "active",
            change: number === 3 ? "withdrawn" : number === 2 ? "edited" : "added",
            author: "researcher",
            date: "2026-11-21T09:00:00.000Z",
          })),
          next: null,
        },
      ],
    ] as const;
    const memoryWires = h.ipcRenderer.send.mock.calls.slice(-memory.length);
    for (const [index, [operation, memoryCall, value]] of memory.entries()) {
      const [channel, wire] = memoryWires[index]!;
      expect(channel).toBe(desktopChannels.port);
      const request = JSON.parse(wire);
      expect(request.operation).toBe(operation);
      h.ipcRenderer.emit(
        desktopChannels.reply,
        {},
        JSON.stringify({
          ...request,
          kind: "result",
          payload: { ok: true, value },
        }),
      );
      await expect(memoryCall.result).resolves.toEqual({ ok: true, value });
    }

    const retrySynthesis = h.bridge.foundation.tryAgainSynthesis("try-synthesis", {
      taskId: "019a8000-0000-7000-8000-000000000501",
    });
    const retryWire = h.ipcRenderer.send.mock.calls.at(-1);
    expect(retryWire?.[0]).toBe(desktopChannels.port);
    expect(JSON.parse(retryWire?.[1] as string)).toMatchObject({
      operation: "synthesis.tryAgain",
      operationId: "try-synthesis",
      payload: { taskId: "019a8000-0000-7000-8000-000000000501" },
    });
    h.window.dispatchEvent(new Event("unload"));
    expect(await retrySynthesis.result).toMatchObject({ ok: false, error: { code: "uncertain" } });
    for (const call of planCalls) expect(await call.result).toMatchObject({ ok: false });
    await expect(planChanges[0].result).resolves.toMatchObject({ error: { code: "disposed" } });
    for (const call of planChanges.slice(1))
      await expect(call.result).resolves.toMatchObject({ error: { code: "uncertain" } });
    expect(await fresh.result).toMatchObject({ ok: false, error: { code: "disposed" } });
    expect(h.ipcRenderer.listenerCount(desktopChannels.ended)).toBe(0);
    expect(h.ipcRenderer.listenerCount(desktopChannels.reconnect)).toBe(0);
    expect(h.ipcRenderer.listenerCount(desktopChannels.reply)).toBe(0);
  });
  it("times out a live request and removes the transport listener at unload", async () => {
    const h = await load();
    const call = h.bridge.foundation.readStatus();
    await vi.runAllTimersAsync();
    expect((await call.result).ok).toBe(false);
    h.window.dispatchEvent(new Event("unload"));
    expect(h.ipcRenderer.listenerCount(desktopChannels.reply)).toBe(0);
  });
});

it.each(["locale", "presentation"] as const)(
  "keeps %s owners observable after a seamless private service replacement",
  async (topic) => {
    const h = await load();
    const notices = vi.fn();
    let stream =
      topic === "locale"
        ? h.bridge.foundation.subscribeLocale(notices)
        : h.bridge.foundation.subscribePresentation(notices);
    h.ipcRenderer.emit(desktopChannels.ended, {}, "service-1");
    h.ipcRenderer.sendSync.mockReturnValue({
      serviceGeneration: "service-2",
      windowGeneration: "window-2",
    });
    h.ipcRenderer.emit(desktopChannels.reconnect);
    h.ipcRenderer.emit(desktopChannels.preferencesReady, {}, "service-1");
    expect(notices).not.toHaveBeenCalled();
    h.ipcRenderer.emit(desktopChannels.preferencesReady, {}, "service-2");
    expect(notices).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: "sequence_gap" }) }),
    );
    stream.dispose();
    const broken = () => {
      throw new Error("Consumer failed");
    };
    stream =
      topic === "locale"
        ? h.bridge.foundation.subscribeLocale(broken)
        : h.bridge.foundation.subscribePresentation(broken);
    h.ipcRenderer.emit(desktopChannels.preferencesReady, {}, "service-2");
    stream.dispose();
    const count = notices.mock.calls.length;
    h.window.dispatchEvent(new Event("unload"));
    h.ipcRenderer.emit(desktopChannels.preferencesReady, {}, "service-2");
    expect(notices).toHaveBeenCalledTimes(count);
    expect(h.ipcRenderer.listenerCount(desktopChannels.preferencesReady)).toBe(0);
  },
);

it("bounds logical locale owners across replacement and cleans every owner at unload", async () => {
  const h = await load();
  const streams = Array.from({ length: portLimits.subscriptions_per_window }, () =>
    h.bridge.foundation.subscribeLocale(() => {}),
  );
  const refused = h.bridge.foundation.subscribeLocale(() => {});
  expect(await refused.ready).toMatchObject({ error: { code: "busy" } });
  refused.dispose();
  h.window.dispatchEvent(new Event("unload"));
  for (const stream of streams) stream.dispose();
  expect(h.ipcRenderer.listenerCount(desktopChannels.preferencesReady)).toBe(0);
});
it("recovers the controller and named bridge when readiness overlaps a locale refresh", async () => {
  const h = await load();
  let value = "ko-KR";
  let revision = 9;
  let waitingForStorage = false;
  const pending: Request[] = [];
  const subscriptions: Extract<Request, { operation: "locale.subscribe" }>[] = [];
  const reply = (request: Request, payload: unknown) => {
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({ ...request, kind: "result", payload }),
    );
  };
  const snapshot = (request: Request) => ({
    serviceGeneration: request.serviceGeneration,
    record: { schemaVersion: 1, revision, value, source: revision ? "saved" : "default" },
    systemLocale: "en-US",
    effectiveLocale: value === "system" ? "en-US" : value,
  });
  const publish = (request: (typeof subscriptions)[number], sequence: number) => {
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({
        protocol: request.protocol,
        policy: request.policy,
        kind: "event",
        windowGeneration: request.windowGeneration,
        serviceGeneration: request.serviceGeneration,
        subscriptionId: request.payload.subscriptionId,
        sequence,
        topic: "locale",
        payload: snapshot(request),
      }),
    );
  };
  h.ipcRenderer.send.mockImplementation((_channel, text) => {
    const request = JSON.parse(text) as Envelope;
    if (request.kind !== "request") return;
    if (waitingForStorage) {
      pending.push(request);
      return;
    }
    if (request.operation === "locale.read") reply(request, { ok: true, value: snapshot(request) });
    if (request.operation === "locale.subscribe") {
      subscriptions.push(request);
      reply(request, { ok: true, value: request.payload });
      publish(request, 1);
    }
  });
  const applied = vi.fn();
  const controller = new LanguageController(h.bridge.foundation, applied, () => "operation");
  await controller.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.snapshot().current?.effectiveLocale).toBe("ko-KR");
  h.ipcRenderer.emit(desktopChannels.ended, {}, "service-1");
  h.ipcRenderer.sendSync.mockReturnValue({
    serviceGeneration: "service-2",
    windowGeneration: "window-2",
  });
  h.ipcRenderer.emit(desktopChannels.reconnect);
  value = "system";
  revision = 0;
  waitingForStorage = true;
  const opening = controller.refresh();
  expect(pending.map(({ operation }) => operation)).toEqual(["locale.subscribe", "locale.read"]);
  h.ipcRenderer.emit(desktopChannels.preferencesReady, {}, "service-2");
  waitingForStorage = false;
  for (const request of pending) reply(request, failure("service_unavailable"));
  await opening;
  await vi.advanceTimersByTimeAsync(0);
  expect(subscriptions.map(({ serviceGeneration }) => serviceGeneration)).toEqual([
    "service-1",
    "service-2",
  ]);
  expect(controller.snapshot().current).toMatchObject({
    serviceGeneration: "service-2",
    effectiveLocale: "en-US",
    record: { revision: 0 },
  });
  expect(controller.snapshot().readFailed).toBe(false);
  value = "es-AR";
  revision = 1;
  publish(subscriptions[1]!, 2);
  await vi.advanceTimersByTimeAsync(0);
  expect(applied).toHaveBeenLastCalledWith(snapshot(subscriptions[1]!));
  expect(
    h.ipcRenderer.send.mock.calls.some(
      ([, text]) => JSON.parse(text).operation === "locale.replace",
    ),
  ).toBe(false);
  controller.dispose();
  h.window.dispatchEvent(new Event("unload"));
});

it("guards a choice made after reconnect but before its replacement snapshot and binds subsequent uncertainty to the actual generation", async () => {
  const h = await load();
  const writes: { operationId: string; serviceGeneration: string }[] = [];
  h.ipcRenderer.send.mockImplementation((_channel, text) => {
    const request = JSON.parse(text);
    if (request.kind !== "request") return;
    let payload: unknown;
    if (request.operation === "locale.read")
      payload = {
        ok: true,
        value: {
          serviceGeneration: request.serviceGeneration,
          record: { schemaVersion: 1, revision: 0, value: "system", source: "default" },
          systemLocale: "en-US",
          effectiveLocale: "en-US",
        },
      };
    else if (request.operation === "locale.subscribe")
      payload = { ok: true, value: request.payload };
    else if (request.operation === "locale.replace") {
      writes.push(request);
      payload = failure("uncertain");
    } else if (request.operation === "locale.receipt")
      payload = { ok: true, value: { state: "not_found" } };
    else return;
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({ ...request, kind: "result", payload }),
    );
  });
  let identity = 0;
  const controller = new LanguageController(
    h.bridge.foundation,
    vi.fn(),
    () => "operation-" + ++identity,
  );
  await controller.refresh();
  const replace = (prior: string, next: string) => {
    h.ipcRenderer.emit(desktopChannels.ended, {}, prior);
    h.ipcRenderer.sendSync.mockReturnValue({
      serviceGeneration: next,
      windowGeneration: "window-1",
    });
    h.ipcRenderer.emit(desktopChannels.reconnect);
  };
  replace("service-1", "service-2");
  expect(controller.snapshot().current?.serviceGeneration).toBe("service-1");
  await controller.choose("ko-KR");
  expect(writes).toHaveLength(0);
  expect(controller.snapshot().current?.serviceGeneration).toBe("service-2");
  expect(controller.snapshot()).toMatchObject({ phase: "rejected", canChoose: false });
  await controller.choose("ko-KR");
  expect(writes).toMatchObject([{ operationId: "operation-2", serviceGeneration: "service-2" }]);
  expect(controller.snapshot()).toMatchObject({ phase: "uncertain", canChoose: false });
  await controller.refresh();
  await controller.retry();
  expect(writes).toHaveLength(1);
  expect(controller.snapshot().canChoose).toBe(false);
  replace("service-2", "service-3");
  h.ipcRenderer.emit(desktopChannels.preferencesReady, {}, "service-3");
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.snapshot().current?.serviceGeneration).toBe("service-3");
  expect(controller.snapshot().canChoose).toBe(true);
  expect(writes).toHaveLength(1);
  await controller.retry();
  expect(writes).toMatchObject([
    { operationId: "operation-2", serviceGeneration: "service-2" },
    { operationId: "operation-3", serviceGeneration: "service-3" },
  ]);
  expect(controller.snapshot()).toMatchObject({ phase: "uncertain", canChoose: false });
  controller.dispose();
  h.window.dispatchEvent(new Event("unload"));
});

it("exposes only sequenced, valid native motion and bounds and releases its listeners", async () => {
  const h = await load(undefined, { sequence: 2, value: "reduce" });
  expect(h.ipcRenderer.sendSync).toHaveBeenCalledWith(desktopChannels.systemMotion);
  expect(Object.keys(h.bridge.system).sort()).toEqual(["readMotion", "subscribeMotion"]);
  expect(h.bridge.system.readMotion()).toBe("reduce");
  const seen: string[] = [];
  const stop = h.bridge.system.subscribeMotion((value) => seen.push(value));
  for (const stale of [
    { sequence: 1, value: "no_preference" },
    { sequence: 2, value: "no_preference" },
    { sequence: 3, value: "maybe" },
    { sequence: 3, value: "no_preference", extra: true },
    { sequence: -1, value: "no_preference" },
    "reduce",
  ])
    h.ipcRenderer.emit(desktopChannels.systemMotion, {}, stale);
  expect(h.bridge.system.readMotion()).toBe("reduce");
  h.ipcRenderer.emit(desktopChannels.systemMotion, {}, { sequence: 4, value: "reduce" });
  expect(seen).toEqual([]);
  h.ipcRenderer.emit(desktopChannels.systemMotion, {}, { sequence: 5, value: "no_preference" });
  expect(h.bridge.system.readMotion()).toBe("no_preference");
  expect(seen).toEqual(["no_preference"]);
  stop();
  h.ipcRenderer.emit(desktopChannels.systemMotion, {}, { sequence: 6, value: "reduce" });
  expect(seen).toEqual(["no_preference"]);
  const failing = vi.fn(() => {
    throw new Error("renderer listener failure");
  });
  h.bridge.system.subscribeMotion(failing);
  h.ipcRenderer.emit(desktopChannels.systemMotion, {}, { sequence: 7, value: "unknown" });
  h.ipcRenderer.emit(desktopChannels.systemMotion, {}, { sequence: 8, value: "reduce" });
  expect(failing).toHaveBeenCalledOnce();
  expect(() => h.bridge.system.subscribeMotion("listener" as never)).toThrow(TypeError);
  for (let index = 0; index < portLimits.subscriptions_per_window; index++)
    h.bridge.system.subscribeMotion(() => {});
  expect(() => h.bridge.system.subscribeMotion(() => {})).toThrow(/limit/);
  h.window.dispatchEvent(new Event("unload"));
  expect(h.ipcRenderer.listenerCount(desktopChannels.systemMotion)).toBe(0);
});
it("delivers only sequenced, valid update states and releases its listeners", async () => {
  const h = await load();
  expect(Object.keys(h.bridge.update)).toEqual(["subscribeState"]);
  const before = h.ipcRenderer.send.mock.calls.length;
  void h.bridge.foundation.readUpdateCheck();
  void h.bridge.foundation.replaceUpdateCheck({
    operationId: "update-off",
    expectedRevision: 0,
    value: false,
  });
  void h.bridge.foundation.readUpdateCheckReceipt("update-off");
  void h.bridge.foundation.readUpdate();
  void h.bridge.foundation.checkForUpdate();
  expect(
    h.ipcRenderer.send.mock.calls.slice(before).map(([, text]) => JSON.parse(text).operation),
  ).toEqual([
    "updateCheck.read",
    "updateCheck.replace",
    "updateCheck.receipt",
    "update.read",
    "update.check",
  ]);
  const state = { installedVersion: "0.2.0", check: "checking", failure: null, available: null };
  const seen: unknown[] = [];
  const stop = h.bridge.update.subscribeState((value) => seen.push(value));
  h.ipcRenderer.emit(desktopChannels.updateState, {}, { sequence: 2, state });
  for (const stale of [
    { sequence: 2, state: { ...state, check: "idle" } },
    { sequence: 1, state: { ...state, check: "idle" } },
    { sequence: 3, state: { ...state, check: "failed" } },
    { sequence: 3, state, extra: true },
    {
      sequence: 3,
      state: { ...state, available: { version: "x", notes: [], notesTruncated: false } },
    },
    "checking",
  ])
    h.ipcRenderer.emit(desktopChannels.updateState, {}, stale);
  expect(seen).toEqual([{ sequence: 2, state }]);
  const checked = {
    ...state,
    check: "checked",
    available: { version: "0.3.0", notes: ["<b>Notes</b>"], notesTruncated: false },
  };
  h.ipcRenderer.emit(desktopChannels.updateState, {}, { sequence: 3, state: checked });
  expect(seen).toEqual([
    { sequence: 2, state },
    { sequence: 3, state: checked },
  ]);
  stop();
  h.ipcRenderer.emit(desktopChannels.updateState, {}, { sequence: 4, state });
  expect(seen).toHaveLength(2);
  const failing = vi.fn(() => {
    throw new Error("renderer listener failure");
  });
  h.bridge.update.subscribeState(failing);
  h.ipcRenderer.emit(desktopChannels.updateState, {}, { sequence: 5, state });
  h.ipcRenderer.emit(desktopChannels.updateState, {}, { sequence: 6, state });
  expect(failing).toHaveBeenCalledOnce();
  expect(() => h.bridge.update.subscribeState("listener" as never)).toThrow(TypeError);
  for (let index = 0; index < portLimits.subscriptions_per_window; index++)
    h.bridge.update.subscribeState(() => {});
  expect(() => h.bridge.update.subscribeState(() => {})).toThrow(/limit/);
  h.window.dispatchEvent(new Event("unload"));
  expect(h.ipcRenderer.listenerCount(desktopChannels.updateState)).toBe(0);
});
it("treats a refused or malformed initial motion read as unknown", async () => {
  for (const motion of [null, { sequence: 0, value: "reduce", extra: 1 }, { value: "reduce" }]) {
    const h = await load(undefined, motion);
    expect(h.error).toBeUndefined();
    expect(h.bridge.system.readMotion()).toBe("unknown");
  }
});
it("keeps named command bridge inputs/results bounded and strips native event authority", async () => {
  const h = await load();
  const context = { windowGeneration: "command-window", platform: "linux" };
  h.ipcRenderer.invoke.mockResolvedValueOnce(context as never);
  expect(await h.bridge.commands.context()).toEqual(context);
  h.ipcRenderer.invoke.mockResolvedValueOnce({ injected: true } as never);
  await expect(h.bridge.commands.context()).rejects.toThrow(/command context/);
  const native = vi.fn();
  const dispose = h.bridge.commands.onIntent(native);
  const intent = {
    windowGeneration: context.windowGeneration,
    source: "native",
    sequence: 1,
    command: "help.open",
  };
  h.ipcRenderer.emit(desktopChannels.commandIntent, { secret: "not exposed" }, intent);
  expect(native).toHaveBeenCalledWith(intent);
  h.ipcRenderer.emit(desktopChannels.commandIntent, {}, { ...intent, source: "renderer" });
  h.ipcRenderer.emit(desktopChannels.commandIntent, {}, { ...intent, windowGeneration: "old" });
  h.ipcRenderer.emit(desktopChannels.commandIntent, {}, { ...intent, sequence: 0 });
  expect(native).toHaveBeenCalledOnce();
  dispose();
  h.bridge.commands.onIntent(() => {
    throw new Error("disposed consumer");
  });
  h.ipcRenderer.emit(desktopChannels.commandIntent, {}, intent);
  h.ipcRenderer.emit(desktopChannels.commandIntent, {}, intent);
  const count = h.ipcRenderer.invoke.mock.calls.length;
  expect(await h.bridge.commands.perform("research.confirm" as never)).toBe(false);
  expect(await h.bridge.commands.openLink("https://example.invalid" as never)).toBe(false);
  for (const component of ["", "x".repeat(65537), 42, null])
    expect(await h.bridge.commands.openNoticeLink(component as never)).toBe(false);
  expect(await h.bridge.commands.copyVersionInformation("xx-XX" as never)).toBe(false);
  expect(await h.bridge.commands.publish({} as never)).toBe(false);
  expect(h.ipcRenderer.invoke).toHaveBeenCalledTimes(count);
  const { CommandController } = await import("../packages/renderer/src/command-controller.js");
  const registry = new CommandController(context as never, "en-US");
  h.ipcRenderer.invoke.mockResolvedValue(true as never);
  expect(await h.bridge.commands.publish(registry.snapshot())).toBe(true);
  expect(await h.bridge.commands.perform("edit.copy")).toBe(true);
  expect(await h.bridge.commands.copyVersionInformation("ko-KR")).toBe(true);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "copy_version",
    "ko-KR",
  );
  expect(await h.bridge.commands.openLink("repository")).toBe(true);
  expect(await h.bridge.commands.openLink("chatgptUsage")).toBe(true);
  expect(await h.bridge.commands.openNoticeLink("React")).toBe(true);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "open_notice_link",
    "React",
  );
  expect(await h.bridge.commands.openUpdateRoute()).toBe(true);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "open_update_route",
    undefined,
  );
  h.ipcRenderer.invoke.mockResolvedValueOnce("software_centre" as never);
  expect(await h.bridge.commands.updateRoute()).toBe("software_centre");
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "update_route",
    undefined,
  );
  h.ipcRenderer.invoke.mockResolvedValueOnce("https://example.invalid" as never);
  await expect(h.bridge.commands.updateRoute()).rejects.toThrow(/update route/);
  h.ipcRenderer.invoke.mockResolvedValueOnce({} as never);
  await expect(h.bridge.commands.about()).rejects.toThrow(/About information/);
  const about = {
    product: "Ohtia",
    version: "0.0.0",
    build: "sha256:synthetic",
    platform: "linux",
    architecture: "x86-64",
    copyright: "Synthetic copyright",
    license: "MIT",
    notices: [],
  };
  h.ipcRenderer.invoke.mockResolvedValueOnce(about as never);
  expect(await h.bridge.commands.about()).toEqual(about);
  const owners = Array.from({ length: portLimits.subscriptions_per_window }, () =>
    h.bridge.commands.onIntent(() => {}),
  );
  expect(() => h.bridge.commands.onIntent(() => {})).toThrow(/listener limit/);
  owners.forEach((dispose) => dispose());
  h.window.dispatchEvent(new Event("unload"));
  expect(h.ipcRenderer.listenerCount(desktopChannels.commandIntent)).toBe(0);
});

it("validates the native window request lease and closed results before crossing preload", async () => {
  const h = await load();
  h.ipcRenderer.invoke.mockResolvedValueOnce({
    windowGeneration: "lease-1",
    platform: "linux",
  } as never);
  await h.bridge.commands.context();
  const request = {
    intent: {
      windowGeneration: "lease-1",
      source: "renderer" as const,
      sequence: 1,
      command: "window.new" as const,
    },
  };
  h.ipcRenderer.invoke.mockResolvedValueOnce({
    status: "unavailable",
    reason: "window_limit",
  } as never);
  expect(await h.bridge.commands.windowAction(request)).toEqual({
    status: "unavailable",
    reason: "window_limit",
  });
  h.ipcRenderer.invoke.mockResolvedValueOnce({ status: "completed", menuDismissed: true } as never);
  expect(
    await h.bridge.commands.windowAction({
      ...request,
      intent: { ...request.intent, command: "menu.open" },
      anchor: { x: 0, y: 48 },
      input: "keyboard",
    }),
  ).toEqual({ status: "completed", menuDismissed: true });
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    expect.any(String),
    "window_action",
    expect.objectContaining({ anchor: { x: 0, y: 48 }, input: "keyboard" }),
  );
  h.ipcRenderer.invoke.mockResolvedValueOnce({
    status: "completed",
    menuDismissed: "private",
  } as never);
  expect(await h.bridge.commands.windowAction(request)).toEqual({ status: "failed" });
  h.ipcRenderer.invoke.mockResolvedValueOnce({ status: "completed", private: true } as never);
  expect(await h.bridge.commands.windowAction(request)).toEqual({ status: "failed" });
  for (const status of [["failed"], ["completed"], ["revoked"]]) {
    h.ipcRenderer.invoke.mockResolvedValueOnce({ status } as never);
    expect(await h.bridge.commands.windowAction(request)).toEqual({ status: "failed" });
  }
  const count = h.ipcRenderer.invoke.mock.calls.length;
  expect(
    await h.bridge.commands.windowAction({
      intent: { ...request.intent, windowGeneration: "old" },
    }),
  ).toEqual({ status: "stale_context" });
  expect(
    await h.bridge.commands.windowAction({ ...request, anchor: { x: 1, y: 1 } } as never),
  ).toEqual({ status: "stale_context" });
  expect(
    await h.bridge.commands.windowAction({
      intent: { ...request.intent, command: "menu.open" },
      anchor: { x: 0, y: 48 },
    }),
  ).toEqual({ status: "stale_context" });
  expect(h.ipcRenderer.invoke).toHaveBeenCalledTimes(count);
});

it("exposes the named presentation methods and preserves mutation uncertainty across service cessation", async () => {
  const h = await load();
  const quote = { operationId: "quote-length", expectedRevision: 0, value: 0 };
  expect(
    await h.bridge.foundation.replaceSourceQuote({ ...quote, value: -1 }).result,
  ).toMatchObject({
    error: { code: "invalid_message" },
  });
  expect(await h.bridge.foundation.replaceSourceQuote(quote, "old-service").result).toMatchObject({
    error: { code: "service_unavailable" },
  });
  expect(h.ipcRenderer.send).not.toHaveBeenCalled();
  const calls = [
    h.bridge.foundation.readPresentation(),
    h.bridge.foundation.replaceCharacter({
      operationId: "character",
      expectedRevision: 0,
      value: "hidden",
    }),
    h.bridge.foundation.readCharacterReceipt("character"),
    h.bridge.foundation.replaceZoom({ operationId: "zoom", expectedRevision: 0, value: 125 }),
    h.bridge.foundation.adjustZoom("relative", "increase"),
    h.bridge.foundation.readZoomReceipt("zoom"),
    h.bridge.foundation.applyZoom(),
    h.bridge.foundation.replaceSourceQuote(quote),
    h.bridge.foundation.readSourceQuoteReceipt("quote-length"),
    h.bridge.foundation.replaceEntryText({
      operationId: "entry-length",
      expectedRevision: 0,
      value: 0,
    }),
    h.bridge.foundation.readEntryTextReceipt("entry-length"),
  ];
  expect(h.ipcRenderer.send.mock.calls.map(([, text]) => JSON.parse(text).operation)).toEqual([
    "presentation.read",
    "character.replace",
    "character.receipt",
    "zoom.replace",
    "zoom.adjust",
    "zoom.receipt",
    "zoom.apply",
    "sourceQuote.replace",
    "sourceQuote.receipt",
    "entryText.replace",
    "entryText.receipt",
  ]);
  h.ipcRenderer.emit(desktopChannels.ended, {}, "service-1");
  for (const [index, call] of calls.entries())
    expect(await call.result).toMatchObject({
      error: { code: [1, 3, 4, 7, 9].includes(index) ? "uncertain" : "disposed" },
    });
  h.window.dispatchEvent(new Event("unload"));
  expect(h.ipcRenderer.listenerCount(desktopChannels.reply)).toBe(0);
});

it("exposes connection calls and revokes bounded logical subscriptions on reconnect and unload", async () => {
  const h = await load();
  const snapshot = {
    connection: "fake",
    state: "disconnected",
    reason: null,
    probing: false,
    probe_id: null,
    model_list_revision: null,
    model_count: 0,
    display_name: "Fake",
    account_email: null,
    last_account_email: null,
  };
  h.ipcRenderer.send.mockImplementation((_channel: string, text: string) => {
    const request = JSON.parse(text);
    if (request.kind !== "request") return;
    const value =
      request.operation === "connection.subscribe"
        ? { subscriptionId: request.payload.subscriptionId }
        : request.operation === "connection.listModels"
          ? {
              connection: "fake",
              model_list_revision: 1,
              models: [],
              nextCursor: 0,
              hasMore: false,
            }
          : {
              ...snapshot,
              connection: request.payload.connection,
              ...(request.operation === "connection.replaceKey"
                ? {
                    state: "connected",
                    checking_key: true,
                    connected_at: "2026-11-22T12:00:00.000Z",
                  }
                : {}),
            };
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({ ...request, kind: "result", payload: { ok: true, value } }),
    );
  });
  for (const call of [
    h.bridge.foundation.readConnection("fake"),
    h.bridge.foundation.connectConnection("fake"),
    h.bridge.foundation.replaceConnectionKey("anthropic_api_key", "synthetic-replacement"),
    h.bridge.foundation.cancelConnectionSignIn("openrouter"),
    h.bridge.foundation.disconnectConnection("fake"),
    h.bridge.foundation.probeConnection("fake"),
    h.bridge.foundation.listConnectionModels({
      connection: "fake",
      model_list_revision: 1,
      cursor: 0,
      count: 128,
    }),
  ])
    expect((await call.result).ok).toBe(true);
  expect(
    h.ipcRenderer.send.mock.calls.map(([, text]: [string, string]) => JSON.parse(text)),
  ).toContainEqual(
    expect.objectContaining({
      operation: "connection.replaceKey",
      payload: { connection: "anthropic_api_key", key: "synthetic-replacement" },
    }),
  );
  expect(
    h.ipcRenderer.send.mock.calls.map(([, text]: [string, string]) => JSON.parse(text)),
  ).toContainEqual(
    expect.objectContaining({
      operation: "connection.cancelSignIn",
      payload: { connection: "openrouter" },
    }),
  );
  const listener = vi.fn();
  const first = h.bridge.foundation.subscribeConnection("fake", listener);
  expect((await first.ready).ok).toBe(true);
  first.dispose();
  const subscriptions = Array.from({ length: portLimits.subscriptions_per_window }, (_, n) =>
    h.bridge.foundation.subscribeConnection(
      "fake",
      n === 0
        ? listener
        : () => {
            throw new Error("consumer-error");
          },
    ),
  );
  for (const subscription of subscriptions) expect((await subscription.ready).ok).toBe(true);
  expect(await h.bridge.foundation.subscribeConnection("fake", listener).ready).toMatchObject({
    error: { code: "busy" },
  });
  h.ipcRenderer.emit(desktopChannels.reconnect, {});
  expect(listener).toHaveBeenCalledWith(failure("sequence_gap"));
  const current = h.bridge.foundation.subscribeConnection("fake", listener);
  expect((await current.ready).ok).toBe(true);
  h.window.dispatchEvent(new Event("unload"));
  expect(h.ipcRenderer.listenerCount(desktopChannels.reply)).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("reclaims connection capacity after rejected openings, sequence gaps and consumer failures", async () => {
  const h = await load();
  let reject = true;
  let wrongAcknowledgement = false;
  let request: any;
  const snapshot = {
    connection: "fake",
    state: "disconnected",
    reason: null,
    probing: false,
    probe_id: null,
    model_list_revision: null,
    model_count: 0,
    display_name: "Fake",
    account_email: null,
    last_account_email: null,
    kind: "state",
  };
  h.ipcRenderer.send.mockImplementation((_channel: string, text: string) => {
    const value = JSON.parse(text);
    if (value.kind !== "request") return;
    request = value;
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({
        ...request,
        kind: "result",
        payload: reject
          ? failure("service_unavailable")
          : {
              ok: true,
              value: {
                subscriptionId: wrongAcknowledgement ? "wrong" : request.payload.subscriptionId,
              },
            },
      }),
    );
  });
  const listener = vi.fn();
  for (let n = 0; n < 5; n++)
    expect(await h.bridge.foundation.subscribeConnection("fake", listener).ready).toMatchObject({
      error: { code: "service_unavailable" },
    });
  reject = false;
  for (let n = 0; n < 5; n++) {
    expect((await h.bridge.foundation.subscribeConnection("fake", listener).ready).ok).toBe(true);
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({
        protocol: 1,
        policy: request.policy,
        kind: "event",
        windowGeneration: request.windowGeneration,
        serviceGeneration: request.serviceGeneration,
        subscriptionId: request.payload.subscriptionId,
        sequence: 2,
        topic: "connection",
        payload: snapshot,
      }),
    );
  }
  expect(listener).toHaveBeenCalledWith(failure("sequence_gap"));
  for (let n = 0; n < 5; n++) {
    expect(
      (
        await h.bridge.foundation.subscribeConnection("fake", () => {
          throw new Error("consumer-error");
        }).ready
      ).ok,
    ).toBe(true);
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({
        protocol: 1,
        policy: request.policy,
        kind: "event",
        windowGeneration: request.windowGeneration,
        serviceGeneration: request.serviceGeneration,
        subscriptionId: request.payload.subscriptionId,
        sequence: 1,
        topic: "connection",
        payload: snapshot,
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
  }
  wrongAcknowledgement = true;
  expect(await h.bridge.foundation.subscribeConnection("fake", listener).ready).toMatchObject({
    error: { code: "invalid_service_result" },
  });
  wrongAcknowledgement = false;
  expect((await h.bridge.foundation.subscribeConnection("fake", listener).ready).ok).toBe(true);
  h.window.dispatchEvent(new Event("unload"));
  expect(vi.getTimerCount()).toBe(0);
});

it("exposes only validated exit state and fixed choices on the command bridge", async () => {
  const h = await load();
  h.ipcRenderer.invoke.mockResolvedValue(null);
  expect(await h.bridge.commands.readExitState()).toBeNull();
  const state = { operationId: "exit-1", running: 2, phase: "waiting", failed: false };
  h.ipcRenderer.invoke.mockResolvedValue(state);
  expect(await h.bridge.commands.readExitState()).toEqual(state);
  h.ipcRenderer.invoke.mockResolvedValue({ ...state, content: "private" });
  await expect(h.bridge.commands.readExitState()).rejects.toThrow("Invalid exit state");
  const listener = vi.fn();
  const off = h.bridge.commands.onExitState(listener);
  h.ipcRenderer.emit(desktopChannels.exitState, {}, { ...state, running: -1 });
  expect(listener).not.toHaveBeenCalled();
  h.ipcRenderer.emit(desktopChannels.exitState, {}, state);
  expect(listener).toHaveBeenLastCalledWith(state);
  h.ipcRenderer.emit(desktopChannels.exitState, {}, null);
  expect(listener).toHaveBeenLastCalledWith(null);
  off();
  h.ipcRenderer.invoke.mockResolvedValue(true);
  expect(await h.bridge.commands.chooseExit("exit-1", "cancel")).toBe(true);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(desktopChannels.commands, "exit_choice", {
    operationId: "exit-1",
    choice: "cancel",
  });
  expect(await h.bridge.commands.chooseExit("bad space", "cancel")).toBe(false);
});

it("carries persisted research through the sandbox entry and revokes scoped streams on reconnect", async () => {
  const h = await load();
  vi.useRealTimers();
  const { storageFixture } = await import("./fixtures/storage.js");
  const { createStatusService } = await import("../packages/utility/src/status-service.js");
  const { encodeProfileContent, splitText } = await import("../packages/contracts/src/index.js");
  const { digest } = await import("../packages/utility/src/research-text.js");
  const fixture = storageFixture();
  await fixture.store.open();
  let holdScopedReplies = false;
  const heldScopedReplies = new Map<string, string>();
  const service = createStatusService(
    "service-1",
    "en-US",
    (text) => {
      if (holdScopedReplies) {
        const reply = decodeText(text);
        if (
          reply.ok &&
          reply.value.kind === "result" &&
          (reply.value.operation === "stage.transition" ||
            reply.value.operation === "stage.complete" ||
            reply.value.operation === "manuscript.save" ||
            reply.value.operation === "focus.select")
        ) {
          heldScopedReplies.set(reply.value.operation, text);
          return;
        }
      }
      h.ipcRenderer.emit(desktopChannels.reply, {}, text);
    },
    fixture.store,
    undefined,
    "development",
  );
  service.activate("en-US");
  h.ipcRenderer.send.mockImplementation((channel: string, text: string) => {
    if (channel === desktopChannels.port) service.receive(text);
  });
  const port = h.bridge.foundation;
  const expectValue = async <T>(call: {
    result: Promise<import("../packages/contracts/src/index.js").Outcome<T>>;
  }): Promise<T> => {
    const result = await call.result;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.code);
    return result.value;
  };
  try {
    const project = await expectValue(port.createProject("entry-create"));
    const projectId = project.resultId;
    expect(await expectValue(port.openProject("entry-open", { projectId }))).toEqual({
      resultId: projectId,
    });
    expect(await expectValue(port.openProject("entry-open", { projectId }))).toEqual({
      resultId: projectId,
    });
    expect((await expectValue(port.listProjects({ cursor: null, count: 40 }))).items[0]?.id).toBe(
      projectId,
    );
    const initialAttention = { items: [], next: null, hasMore: false, revision: 1 };
    expect(await expectValue(port.listProjectAttention({ cursor: null, count: 40 }))).toEqual(
      initialAttention,
    );
    await expectValue(
      port.confirmProjectSetup("entry-confirm", {
        proposalId: await proposeSetup(fixture.store, fixture.raw, projectId),
      }),
    );
    const stageListener = vi.fn();
    const projectScope = port.subscribeResearch({ projectId, conversationId: null }, stageListener);
    const { subscriptionId } = await expectValue({ result: projectScope.ready });
    const profileScope = { projectId, subscriptionId };
    const onboarding = {
      ...profileScope,
      conversationId: projectId,
      question: "What should I do next?",
      selection: { fields: [], includeReview: false, includeFocus: false },
    };
    expect(await port.previewOnboarding(onboarding).result).toEqual(failure("unauthorized"));
    expect(
      await port.confirmOnboarding("entry-guidance", {
        ...onboarding,
        previewHash: "f".repeat(64),
      }).result,
    ).toEqual(failure("unauthorized"));
    const operationId = "entry-profile-save";
    const patch = encodeProfileContent({
      schemaVersion: 2,
      fields: { topic: { state: "unknown" } },
    });
    expect(
      await expectValue(
        port.stageThesisProfilePart("entry-profile-staging", {
          ...profileScope,
          index: 1,
          count: 2,
          bytes: 4097,
          sha256: digest("a".repeat(4097)),
          text: "a".repeat(4096),
        }),
      ),
    ).toEqual({ accepted: true });
    const input = { ...profileScope, expectedRevision: 0, patch };
    const savedProfile = await expectValue(port.saveThesisProfile(operationId, input));
    const readProfile = { ...profileScope, revisionId: savedProfile.resultId };
    expect(await expectValue(port.readThesisProfile(readProfile))).toMatchObject({
      projectId,
      profile: { content: patch },
    });
    expect(
      await expectValue(port.readThesisProfilePart({ ...readProfile, index: 1 })),
    ).toMatchObject({
      revisionId: savedProfile.resultId,
      text: patch,
    });
    expect(
      await expectValue(port.readThesisProfileReceipt({ ...input, operationId })),
    ).toMatchObject({
      projectId,
      receipt: savedProfile,
    });
    const reviewOperationId = "entry-profile-review";
    const reviewInput = {
      ...profileScope,
      intent: {
        profileRevisionId: savedProfile.resultId,
        expectedReviewId: null,
        locale: "en-US",
        decision: "confirmed",
        remainingConditions: ["Check the requirements."],
      },
    } as const;
    const review = await expectValue(port.recordProfileReview(reviewOperationId, reviewInput));
    expect(review.profileReview).toMatchObject({
      projectId,
      reviewId: review.resultId,
      profileRevisionId: savedProfile.resultId,
      decision: "confirmed",
      remainingConditions: ["Check the requirements."],
      actor: "researcher",
    });
    expect(
      await expectValue(port.readProfileReview({ ...profileScope, reviewId: null })),
    ).toMatchObject({
      projectId,
      currentProfileRevisionId: savedProfile.resultId,
      review: review.profileReview,
    });
    expect(
      await expectValue(
        port.readProfileReviewReceipt({ ...reviewInput, operationId: reviewOperationId }),
      ),
    ).toMatchObject({ projectId, receipt: review });
    const focusOperation = "entry-focus-choice";
    const focusInput = {
      ...profileScope,
      intent: {
        expectedRevision: 0,
        action: "take_notes",
        inputs: { profileRevisionId: savedProfile.resultId, stage: null },
        suggestion: null,
      },
    } as const;
    expect(
      await expectValue(port.readResearchFocus({ ...profileScope, revision: null })),
    ).toMatchObject({ focus: null, currentProfileRevisionId: savedProfile.resultId });
    holdScopedReplies = true;
    const savingFocus = port.selectResearchFocus(focusOperation, focusInput);
    await service.drain();
    holdScopedReplies = false;
    const focusReply = decodeText(heldScopedReplies.get("focus.select") ?? "");
    heldScopedReplies.delete("focus.select");
    if (
      !focusReply.ok ||
      focusReply.value.kind !== "result" ||
      !focusReply.value.payload.ok ||
      !isFocusWrite(focusReply.value.payload.value)
    )
      throw new Error("Expected a focus confirmation.");
    const writtenFocus = focusReply.value.payload.value;
    const wrongFocus = encodeEnvelope({
      ...focusReply.value,
      payload: {
        ok: true,
        value: { ...writtenFocus, focus: { ...writtenFocus.focus, action: "write_manuscript" } },
      },
    });
    if (!wrongFocus.ok) throw new Error("Expected a well-formed mismatched confirmation.");
    h.ipcRenderer.emit(desktopChannels.reply, {}, wrongFocus.value);
    expect(await savingFocus.result).toEqual(failure("uncertain"));
    expect(
      await expectValue(port.readFocusReceipt({ ...focusInput, operationId: focusOperation })),
    ).toMatchObject({ receipt: writtenFocus });
    expect(
      await expectValue(port.readResearchFocus({ ...profileScope, revision: null })),
    ).toMatchObject({ focus: writtenFocus.focus });
    const manuscript = await expectValue(
      port.createManuscript("entry-create-draft", { ...profileScope, title: "Manuscript label" }),
    );
    const draftId = manuscript.manuscriptChange.revision.draftId;
    const reference = { ...profileScope, draftId };
    const firstRevision = await expectValue(
      port.readManuscript({ ...reference, revisionId: manuscript.resultId }),
    );
    expect(firstRevision.revision).toMatchObject({ language: "en", saveReason: "initial" });
    if (typeof firstRevision.markdown !== "string") throw new Error("Expected an inline header.");
    const markdown = firstRevision.markdown + "\n# Independent heading {#sec_preload}\n";
    const entrySave = {
      ...reference,
      markdown,
      expectedRevisionId: manuscript.resultId,
      saveReason: "manual",
    } as const;
    const savedDraft = await expectValue(port.saveManuscript("entry-save-draft", entrySave));
    expect(await expectValue(port.listManuscripts({ ...profileScope, after: null }))).toMatchObject(
      {
        manuscripts: [
          { draftId, title: "Manuscript label", currentRevisionId: savedDraft.resultId },
        ],
      },
    );
    expect(
      await expectValue(
        port.readManuscriptPart({
          ...reference,
          revisionId: savedDraft.resultId,
          index: 1,
        }),
      ),
    ).toMatchObject({ text: markdown });
    expect(
      await expectValue(
        port.readManuscriptReceipt({
          ...profileScope,
          operationId: "entry-save-draft",
          intent: {
            kind: "save",
            draftId,
            expectedRevisionId: manuscript.resultId,
            saveReason: "manual",
            contentSha256: digest(markdown),
          },
        }),
      ),
    ).toMatchObject({ receipt: savedDraft });
    expect(
      await expectValue(
        port.stageManuscriptPart("entry-draft-part", {
          ...profileScope,
          index: 1,
          count: 2,
          bytes: 4097,
          sha256: digest("x".repeat(4097)),
          text: "x".repeat(4096),
        }),
      ),
    ).toEqual({ accepted: true });
    const note = await expectValue(
      port.createPrivateNote("entry-create-note", {
        ...profileScope,
        title: "Preload note",
        body: "Before any corpus.",
        reference: null,
      }),
    );
    const noteId = note.privateNoteChange.revision.noteId;
    const noteSave = {
      ...profileScope,
      noteId,
      expectedSequence: 1,
      title: "Preload note",
      body: "Edited once.",
      reference: null,
    };
    const savedNote = await expectValue(port.savePrivateNote("entry-save-note", noteSave));
    expect(
      await expectValue(port.listPrivateNotes({ ...profileScope, cursor: null, count: 10 })),
    ).toMatchObject({ notes: [{ noteId, sequence: 2 }], hasMore: false });
    expect(
      await expectValue(port.readPrivateNote({ ...profileScope, noteId, revisionId: null })),
    ).toMatchObject({ body: "Edited once.", revision: { revisionId: savedNote.resultId } });
    expect(
      await expectValue(
        port.readPrivateNotePart({
          ...profileScope,
          noteId,
          revisionId: savedNote.resultId,
          index: 1,
        }),
      ),
    ).toMatchObject({ text: "Edited once." });
    expect(
      await expectValue(
        port.readPrivateNoteReceipt({
          ...profileScope,
          operationId: "entry-save-note",
          intent: {
            kind: "save",
            noteId,
            expectedSequence: 1,
            title: "Preload note",
            bodySha256: digest("Edited once."),
            reference: null,
          },
        }),
      ),
    ).toMatchObject({ receipt: savedNote });
    expect(
      await expectValue(
        port.stagePrivateNotePart("entry-note-part", {
          ...profileScope,
          index: 1,
          count: 2,
          bytes: 4097,
          sha256: digest("n".repeat(4097)),
          text: "n".repeat(4096),
        }),
      ),
    ).toEqual({ accepted: true });
    const stageScope = { ...profileScope, stageId: "onboarding" } as const;
    const stageInput = {
      ...stageScope,
      expectedRevision: 0,
      decision: {
        profileRevisionId: savedProfile.resultId,
        reason: "Confirmed entry with partial context.",
        transition: { kind: "enter" },
        artifacts: [],
        remainingConditions: ["Check requirements."],
      },
    } as const;
    expect(await expectValue(port.readResearchStage(stageScope))).toMatchObject({
      stageId: "onboarding",
      revision: 0,
      enter: "available",
      profileRevisionId: savedProfile.resultId,
    });
    const stageOperation = "entry-onboarding";
    const entry = await expectValue(port.transitionResearchStage(stageOperation, stageInput));
    expect(entry.stageDecision).toMatchObject({
      actor: "researcher",
      operationId: stageOperation,
      revision: 1,
    });
    expect(await expectValue(port.readStageDecision({ ...stageScope, revision: 1 }))).toEqual(
      entry.stageDecision,
    );
    expect(
      await expectValue(port.readStageReceipt({ ...stageInput, operationId: stageOperation })),
    ).toMatchObject({
      receipt: entry,
    });
    expect(
      await port.transitionResearchStage("invalid-stage", {
        ...stageInput,
        decision: { ...stageInput.decision, reason: " " },
      }).result,
    ).toEqual(failure("invalid_message"));
    expect(
      await port.readResearchStage({ ...stageScope, subscriptionId: "obsolete" }).result,
    ).toEqual(failure("stale_generation"));
    await vi.waitFor(() =>
      expect(stageListener).toHaveBeenCalledWith({
        ok: true,
        value: {
          kind: "changed",
          record: "researchStage",
          id: projectId,
          revision: 1,
        },
      }),
    );
    const renamed = await expectValue(
      port.renameProject("entry-rename-project", {
        projectId,
        title: "Synthetic renamed thesis",
        subtitle: null,
        expectedTitleRevision: 1,
      }),
    );
    expect(renamed).toEqual({
      resultId: projectId,
      titleChange: { title: "Synthetic renamed thesis", subtitle: null, titleRevision: 2 },
    });
    expect(await expectValue(port.readProject({ projectId }))).toMatchObject({
      id: projectId,
      title: "Synthetic renamed thesis",
      subtitle: null,
      titleRevision: 2,
    });
    const completion = {
      ...stageScope,
      expectedRevision: 1,
      completion: {
        profileRevisionId: savedProfile.resultId,
        reason: "Local notes are feasible.",
        artifacts: [],
        remainingConditions: review.profileReview.remainingConditions,
        references: {
          profileReviewId: review.resultId,
          focusId: writtenFocus.resultId,
          focusRevision: writtenFocus.focus.revision,
        },
      },
    } as const;
    expect(
      await port.completeResearchStage("invalid-completion", {
        ...completion,
        expectedRevision: -1,
      }).result,
    ).toEqual(failure("invalid_message"));
    const alternate = await expectValue(port.createProject("entry-stage-alternate-project"));
    holdScopedReplies = true;
    const late = port.transitionResearchStage(stageOperation, stageInput);
    const completionOperation = "entry-complete-onboarding";
    const lateCompletion = port.completeResearchStage(completionOperation, completion);
    const lateOperationId = "entry-late-draft-save";
    const lateMarkdown = markdown.replace("Independent heading", "Revised heading");
    const lateSave = port.saveManuscript(lateOperationId, {
      ...entrySave,
      expectedRevisionId: savedDraft.resultId,
      markdown: lateMarkdown,
    });
    await service.drain();
    expect(heldScopedReplies.size).toBe(3);
    projectScope.dispose();
    const alternateScope = port.subscribeResearch(
      { projectId: alternate.resultId, conversationId: null },
      () => {},
    );
    await expectValue({ result: alternateScope.ready });
    alternateScope.dispose();
    const renewedScope = port.subscribeResearch({ projectId, conversationId: null }, () => {});
    const renewed = await expectValue({ result: renewedScope.ready });
    holdScopedReplies = false;
    for (const held of heldScopedReplies.values())
      h.ipcRenderer.emit(desktopChannels.reply, {}, held);
    expect(await late.result).toEqual(failure("uncertain"));
    expect(await lateSave.result).toEqual(failure("uncertain"));
    expect(await lateCompletion.result).toEqual(failure("uncertain"));
    const contentSha256 = digest(lateMarkdown);
    expect(
      await expectValue(
        port.readManuscriptReceipt({
          projectId,
          subscriptionId: renewed.subscriptionId,
          operationId: lateOperationId,
          intent: {
            kind: "save",
            draftId,
            expectedRevisionId: savedDraft.resultId,
            saveReason: "manual",
            contentSha256,
          },
        }),
      ),
    ).toMatchObject({
      receipt: {
        manuscriptChange: { kind: "committed", revision: { draftId, projectId, contentSha256 } },
      },
    });
    expect(
      await expectValue(
        port.readStageReceipt({
          ...stageInput,
          operationId: stageOperation,
          subscriptionId: renewed.subscriptionId,
        }),
      ),
    ).toMatchObject({ receipt: entry });
    const renewedCompletion = { ...completion, subscriptionId: renewed.subscriptionId };
    const reconciled = await expectValue(
      port.readStageReceipt({ ...renewedCompletion, operationId: completionOperation }),
    );
    expect(reconciled.receipt?.stageDecision).toMatchObject({
      kind: "complete",
      state: "done",
      references: completion.completion.references,
    });
    expect(
      await expectValue(port.completeResearchStage(completionOperation, renewedCompletion)),
    ).toEqual(reconciled.receipt);
    renewedScope.dispose();
    const started = await expectValue(
      port.startConversation("entry-start", { projectId, content: "Synthetic question" }),
    );
    const conversationId = started.resultId;
    const listed = await expectValue(
      port.listConversations({ projectId, cursor: null, count: 50 }),
    );
    expect(listed.items.some((item) => item.id === conversationId)).toBe(true);
    const summary = (
      await expectValue(port.readConversations({ projectId, ids: [conversationId] }))
    ).items[0]!;
    await expectValue(
      port.renameConversation("entry-rename", {
        conversationId,
        title: "Synthetic title",
        expectedUpdatedAt: summary.updatedAt,
      }),
    );
    const text = "한".repeat(2000);
    const parts = splitText(text);
    const descriptor = { parts: parts.length, bytes: 6000, sha256: digest(text) };
    for (let index = 0; index < parts.length; index++)
      await expectValue(
        port.sendTextPart("entry-append", {
          index: index + 1,
          count: parts.length,
          bytes: 6000,
          sha256: descriptor.sha256,
          text: parts[index]!,
        }),
      );
    const appended = await expectValue(
      port.appendMessage("entry-append", { conversationId, content: descriptor }),
    );
    const timeline = await expectValue(
      port.listTimelineBefore({ conversationId, cursor: null, count: 50 }),
    );
    const saved = timeline.items.find((item) => item.id === appended.resultId)!;
    expect(
      (await expectValue(port.readTimeline({ conversationId, ids: [saved.id] }))).items[0],
    ).toEqual(saved);
    if (saved.kind !== "message" || typeof saved.content === "string")
      throw new Error("Expected text reference.");
    expect(
      (await expectValue(port.readTextPart({ source: saved.content.source, index: 1 }))).text,
    ).toBe(parts[0]);
    expect(await port.readReplyParts({ taskId: saved.id, fromSequence: 1 }).result).toEqual(
      failure("record_not_found"),
    );
    // Stop queued guidance before the fixture prepares another project's setup.
    await expectValue(port.stopConversation("entry-stop-guidance", { conversationId }));
    const setupProject = await expectValue(port.createProject("entry-proposal-project"));
    await service.drain();
    const proposalId = await proposeSetup(fixture.store, fixture.raw, setupProject.resultId);
    const setupConversation = await fixture.store.readConversations(setupProject.resultId);
    if (!setupConversation.ok) throw new Error(setupConversation.error.code);
    await expectValue(port.rejectProjectSetup("entry-reject", { proposalId }));
    const rejected = await expectValue(
      port.readTimeline({ conversationId: setupConversation.value[0]!.id, ids: [proposalId] }),
    );
    expect(rejected.items[0]).toMatchObject({
      kind: "setupProposal",
      state: "rejected",
      revision: 2,
    });
    const listener = vi.fn();
    const subscription = port.subscribeResearch({ projectId, conversationId }, listener);
    expect((await subscription.ready).ok).toBe(true);
    h.ipcRenderer.emit(desktopChannels.reconnect, {});
    expect(listener).toHaveBeenCalledWith(failure("sequence_gap"));
    const current = port.subscribeResearch({ projectId, conversationId }, () => {});
    expect((await current.ready).ok).toBe(true);
    expect(await expectValue(port.listProjectAttention({ cursor: projectId, count: 1 }))).toEqual(
      initialAttention,
    );
    h.window.dispatchEvent(new Event("unload"));
    expect(h.ipcRenderer.listenerCount(desktopChannels.reply)).toBe(0);
  } finally {
    h.window.dispatchEvent(new Event("unload"));
    service.dispose();
  }
});

it("admits message actions as named boolean commands without accepting message text or unsafe links", async () => {
  const h = await load();
  const id = "019a8000-0000-7000-8000-000000000001";
  h.ipcRenderer.invoke.mockResolvedValue(true as never);
  expect(await h.bridge.commands.copyMessage(id)).toBe(true);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "copy_message",
    id,
  );
  expect(await h.bridge.commands.openExternalLink("https://example.org")).toBe(true);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "open_external_link",
    "https://example.org",
  );
  const calls = h.ipcRenderer.invoke.mock.calls.length;
  expect(await h.bridge.commands.copyMessage("private message text")).toBe(false);
  for (const url of [
    "javascript:evil()",
    "file:///private",
    "https://example.org/" + "a".repeat(4096),
  ])
    expect(await h.bridge.commands.openExternalLink(url)).toBe(false);
  expect(h.ipcRenderer.invoke).toHaveBeenCalledTimes(calls);
  h.ipcRenderer.invoke.mockResolvedValue({ success: true } as never);
  expect(await h.bridge.commands.copyMessage(id)).toBe(false);
});

it("exposes execution-limit methods and preserves mutation uncertainty across service cessation", async () => {
  const h = await load();
  const calls = [
    h.bridge.foundation.readExecutionLimits(),
    h.bridge.foundation.replaceExecutionLimits(
      { operationId: "limit-change", value: 2 },
      "service-1",
    ),
    h.bridge.foundation.readExecutionLimitsReceipt("limit-change"),
  ];
  expect(h.ipcRenderer.send.mock.calls.map(([, text]) => JSON.parse(text).operation)).toEqual([
    "limits.read",
    "limits.replace",
    "limits.receipt",
  ]);
  h.ipcRenderer.emit(desktopChannels.ended, {}, "service-1");
  for (const [index, call] of calls.entries())
    expect(await call.result).toMatchObject({
      error: { code: index === 1 ? "uncertain" : "disposed" },
    });
  h.window.dispatchEvent(new Event("unload"));
  expect(h.ipcRenderer.listenerCount(desktopChannels.reply)).toBe(0);
});

it("forwards composer operations across the sandbox bridge and preserves uncertain Stops on unload", async () => {
  const h = await load();
  const projectId = "019a8000-0000-7000-8000-000000000001";
  const conversationId = "019a8000-0000-7000-8000-000000000002";
  const calls = [
    h.bridge.foundation.stopConversation("stop-conversation", { conversationId }),
    h.bridge.foundation.stopTask("stop-task", { taskId: conversationId }),
    h.bridge.foundation.readDestination({ projectId, conversationId }),
  ];
  expect(h.ipcRenderer.send.mock.calls.map(([, text]) => JSON.parse(text).operation)).toEqual([
    "conversation.stop",
    "task.stop",
    "destination.read",
  ]);
  h.window.dispatchEvent(new Event("unload"));
  expect(await calls[0]!.result).toMatchObject({ error: { code: "uncertain" } });
  expect(await calls[1]!.result).toMatchObject({ error: { code: "uncertain" } });
  expect(await calls[2]!.result).toMatchObject({ error: { code: "disposed" } });
});

it("carries the notice pause read and four idempotent actions through the sandbox entry", async () => {
  const h = await load();
  const taskId = "019a8000-0000-7000-8000-000000000001";
  const port = h.bridge.foundation;
  const calls = [
    port.readPauses(),
    port.tryAgainTask("try", { taskId }),
    port.startAgainTask("restart", { taskId }),
    port.resumeUsagePause("resume", { connection: "chatgpt" }),
    port.continueAllTasks("continue"),
  ];
  const requests = h.ipcRenderer.send.mock.calls.map(([, text]) => JSON.parse(text));
  expect(requests.map((request) => request.operation)).toEqual([
    "pause.read",
    "task.tryAgain",
    "task.startAgain",
    "usagePause.resume",
    "task.continueAll",
  ]);
  expect(requests.slice(1).map((request) => request.operationId)).toEqual([
    "try",
    "restart",
    "resume",
    "continue",
  ]);
  for (const [index, request] of requests.entries())
    h.ipcRenderer.emit(
      desktopChannels.reply,
      {},
      JSON.stringify({
        ...request,
        kind: "result",
        payload: {
          ok: true,
          value:
            index === 0
              ? { revision: 1, restart: 2, usage: [{ connection: "chatgpt", count: 3 }] }
              : { resultId: taskId },
        },
      }),
    );
  for (const call of calls) expect((await call.result).ok).toBe(true);
  h.window.dispatchEvent(new Event("unload"));
});

it("forwards consultation decisions and contribution retries with their original receipts", async () => {
  const h = await load();
  const taskId = "019a8000-0000-7000-8000-000000000001";
  const proposalId = "019a8000-0000-7000-8000-000000000002";
  const port = h.bridge.foundation;
  const calls = [
    port.acceptConsultation("accept", { proposalId, connection: "chatgpt" }),
    port.declineConsultation("decline", { proposalId }),
    port.tryAgainContribution("retry", { taskId }),
    port.startAgainContribution("restart", { taskId }),
  ];
  const finish = port.finishPlan("finish", { planId: proposalId });
  const requests = h.ipcRenderer.send.mock.calls.map(([, text]) => JSON.parse(text));
  expect(
    requests.map(({ operation, operationId, payload }) => [operation, operationId, payload]),
  ).toEqual([
    ["consultation.accept", "accept", { proposalId, connection: "chatgpt" }],
    ["consultation.decline", "decline", { proposalId }],
    ["contribution.tryAgain", "retry", { taskId }],
    ["contribution.startAgain", "restart", { taskId }],
    ["plan.finish", "finish", { planId: proposalId }],
  ]);
  h.ipcRenderer.emit(
    desktopChannels.reply,
    {},
    JSON.stringify({
      ...requests.at(-1),
      kind: "result",
      payload: { ok: true, value: { resultId: proposalId, outcome: "partial" } },
    }),
  );
  expect(await finish.result).toEqual({
    ok: true,
    value: { resultId: proposalId, outcome: "partial" },
  });
  h.window.dispatchEvent(new Event("unload"));
  for (const call of calls) expect(await call.result).toEqual(failure("uncertain"));
});

it("forwards only boolean manuscript pending reports on the command channel", async () => {
  const h = await load();
  h.ipcRenderer.invoke.mockResolvedValue(true as never);
  expect(await h.bridge.commands.setManuscriptPending!(true)).toBe(true);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "manuscript_pending",
    true,
  );
  h.ipcRenderer.invoke.mockResolvedValue(false as never);
  expect(await h.bridge.commands.setManuscriptPending!(false)).toBe(false);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "manuscript_pending",
    false,
  );
  h.ipcRenderer.invoke.mockResolvedValue("yes" as never);
  expect(await h.bridge.commands.setManuscriptPending!(true)).toBe(false);
  h.ipcRenderer.invoke.mockClear();
  for (const invalid of ["true", 1, null, undefined, {}])
    expect(await h.bridge.commands.setManuscriptPending!(invalid as never)).toBe(false);
  expect(h.ipcRenderer.invoke).not.toHaveBeenCalled();
});

it("delivers only fixed manuscript close commands and bounds and releases their listeners", async () => {
  const h = await load();
  const onClose = h.bridge.commands.onManuscriptClose!;
  const listener = vi.fn();
  const failing = vi.fn(() => {
    throw new Error("Synthetic listener failure");
  });
  const off = onClose(listener);
  onClose(failing);
  for (const invalid of ["window.fullscreen", null, { command: "window.close" }, undefined])
    h.ipcRenderer.emit(desktopChannels.manuscriptClose, {}, invalid);
  expect(listener).not.toHaveBeenCalled();
  expect(failing).not.toHaveBeenCalled();
  h.ipcRenderer.emit(desktopChannels.manuscriptClose, { sender: "native" }, "window.close");
  expect(listener).toHaveBeenLastCalledWith("window.close");
  expect(listener.mock.calls[0]).toHaveLength(1);
  expect(failing).toHaveBeenCalledOnce();
  h.ipcRenderer.emit(desktopChannels.manuscriptClose, {}, "application.quit");
  expect(listener).toHaveBeenLastCalledWith("application.quit");
  expect(listener).toHaveBeenCalledTimes(2);
  expect(failing).toHaveBeenCalledOnce();
  off();
  h.ipcRenderer.emit(desktopChannels.manuscriptClose, {}, "window.close");
  expect(listener).toHaveBeenCalledTimes(2);
  const disposers = Array.from({ length: portLimits.subscriptions_per_window }, () =>
    onClose(vi.fn()),
  );
  expect(() => onClose(vi.fn())).toThrow("Manuscript close listener limit reached.");
  disposers[0]!();
  expect(() => onClose(vi.fn())).not.toThrow();
});

it("hands the active manuscript lock to a surface that subscribes after it arrived until it is released", async () => {
  const h = await load();
  const channel = desktopChannels.manuscriptLock;
  h.ipcRenderer.invoke.mockResolvedValue(true as never);
  const onLock = h.bridge.commands.onManuscriptLock!;
  // The lock arrives before the workspace mounts and is confirmed with nothing pending.
  h.ipcRenderer.emit(channel, {}, { locked: true, id: "lock-early" });
  const late = vi.fn();
  onLock(late);
  expect(late).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(late).toHaveBeenCalledExactlyOnceWith({ locked: true, id: "lock-early" });
  // A surface disposed before delivery, or one subscribing after the release, receives nothing.
  const disposed = vi.fn();
  onLock(disposed)();
  await Promise.resolve();
  expect(disposed).not.toHaveBeenCalled();
  const superseded = vi.fn();
  onLock(superseded);
  h.ipcRenderer.emit(channel, {}, { locked: false });
  await Promise.resolve();
  expect(superseded).toHaveBeenCalledExactlyOnceWith({ locked: false });
  const afterRelease = vi.fn();
  onLock(afterRelease);
  await Promise.resolve();
  expect(afterRelease).not.toHaveBeenCalled();
  // A surface that throws on the handed-over lock is removed.
  h.ipcRenderer.emit(channel, {}, { locked: true, id: "lock-again" });
  const failing = vi.fn(() => {
    throw new Error("Synthetic listener failure");
  });
  onLock(failing);
  await Promise.resolve();
  expect(failing).toHaveBeenCalledOnce();
  h.ipcRenderer.emit(channel, {}, { locked: false });
  expect(failing).toHaveBeenCalledOnce();
});

it("confirms a manuscript lock at once without a listener and delivers only valid lock requests to listeners", async () => {
  const h = await load();
  const channel = desktopChannels.manuscriptLock;
  h.ipcRenderer.invoke.mockClear();
  h.ipcRenderer.invoke.mockResolvedValue(true as never);
  h.ipcRenderer.emit(channel, {}, { locked: true, id: "lock-1" });
  expect(h.ipcRenderer.invoke).toHaveBeenCalledOnce();
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "manuscript_locked",
    { id: "lock-1", pending: false },
  );
  h.ipcRenderer.emit(channel, {}, { locked: false });
  expect(h.ipcRenderer.invoke).toHaveBeenCalledOnce();
  h.ipcRenderer.invoke.mockRejectedValueOnce(new Error("Synthetic lost reply") as never);
  h.ipcRenderer.emit(channel, {}, { locked: true, id: "lock-2" });
  await Promise.resolve();
  expect(h.ipcRenderer.invoke).toHaveBeenCalledTimes(2);
  const onLock = h.bridge.commands.onManuscriptLock!;
  const listener = vi.fn();
  const failing = vi.fn(() => {
    throw new Error("Synthetic listener failure");
  });
  const off = onLock(listener);
  onLock(failing);
  h.ipcRenderer.invoke.mockClear();
  for (const invalid of [
    { locked: true },
    { locked: true, id: "-invalid" },
    { locked: true, id: "lock-3", pending: false },
    { locked: false, id: "lock-3" },
    { locked: "true", id: "lock-3" },
    ["locked"],
    null,
    undefined,
  ])
    h.ipcRenderer.emit(channel, {}, invalid);
  expect(listener).not.toHaveBeenCalled();
  expect(failing).not.toHaveBeenCalled();
  h.ipcRenderer.emit(channel, { sender: "native" }, { locked: true, id: "lock-3" });
  expect(listener).toHaveBeenLastCalledWith({ locked: true, id: "lock-3" });
  expect(listener.mock.calls[0]).toHaveLength(1);
  expect(failing).toHaveBeenCalledOnce();
  h.ipcRenderer.emit(channel, {}, { locked: false });
  expect(listener).toHaveBeenLastCalledWith({ locked: false });
  expect(listener).toHaveBeenCalledTimes(2);
  expect(failing).toHaveBeenCalledOnce();
  expect(h.ipcRenderer.invoke).not.toHaveBeenCalled();
  off();
  h.ipcRenderer.emit(channel, {}, { locked: true, id: "lock-4" });
  expect(listener).toHaveBeenCalledTimes(2);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "manuscript_locked",
    { id: "lock-4", pending: false },
  );
  const disposers = Array.from({ length: portLimits.subscriptions_per_window }, () =>
    onLock(vi.fn()),
  );
  expect(() => onLock(vi.fn())).toThrow("Manuscript lock listener limit reached.");
  disposers[0]!();
  expect(() => onLock(vi.fn())).not.toThrow();
});

it("forwards only well-typed manuscript lock confirmations on the command channel", async () => {
  const h = await load();
  const confirm = h.bridge.commands.confirmManuscriptLock!;
  h.ipcRenderer.invoke.mockResolvedValue(true as never);
  expect(await confirm("lock-1", true)).toBe(true);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "manuscript_locked",
    { id: "lock-1", pending: true },
  );
  h.ipcRenderer.invoke.mockResolvedValue(false as never);
  expect(await confirm("lock-1", false)).toBe(false);
  expect(h.ipcRenderer.invoke).toHaveBeenLastCalledWith(
    desktopChannels.commands,
    "manuscript_locked",
    { id: "lock-1", pending: false },
  );
  h.ipcRenderer.invoke.mockResolvedValue("yes" as never);
  expect(await confirm("lock-1", true)).toBe(false);
  h.ipcRenderer.invoke.mockClear();
  for (const [id, pending] of [
    [1, true],
    [null, false],
    ["lock-1", "true"],
    ["lock-1", 0],
    ["lock-1", undefined],
  ])
    expect(await confirm(id as never, pending as never)).toBe(false);
  expect(h.ipcRenderer.invoke).not.toHaveBeenCalled();
});
