import {
  failure,
  canonicalJson,
  sameFocusStage,
  isStageConditions,
  isStageReason,
  researchResultMatches,
  type OnboardingCompletionReview,
  type StageCompletionPayload,
  type FocusIntent,
  type FocusSnapshot,
  type FocusStageInput,
  type FoundationPort,
  type ResearchFocusAction,
  type ResearchInputs,
  type PortCall,
  type ResearchStageId,
  type StageDecision,
  type StageSnapshot,
  type WorkflowStep,
} from "@ohtia/contracts";
import type { ProjectSelectionLease } from "./pending-project-work.js";

type NavigatorPort = Pick<
  FoundationPort,
  | "readResearchStage"
  | "readStageDecision"
  | "completeResearchStage"
  | "readStageReceipt"
  | "readResearchFocus"
  | "selectResearchFocus"
  | "readFocusReceipt"
>;

type FocusNotice = "saved" | "stale" | "failed" | "uncertain";
interface FocusDraft {
  readonly action: ResearchFocusAction;
  readonly proposed?: FocusIntent;
  readonly pending?: { readonly operationId: string; readonly intent: FocusIntent };
}
export interface NavigatorFocusState {
  readonly snapshot?: FocusSnapshot | undefined;
  readonly draft?: FocusDraft | undefined;
  readonly reading: boolean;
  readonly readFailed: boolean;
  readonly saving: boolean;
  readonly notice?: FocusNotice | undefined;
}

/** A stage's read projection: its snapshot and, once started, its latest stage record. */
export interface NavigatorStage {
  readonly snapshot: StageSnapshot;
  readonly latest: StageDecision | null;
}

type ReadyCompletion = Extract<OnboardingCompletionReview, { status: "ready" }>;

export interface CompletionDraft {
  readonly review: ReadyCompletion;
  readonly profileRevisionId: string;
  readonly stageRevision: number;
  readonly reason: string;
  readonly questions: string;
  readonly blocked: boolean;
  readonly pending?: { readonly operationId: string; readonly payload: StageCompletionPayload };
}

type CompletionInput = Pick<CompletionDraft, "reason" | "questions" | "blocked">;
type CompletionNotice = FocusNotice | "invalid";
export interface NavigatorCompletionState {
  readonly draft?: CompletionDraft | undefined;
  readonly saving: boolean;
  readonly notice?: CompletionNotice | undefined;
}

export function completionMatches(
  draft: CompletionDraft,
  stage: StageSnapshot | undefined,
): boolean {
  return (
    stage?.completion?.status === "ready" &&
    stage.revision === draft.stageRevision &&
    stage.profileRevisionId === draft.profileRevisionId &&
    canonicalJson(stage.completion.references) === canonicalJson(draft.review.references)
  );
}

export interface NavigatorState {
  readonly projectId: string | undefined;
  readonly stages: ReadonlyMap<ResearchStageId, NavigatorStage> | undefined;
  readonly reading: boolean;
  readonly readFailed: boolean;
  readonly focus?: NavigatorFocusState | undefined;
  readonly completion?: NavigatorCompletionState | undefined;
}

/** The committed Navigator surface of the current project, for presentation consumers. */
export type NavigatorSurfaceEvent =
  | { readonly kind: "committed"; readonly projectId: string }
  | { readonly kind: "selected"; readonly projectId: string };

interface Binding {
  readonly lease: ProjectSelectionLease;
  readonly steps: readonly WorkflowStep[];
  readonly abort: AbortController;
  subscriptionId: string | undefined;
  scopeVersion: number;
  focusRead: number;
  profileRevision: number;
  focusRevision: number;
  profileReviewSequence: number;
  observedSuggestion: FocusSnapshot | undefined;
  /** The highest project-wide stage record order announced for this project. */
  observed: number;
  stale: boolean;
}

/** The Navigator surface is committed only while its stages render in a visible Documents panel. */
export function navigatorSurfaceCommitted(
  selected: boolean,
  visible: boolean,
  state: NavigatorState,
): boolean {
  return selected && visible && !!state.stages && !state.readFailed;
}

export function focusStageInput(stage: StageSnapshot | undefined): FocusStageInput | null {
  return stage?.state === "in-progress" && stage.decisionId
    ? { stageId: stage.stageId, decisionId: stage.decisionId, revision: stage.revision }
    : null;
}

