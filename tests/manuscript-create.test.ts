// @vitest-environment jsdom
import { act, createElement as h, createRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { FoundationPort } from "@ohtia/contracts";
import {
  ManuscriptCreateDialog,
  ManuscriptCreation,
  createdOpening,
  creationLabel,
  creationOperation,
  defaultManuscriptName,
} from "../packages/renderer/src/manuscript-create.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projectId = "019a8000-0000-7000-8000-000000000301";
const scope = { projectId, subscriptionId: "scope-1" };
const call = <T>(value: T) => ({ result: Promise.resolve(value), cancel() {} });
const failure = (code: string) => ({ ok: false as const, error: { code } });

function creation() {
  const port = {
    createManuscript: vi.fn(),
    readManuscriptReceipt: vi.fn(),
  };
  return {
    port,
    creation: new ManuscriptCreation(
      port as unknown as FoundationPort,
      () => "Untitled manuscript",
    ),
  };
}

describe("manuscript creation", () => {
  it("suggests the project's title and falls back when it is not a valid label", () => {
    expect(defaultManuscriptName("  Remote work  ", "Untitled manuscript")).toBe("Remote work");
    expect(defaultManuscriptName("Remote\r\nwork\nfield\rnotes", "Untitled manuscript")).toBe(
      "Remote work field notes",
    );
    expect(defaultManuscriptName(undefined, "Untitled manuscript")).toBe("Untitled manuscript");
    expect(defaultManuscriptName("   ", "Untitled manuscript")).toBe("Untitled manuscript");
    expect(defaultManuscriptName("a\0b", "Untitled manuscript")).toBe("Untitled manuscript");
  });

  it("asks for each project's suggested name when its draft starts", () => {
    const names = vi.fn((id: string) => `Title of ${id}`);
    const port = { createManuscript: vi.fn(), readManuscriptReceipt: vi.fn() };
    const creation = new ManuscriptCreation(port as unknown as FoundationPort, names);
    expect(creation.draft("p1").name).toBe("Title of p1");
    expect(names).toHaveBeenCalledWith("p1");
  });

  it("trims the label and holds it to the project-setup bounds", () => {
    expect(creationLabel("  Field notes  ")).toBe("Field notes");
    expect(creationLabel("   ")).toBeUndefined();
    expect(creationLabel("é".repeat(200))).toBe("é".repeat(200));
    expect(creationLabel("😀".repeat(200))).toBe("😀".repeat(200));
    expect(creationLabel("😀".repeat(201))).toBeUndefined();
    expect(creationLabel("a\0b")).toBeUndefined();
    expect(creationOperation(projectId)).toBe(`primary-manuscript-${projectId}`);
  });

  it("opens a confirmed creation only in its project's submitting visit or a dialog waiting on it", () => {
    const a = "019a8000-0000-7000-8000-000000000301";
    const b = "019a8000-0000-7000-8000-000000000302";
    const result = { projectId: a, visit: 1 };
    expect(createdOpening(result, { projectId: a, visit: 1, dialogVisit: 1 })).toEqual({
      waiting: true,
      opens: true,
    });
    expect(createdOpening(result, { projectId: a, visit: 3, dialogVisit: undefined })).toEqual({
      waiting: false,
      opens: false,
    });
    expect(createdOpening(result, { projectId: a, visit: 3, dialogVisit: 3 })).toEqual({
      waiting: true,
      opens: true,
    });
    // Another project's dialog waiting in the current visit is neither opened nor consumed.
    expect(createdOpening(result, { projectId: b, visit: 3, dialogVisit: 3 })).toEqual({
      waiting: false,
      opens: false,
    });
    expect(createdOpening(result, { projectId: undefined, visit: 1, dialogVisit: 1 })).toEqual({
      waiting: false,
      opens: false,
    });
  });

  it("sends the name a dialog opened with and suggests again only an untouched name", async () => {
    let title = "Original thesis";
    const port = { createManuscript: vi.fn(), readManuscriptReceipt: vi.fn() };
    const subject = new ManuscriptCreation(port as unknown as FoundationPort, () => title);
    subject.begin(projectId);
    title = "Renamed thesis";
    expect(subject.draft(projectId).name).toBe("Original thesis");
    port.createManuscript.mockReturnValueOnce(call(failure("storage_failed")));
    await subject.submit(scope);
    expect(port.createManuscript.mock.calls[0]![1]).toMatchObject({ title: "Original thesis" });
    // Reopening an untouched suggestion takes the current title; a typed name is kept.
    subject.begin(projectId);
    expect(subject.draft(projectId)).toMatchObject({ name: "Renamed thesis", notice: undefined });
    subject.edit(projectId, "Field notes");
    title = "Third title";
    subject.begin(projectId);
    expect(subject.draft(projectId).name).toBe("Field notes");
    subject.settle(projectId);
    subject.begin(projectId);
    expect(subject.draft(projectId).name).toBe("Third title");
  });

  it("keeps each project's typed name and maps a refused name to the name notice", async () => {
    const { port, creation: subject } = creation();
    subject.edit(projectId, "Field notes");
    expect(subject.draft("019a8000-0000-7000-8000-000000000302").name).toBe("Untitled manuscript");
    port.createManuscript.mockReturnValueOnce(call(failure("name_invalid")));
    expect(await subject.submit(scope)).toBe(false);
    expect(subject.draft(projectId)).toMatchObject({ name: "Field notes", notice: "invalid" });
    subject.edit(projectId, "Field notes 2");
    expect(subject.draft(projectId).notice).toBeUndefined();
  });

  it("treats a receipt for another name under the stable identity as the existing manuscript", async () => {
    const { port, creation: subject } = creation();
    port.createManuscript.mockReturnValueOnce({
      result: Promise.reject(new Error("bridge closed")),
      cancel() {},
    });
    port.readManuscriptReceipt.mockReturnValueOnce(call(failure("operation_conflict")));
    subject.edit(projectId, "Field notes");
    expect(await subject.submit(scope)).toBe(true);
    expect(subject.draft(projectId)).toMatchObject({
      name: "Untitled manuscript",
      sent: undefined,
    });
    port.createManuscript.mockReturnValueOnce(call(failure("operation_conflict")));
    expect(await subject.submit(scope)).toBe(true);
    expect(port.createManuscript).toHaveBeenCalledTimes(2);
  });

  it("unlocks a creation whose project is no longer available", async () => {
    const { port, creation: subject } = creation();
    port.createManuscript.mockReturnValueOnce(call(failure("uncertain")));
    port.readManuscriptReceipt.mockReturnValueOnce(call(failure("record_not_found")));
    expect(await subject.submit(scope)).toBe(false);
    expect(subject.draft(projectId)).toMatchObject({ sent: undefined, notice: "failed" });
  });

  it("ignores edits and a second submission while a creation is in flight", async () => {
    const { port, creation: subject } = creation();
    let finish: ((value: unknown) => void) | undefined;
    port.createManuscript.mockReturnValueOnce({
      result: new Promise((resolve) => (finish = resolve)),
      cancel() {},
    });
    const first = subject.submit(scope);
    subject.edit(projectId, "Other");
    expect(await subject.submit(scope)).toBe(false);
    expect(port.createManuscript).toHaveBeenCalledOnce();
    finish?.({ ok: true, value: {} });
    expect(await first).toBe(true);
    expect(subject.draft(projectId).name).toBe("Untitled manuscript");
  });

  it("keeps an unconfirmed creation locked when its receipt cannot be read", async () => {
    const { port, creation: subject } = creation();
    port.createManuscript.mockReturnValueOnce(call(failure("timeout")));
    port.readManuscriptReceipt.mockReturnValueOnce({
      result: Promise.reject(new Error("bridge closed")),
      cancel() {},
    });
    expect(await subject.submit(scope)).toBe(false);
    expect(subject.draft(projectId)).toMatchObject({
      sent: "Untitled manuscript",
      busy: false,
      notice: "uncertain",
    });
    subject.edit(projectId, "Other");
    expect(subject.draft(projectId).name).toBe("Untitled manuscript");
    port.readManuscriptReceipt.mockReturnValueOnce(call({ ok: true, value: { receipt: null } }));
    expect(await subject.submit(scope)).toBe(false);
    expect(port.createManuscript).toHaveBeenCalledOnce();
    expect(subject.draft(projectId)).toMatchObject({ sent: undefined, notice: "notCreated" });
  });

  it("submits on Enter only outside an IME composition and never through the form", async () => {
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    const { creation: subject } = creation();
    const onSubmit = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        h(ManuscriptCreateDialog, {
          creation: subject,
          projectId,
          language: "es-AR",
          locale: "en-US",
          onClose: () => undefined,
          onSubmit,
          returnFocusRef: createRef<HTMLElement>(),
        }),
      ),
    );
    const input = document.querySelector<HTMLInputElement>(".manuscript-create-form input")!;
    expect(input.lang).toBe("es-AR");
    const fire = (event: Event) =>
      act(async () => {
        input.dispatchEvent(event);
      });
    const key = (type: string, init: KeyboardEventInit & { keyCode?: number } = {}) => {
      const event = new KeyboardEvent(type, {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...init,
      });
      if (init.keyCode !== undefined)
        Object.defineProperty(event, "keyCode", { value: init.keyCode });
      return fire(event);
    };
    const submit = new Event("submit", { bubbles: true, cancelable: true });
    await act(async () => {
      input.form!.dispatchEvent(submit);
    });
    expect(submit.defaultPrevented).toBe(true);

    await fire(new CompositionEvent("compositionstart", { bubbles: true }));
    await key("keydown");
    await fire(new CompositionEvent("compositionend", { bubbles: true }));
    await key("keydown");
    expect(onSubmit).not.toHaveBeenCalled();
    await key("keydown", { keyCode: 229 });
    await key("keydown", { isComposing: true });
    await key("keydown");
    expect(onSubmit).not.toHaveBeenCalled();
    await key("keyup");
    await key("keydown", { key: "a" });
    await key("keydown", { repeat: true });
    expect(onSubmit).not.toHaveBeenCalled();
    await key("keydown");
    expect(onSubmit).toHaveBeenCalledOnce();

    await fire(new CompositionEvent("compositionstart", { bubbles: true }));
    await fire(new CompositionEvent("compositionend", { bubbles: true }));
    await key("keyup");
    await fire(new FocusEvent("focusout", { bubbles: true }));
    await key("keydown");
    expect(onSubmit).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
    container.remove();
  });
});
