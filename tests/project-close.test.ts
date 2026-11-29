import { describe, expect, it, vi } from "vitest";
import { commandDefinitions, failure, type ResearchScope } from "@ohtia/contracts";
import type { PendingWorkDecision } from "../packages/renderer/src/pending-project-work.js";
import { ProjectController } from "../packages/renderer/src/project-controller.js";
import { call, deferred } from "./fixtures/settings.js";

const a = { projectId: "project-a", conversationId: "conversation-a" };
const b = { projectId: "project-b", conversationId: null };
const empty = { projectId: null, conversationId: null };
const safe = { status: "safe_to_detach" } as const;
const keep = { status: "keep_open" } as const;
const pending = { status: "pending_confirmation" } as const;

function windowController() {
  const select = vi.fn<(scope: ResearchScope) => void>();
  const port = {
    openProject: vi.fn(() => call({ ok: true as const, value: { resultId: a.projectId } })),
    listConversations: vi.fn(() => call(failure("storage_failed"))),
    listProjects: vi.fn(),
    readProject: vi.fn(),
    renameProject: vi.fn(),
  };
  const projects = new ProjectController(port, select);
  return { projects, select, port };
}

describe("closing a project in one window", () => {
  it("detaches only this window after every guard allows it and keeps the last-opened order", async () => {
    const one = windowController();
    const two = windowController();
    expect(one.projects.closeReason()).toBe("no_project");
    expect(await one.projects.close()).toBe("kept");
    one.projects.adopt(a);
    two.projects.adopt(a);
    const lease = one.projects.selectionLease()!;
    const guards = [vi.fn(() => safe), vi.fn(() => safe)];
    for (const guard of guards) one.projects.pendingWork.register(lease, guard);
    const before = one.projects.snapshot().selectorRequest.revision;
    const openings = one.port.openProject.mock.calls.length;

    expect(one.projects.closeReason()).toBeUndefined();
    expect(await one.projects.close()).toBe("closed");

    for (const guard of guards) expect(guard).toHaveBeenCalledOnce();
    expect(one.select.mock.calls.at(-1)).toEqual([empty]);
    expect(one.projects.selectionLease()).toBeUndefined();
    expect(lease.isCurrent()).toBe(false);
    expect(one.projects.closeReason()).toBe("no_project");
    expect(one.projects.snapshot().selectorRequest).toEqual({ revision: before + 1, open: false });
    // Closing writes nothing: the ordering record still names the project last opened.
    expect(one.port.openProject.mock.calls).toHaveLength(openings);
    expect(two.projects.selectionLease()?.isCurrent()).toBe(true);
    expect(two.select.mock.calls).toEqual([[a]]);

    // Reopening the same project restores its remembered conversation in this window.
    await one.projects.open(a.projectId);
    expect(one.select.mock.calls.at(-1)).toEqual([a]);
    expect(one.port.listConversations).not.toHaveBeenCalled();
    one.projects.dispose();
    two.projects.dispose();
  });

  it("keeps the project open when a guard refuses, is still saving or throws", async () => {
    for (const [decision, result] of [
      [keep, "kept"],
      [pending, "pending"],
      [undefined, "kept"],
    ] as const) {
      const { projects, select } = windowController();
      projects.adopt(a);
      const lease = projects.selectionLease()!;
      projects.pendingWork.register(lease, () => {
        if (!decision) throw new Error("Guard failed.");
        return decision;
      });
      expect(await projects.close()).toBe(result);
      expect(projects.selectionLease()).toBe(lease);
      expect(select.mock.calls).toEqual([[a]]);
      projects.dispose();
    }
  });

  it("ignores a released close guard after the window switched to another project", async () => {
    const { projects, select } = windowController();
    projects.adopt(a);
    const lease = projects.selectionLease()!;
    const reply = deferred<PendingWorkDecision>();
    const guard = vi.fn(() => reply.promise);
    projects.pendingWork.register(lease, guard);
    const closing = projects.close();
    await vi.waitFor(() => {
      expect(guard).toHaveBeenCalledOnce();
    });

    projects.adopt(b);
    reply.resolve(safe);
    expect(await closing).toBe("kept");
    expect(projects.selectionLease()?.projectId).toBe(b.projectId);
    expect(select.mock.calls).toEqual([[a], [b]]);
    expect(projects.snapshot().selectorRequest.revision).toBe(0);
    projects.dispose();
  });

  it("asks the selector to show its list for Open project", () => {
    const { projects } = windowController();
    projects.requestSelector(true);
    expect(projects.snapshot().selectorRequest).toEqual({ revision: 1, open: true });
    projects.dispose();
  });

  it("declares Open project with the primary O shortcut and Close project with its window scope", () => {
    const open = commandDefinitions.find((command) => command.id === "project.open")!;
    const close = commandDefinitions.find((command) => command.id === "project.close")!;
    expect(open.shortcuts).toEqual({ win32: ["Ctrl+O"], linux: ["Ctrl+O"], darwin: ["Cmd+O"] });
    expect(open.description).toBeUndefined();
    expect(close.shortcuts).toEqual({ win32: [], linux: [], darwin: [] });
    expect(close.description).toBe("command.project.close.description");
  });
});