const idle: NavigatorState = {
  projectId: undefined,
  stages: undefined,
  reading: false,
  readFailed: false,
  focus: undefined,
  completion: undefined,
};

const emptyFocus: NavigatorFocusState = { reading: false, readFailed: false, saving: false };

const definitiveSaveErrors = new Set([
  "input_changed",
  "stale_revision",
  "invalid_message",
  "record_not_found",
  "project_in_setup",
  "operation_conflict",
  "limit_reached",
  "storage_failed",
]);

/**
 * Reads the scoped stage and focus projections. Focus writes require an explicit confirmation.
 */
export class NavigatorController {
  private binding: Binding | undefined;
  private state: NavigatorState = idle;
  private readonly listeners = new Set<() => void>();
  private readonly surfaceListeners = new Set<(event: NavigatorSurfaceEvent) => void>();

  private readonly drafts = new Map<string, FocusDraft>();
  private readonly completionDrafts = new Map<string, CompletionDraft>();

  constructor(
    private readonly port: NavigatorPort,
    private readonly nextId = () => crypto.randomUUID(),
  ) {}

  snapshot = (): NavigatorState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private update(patch: Partial<NavigatorState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  attach(lease: ProjectSelectionLease, steps: readonly WorkflowStep[]): () => void {
    this.binding?.abort.abort();
    const binding: Binding = {
      lease,
      steps,
      abort: new AbortController(),
      subscriptionId: undefined,
      scopeVersion: 0,
      focusRead: 0,
      profileRevision: 0,
      focusRevision: 0,
      profileReviewSequence: 0,
      observedSuggestion: undefined,
      observed: 0,
      stale: true,
    };
    this.binding = binding;
    const draft = this.drafts.get(lease.projectId);
    const completion = this.completionDrafts.get(lease.projectId);
    this.update({
      ...idle,
      projectId: lease.projectId,
      focus: { ...emptyFocus, draft, notice: draft?.pending ? "uncertain" : undefined },
      completion: {
        draft: completion,
        saving: false,
        notice: completion?.pending ? "uncertain" : undefined,
      },
    });
    return () => {
      binding.abort.abort();
      if (this.binding === binding) {
        this.binding = undefined;
        this.update(idle);
      }
    };
  }

  /** Reads begin once the project's conversation subscription authorizes them. */
  setSubscription(subscriptionId: string | undefined): void {
    const binding = this.binding;
    if (!this.current(binding) || binding.subscriptionId === subscriptionId) return;
    binding.subscriptionId = subscriptionId;
    binding.scopeVersion++;
    binding.observedSuggestion = undefined;
    const focus = this.state.focus ?? emptyFocus;
    const completion = this.state.completion;
    this.update({
      stages: undefined,
      completion: {
        ...completion,
        saving: false,
        notice: completion?.draft?.pending ? "uncertain" : completion?.notice,
      },
      focus: {
        ...focus,
        saving: false,
        reading: false,
        notice: focus.draft?.pending ? "uncertain" : focus.notice,
      },
    });
    if (subscriptionId) {
      void this.refreshFocus();
      binding.stale = true;
      void this.load();
    }
  }

  /** A committed stage record of the current project; `order` is its project-wide order. */
  changed(projectId: string, order: number): void {
    const binding = this.binding;
    if (!this.current(binding) || binding.lease.projectId !== projectId) return;
    if (order <= binding.observed) return;
    binding.observed = order;
    void this.refreshFocus();
    binding.stale = true;
    void this.load();
  }

  focusChanged(
    projectId: string,
    record: "profile" | "profileReview" | "researchFocus",
    revision: number,
  ): void {
    const binding = this.binding;
    if (!this.current(binding) || binding.lease.projectId !== projectId) return;
    const key =
      record === "profile"
        ? "profileRevision"
        : record === "profileReview"
          ? "profileReviewSequence"
          : "focusRevision";
    if (revision <= binding[key]) return;
    binding[key] = revision;
    if (record !== "profileReview") void this.refreshFocus();
    if (
      this.state.stages?.get("onboarding")?.snapshot.state === "in-progress" ||
      this.state.reading
    )
      this.retry();
  }

  private updateFocus(patch: Partial<NavigatorFocusState>): void {
    this.update({ focus: { ...(this.state.focus ?? emptyFocus), ...patch } });
  }

  refreshFocus = async (): Promise<void> => {
    const binding = this.binding;
    if (!this.current(binding) || !binding.subscriptionId) return;
    const scope = { projectId: binding.lease.projectId, subscriptionId: binding.subscriptionId };
    const version = binding.scopeVersion;
    const read = ++binding.focusRead;
    const current = () =>
      this.current(binding) && binding.scopeVersion === version && binding.focusRead === read;
    this.updateFocus({ reading: true, readFailed: false });
    try {
      const result = await this.call(binding, () =>
        this.port.readResearchFocus({ ...scope, revision: null }),
      );
      if (!current()) return;
      const focus =
        result.ok && result.value.projectId === scope.projectId ? result.value : undefined;
      if (!focus || (focus.focus?.revision ?? 0) < binding.focusRevision) {
        this.updateFocus({ readFailed: true });
        return;
      }
      binding.focusRevision = focus.focus?.revision ?? 0;
      const pending = this.state.focus?.draft?.pending;
      // The change event can precede the matching receipt for this window's own operation.
      if (pending?.intent.suggestion && focus.focus?.operationId === pending.operationId) {
        binding.observedSuggestion = focus;
        return;
      }
      this.updateFocus({ snapshot: focus });
    } catch {
      if (current()) this.updateFocus({ readFailed: true });
    } finally {
      if (current()) this.updateFocus({ reading: false });
    }
  };

  chooseFocus = (action: ResearchFocusAction | undefined): void => {
    const binding = this.binding;
    const focus = this.state.focus;
    if (!this.current(binding) || !focus || focus.draft?.pending || focus.saving) return;
    if (action && !focus.snapshot?.availableActions.includes(action)) return;
    this.keepDraft(binding.lease.projectId, action ? { action } : undefined);
    this.updateFocus({ notice: undefined });
  };

  chooseSuggestion = (projectId: string, intent: FocusIntent): boolean => {
    const binding = this.binding;
    const focus = this.state.focus;
    if (
      !this.current(binding) ||
      !binding.subscriptionId ||
      binding.lease.projectId !== projectId ||
      !focus?.snapshot ||
      focus.draft?.pending ||
      focus.saving ||
      focus.reading ||
      focus.readFailed ||
      this.state.reading ||
      this.state.readFailed ||
      !intent.suggestion ||
      !focus.snapshot.availableActions.includes(intent.action)
    )
      return false;
    this.keepDraft(projectId, { action: intent.action, proposed: intent });
    this.updateFocus({ notice: undefined });
    return true;
  };

  private keepDraft(projectId: string, draft: FocusDraft | undefined): void {
    if (draft) this.drafts.set(projectId, draft);
    else this.drafts.delete(projectId);
    this.updateFocus({ draft });
  }

  confirmFocus = (stageId: ResearchStageId | undefined): void => {
    const binding = this.binding;
    const focus = this.state.focus;
    if (
      !this.current(binding) ||
      !binding.subscriptionId ||
      !focus?.snapshot ||
      !focus.draft ||
      focus.draft.pending ||
      focus.saving ||
      focus.reading ||
      focus.readFailed ||
      this.state.reading ||
      this.state.readFailed ||
      !this.state.stages ||
      !focus.snapshot.availableActions.includes(focus.draft.action)
    )
      return;
    const stage = stageId === undefined ? undefined : this.state.stages.get(stageId)?.snapshot;
    const expectedRevision = focus.snapshot.focus?.revision ?? 0;
    const inputs = {
      profileRevisionId: focus.snapshot.currentProfileRevisionId,
      stage: focusStageInput(stage),
    };
    const proposed = focus.draft.proposed;
    if (
      proposed &&
      (proposed.expectedRevision !== expectedRevision ||
        proposed.inputs.profileRevisionId !== inputs.profileRevisionId ||
        !sameFocusStage(proposed.inputs.stage, inputs.stage))
    ) {
      this.updateFocus({ notice: "stale" });
      return;
    }
    const intent: FocusIntent = proposed ?? {
      action: focus.draft.action,
      expectedRevision,
      inputs,
      suggestion: null,
    };
    this.keepDraft(binding.lease.projectId, {
      ...focus.draft,
      pending: { operationId: this.nextId(), intent },
    });
    void this.saveFocus(false);
  };

  reconcileFocus = (): void => {
    void this.saveFocus(true);
  };

  private async saveFocus(reconcile: boolean): Promise<void> {
    const binding = this.binding;
    const draft = this.state.focus?.draft;
    const pending = draft?.pending;
    if (
      !this.current(binding) ||
      !binding.subscriptionId ||
      !draft ||
      !pending ||
      this.state.focus?.saving
    )
      return;
    const retryDraft: FocusDraft = {
      action: draft.action,
      ...(draft.proposed && { proposed: draft.proposed }),
    };
    const scope = { projectId: binding.lease.projectId, subscriptionId: binding.subscriptionId };
    const version = binding.scopeVersion;
    const current = () => this.current(binding) && binding.scopeVersion === version;
    const request = { ...scope, intent: pending.intent };
    this.updateFocus({ saving: true, notice: undefined });
    try {
      const checked = reconcile
        ? await this.call(binding, () =>
            this.port.readFocusReceipt({ ...request, operationId: pending.operationId }),
          )
        : undefined;
      if (!current()) return;
      if (checked && !checked.ok) {
        if (checked.error.code === "operation_conflict") {
          this.keepDraft(scope.projectId, retryDraft);
          this.updateFocus({ notice: "failed" });
        } else this.updateFocus({ notice: "uncertain" });
        return;
      }
      const result = checked?.value.receipt
        ? { ok: true as const, value: checked.value.receipt }
        : await this.call(binding, () =>
            this.port.selectResearchFocus(pending.operationId, request),
          );
      if (!current()) return;
      if (!result.ok) {
        const code = result.error.code;
        if (!definitiveSaveErrors.has(code)) {
          this.updateFocus({ notice: "uncertain" });
          return;
        }
        const stale = code === "input_changed" || code === "stale_revision";
        this.keepDraft(scope.projectId, retryDraft);
        this.updateFocus({ notice: stale ? "stale" : "failed" });
        if (stale) {
          void this.refreshFocus();
          this.retry();
        }
        return;
      }
      const { focus } = result.value;
      if (
        focus.projectId !== scope.projectId ||
        focus.operationId !== pending.operationId ||
        canonicalJson({
          action: focus.action,
          expectedRevision: focus.expectedRevision,
          inputs: focus.inputs,
          suggestion: focus.suggestion,
        }) !== canonicalJson(pending.intent)
      ) {
        this.updateFocus({ notice: "uncertain" });
        return;
      }
      this.keepDraft(scope.projectId, undefined);
      const snapshot = this.state.focus?.snapshot;
      const observedSuggestion = binding.observedSuggestion;
      binding.observedSuggestion = undefined;
      const profileMatches = snapshot?.currentProfileRevisionId === focus.inputs.profileRevisionId;
      const linkedStage = focus.inputs.stage;
      const observedStage = linkedStage && this.state.stages?.get(linkedStage.stageId)?.snapshot;
      const stageContextKnown =
        linkedStage === null || (!!observedStage && !this.state.reading && !this.state.readFailed);
      // A receipt proves the save. Project it only with current context and preserve any
      // warnings already derived from a snapshot of the same or a newer receipt.
      if (
        observedSuggestion?.focus?.focusId === focus.focusId &&
        binding.focusRevision === focus.revision
      ) {
        this.updateFocus({
          snapshot: {
            ...observedSuggestion,
            stageChanged:
              observedSuggestion.stageChanged ||
              (!!observedStage && observedStage.decisionId !== linkedStage.decisionId),
          },
        });
      } else if (
        snapshot &&
        profileMatches &&
        stageContextKnown &&
        focus.revision > (snapshot.focus?.revision ?? 0) &&
        focus.revision >= binding.focusRevision
      ) {
        const stageChanged =
          (snapshot.stageChanged &&
            sameFocusStage(snapshot.focus?.inputs.stage ?? null, linkedStage)) ||
          (!!observedStage && observedStage.decisionId !== linkedStage.decisionId);
        this.updateFocus({
          snapshot: { ...snapshot, focus, stageChanged, changedFields: [] },
        });
      }
      binding.focusRevision = Math.max(binding.focusRevision, focus.revision);
      this.updateFocus({ notice: "saved" });
      void this.refreshFocus();
    } catch {
      if (current()) this.updateFocus({ notice: "uncertain" });
    } finally {
      if (current()) this.updateFocus({ saving: false });
    }
  }

  reviewCompletion = (): void => {
    const binding = this.binding;
    const stage = this.state.stages?.get("onboarding")?.snapshot;
    const previous = this.state.completion?.draft;
    if (
      !this.current(binding) ||
      !binding.subscriptionId ||
      this.state.reading ||
      this.state.readFailed ||
      stage?.completion?.status !== "ready" ||
      !stage.profileRevisionId ||
      previous?.pending
    )
      return;
    this.keepCompletion(binding.lease.projectId, {
      review: stage.completion,
      stageRevision: stage.revision,
      profileRevisionId: stage.profileRevisionId,
      reason: previous?.reason ?? "",
      questions: previous?.questions ?? "",
      blocked: previous?.blocked ?? false,
    });
  };

  editCompletion = (input: Partial<CompletionInput>): void => {
    const binding = this.binding;
    const draft = this.state.completion?.draft;
    if (!this.current(binding) || !draft || draft.pending) return;
    this.keepCompletion(binding.lease.projectId, { ...draft, ...input });
  };

  cancelCompletion = (): void => {
    const binding = this.binding;
    if (this.current(binding) && !this.state.completion?.draft?.pending)
      this.keepCompletion(binding.lease.projectId, undefined);
  };

  confirmCompletion = (): void => {
    const binding = this.binding;
    const draft = this.state.completion?.draft;
    if (
      !this.current(binding) ||
      !binding.subscriptionId ||
      !draft ||
      draft.pending ||
      draft.blocked ||
      this.state.reading ||
      this.state.readFailed
    )
      return;
    if (!completionMatches(draft, this.state.stages?.get("onboarding")?.snapshot)) {
      this.keepCompletion(binding.lease.projectId, draft, "stale");
      return;
    }
    const reason = draft.reason.trim();
    const remainingConditions = [
      ...new Set([
        ...draft.review.remainingConditions,
        ...draft.questions
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      ]),
    ];
    if (!isStageReason(reason) || !isStageConditions(remainingConditions)) {
      this.keepCompletion(binding.lease.projectId, draft, "invalid");
      return;
    }
    const projectId = binding.lease.projectId;
    this.keepCompletion(projectId, {
      ...draft,
      pending: {
        operationId: this.nextId(),
        payload: {
          projectId,
          stageId: "onboarding",
          expectedRevision: draft.stageRevision,
          completion: {
            profileRevisionId: draft.profileRevisionId,
            references: draft.review.references,
            reason,
            remainingConditions,
            artifacts: [],
          },
        },
      },
    });
    void this.saveCompletion(false);
  };

  reconcileCompletion = (): void => {
    void this.saveCompletion(true);
  };

  private keepCompletion(
    projectId: string,
    draft: CompletionDraft | undefined,
    notice?: CompletionNotice,
  ): void {
    if (draft) this.completionDrafts.set(projectId, draft);
    else this.completionDrafts.delete(projectId);
    this.update({
      completion: {
        ...this.state.completion,
        draft,
        notice,
        saving: this.state.completion?.saving ?? false,
      },
    });
  }

  private async saveCompletion(reconcile: boolean): Promise<void> {
    const binding = this.binding;
    const draft = this.state.completion?.draft;
    if (
      !this.current(binding) ||
      !binding.subscriptionId ||
      !draft?.pending ||
      this.state.completion?.saving
    )
      return;
    const { pending, ...retryDraft } = draft;
    const version = binding.scopeVersion;
    const current = () => this.current(binding) && binding.scopeVersion === version;
    const request = { ...pending.payload, subscriptionId: binding.subscriptionId };
    const { projectId } = request;
    this.update({ completion: { draft, saving: true } });
    try {
      const checked = reconcile
        ? await this.call(binding, () =>
            this.port.readStageReceipt({ ...request, operationId: pending.operationId }),
          )
        : undefined;
      if (!current()) return;
      if (
        checked &&
        (!checked.ok ||
          !researchResultMatches(
            "stage.receipt",
            {
              ...request,
              operationId: pending.operationId,
            },
            checked.value,
          ))
      ) {
        if (!checked.ok && checked.error.code === "operation_conflict")
          this.keepCompletion(projectId, retryDraft, "failed");
        else this.keepCompletion(projectId, draft, "uncertain");
        return;
      }
      const result = checked?.value.receipt
        ? { ok: true as const, value: checked.value.receipt }
        : await this.call(binding, () =>
            this.port.completeResearchStage(pending.operationId, request),
          );
      if (!current()) return;
      if (!result.ok) {
        const code = result.error.code;
        const stale =
          code === "input_changed" || code === "stale_revision" || code === "stage_state_changed";
        if (stale || definitiveSaveErrors.has(code)) {
          this.keepCompletion(projectId, retryDraft, stale ? "stale" : "failed");
          if (stale) {
            this.retry();
            void this.refreshFocus();
          }
        } else this.keepCompletion(projectId, draft, "uncertain");
        return;
      }
      if (!researchResultMatches("stage.complete", request, result.value, pending.operationId)) {
        this.keepCompletion(projectId, draft, "uncertain");
        return;
      }
      this.keepCompletion(projectId, undefined, "saved");
      this.retry();
      void this.refreshFocus();
    } catch {
      if (current()) this.keepCompletion(projectId, draft, "uncertain");
    } finally {
      if (current()) this.update({ completion: { ...this.state.completion, saving: false } });
    }
  }

  retry = (): void => {
    const binding = this.binding;
    if (!this.current(binding)) return;
    binding.stale = true;
    void this.load();
  };

  private current(binding: Binding | undefined): binding is Binding {
    return (
      !!binding &&
      this.binding === binding &&
      !binding.abort.signal.aborted &&
      binding.lease.isCurrent()
    );
  }

  private async call<T>(binding: Binding, request: () => PortCall<T>) {
    if (!this.current(binding)) return failure("stale_generation");
    const { signal } = binding.abort;
    const call = request();
    const cancel = () => {
      call.cancel();
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await call.result;
      return this.current(binding) ? result : failure("stale_generation");
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  private async read(
    binding: Binding,
    input: ResearchInputs["stage.read"],
    current: () => boolean,
  ): Promise<NavigatorStage | undefined> {
    const snapshot = await this.call(binding, () => this.port.readResearchStage(input));
    if (!current()) return;
    if (!snapshot.ok || snapshot.value.projectId !== input.projectId)
      throw new Error("Stage unavailable.");
    if (snapshot.value.revision === 0) return { snapshot: snapshot.value, latest: null };
    const latest = await this.call(binding, () =>
      this.port.readStageDecision({ ...input, revision: snapshot.value.revision }),
    );
    if (!current()) return;
    if (!latest.ok || latest.value.decisionId !== snapshot.value.decisionId)
      throw new Error("Stage record unavailable.");
    return { snapshot: snapshot.value, latest: latest.value };
  }

  private async load(): Promise<void> {
    const binding = this.binding;
    if (!this.current(binding) || !binding.subscriptionId || this.state.reading || !binding.stale)
      return;
    const scope = { projectId: binding.lease.projectId, subscriptionId: binding.subscriptionId };
    const version = binding.scopeVersion;
    const current = () => this.current(binding) && binding.scopeVersion === version;
    const fresh = () => current() && !binding.stale;
    binding.stale = false;
    this.update({ reading: true, readFailed: false });
    try {
      const stages = new Map<ResearchStageId, NavigatorStage>();
      // Leave room on the shared port for the selector and other reads during project opening.
      for (const step of binding.steps) {
        if (!current()) return;
        if (step.kind !== "stage") continue;
        const stage = await this.read(binding, { ...scope, stageId: step.id }, current);
        if (!stage) return;
        stages.set(step.id, stage);
      }
      if (fresh()) this.update({ stages });
    } catch {
      if (fresh()) this.update({ readFailed: true });
    } finally {
      if (this.current(binding)) {
        this.update({ reading: false });
        if (!fresh()) void this.load();
      }
    }
  }

  observeSurface = (listener: (event: NavigatorSurfaceEvent) => void): (() => void) => {
    this.surfaceListeners.add(listener);
    return () => this.surfaceListeners.delete(listener);
  };

  /** The Navigator tab is committed and visible for the current project. */
  committed(lease: ProjectSelectionLease): void {
    this.emit(lease, "committed");
  }

  /** The researcher explicitly activated the Navigator tab. */
  selected(lease: ProjectSelectionLease): void {
    this.emit(lease, "selected");
  }

  private emit(lease: ProjectSelectionLease, kind: NavigatorSurfaceEvent["kind"]): void {
    const binding = this.binding;
    if (!this.current(binding) || binding.lease !== lease) return;
    for (const listener of this.surfaceListeners) listener({ kind, projectId: lease.projectId });
  }
}
