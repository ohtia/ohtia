import { MemoryChangeLine, MemoryReviewLine } from "./project-memory.js";
import { PlanChangeProposal } from "./plan-change-proposal.js";
import { PlanProposal, type PlanCardController } from "./plan-proposal.js";
import { HandoffDivider, HandoffProposal } from "./handoff.js";
import { ConsultationProposal } from "./consultation-proposal.js";
import { SetupProposal } from "./setup-proposal.js";
import { RecoveryFocusBoundary } from "./settings-notices.js";
import { useReplyDetails, type ReplyDetailsPort } from "./reply-details.js";
import { TaskNotice, taskNoticeContent } from "./task-notice.js";
import { MessageComposer } from "./message-composer.js";
import { OnboardingGuidance, OnboardingProposal } from "./onboarding-guidance.js";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  message,
  type CommandBridge,
  type InterfaceLocale,
  type SynthesisSource,
  isSynthesisSources,
  type ReplyAgent,
} from "@ohtia/contracts";
import { MessageMarkdown } from "./research-presentation.js";
import { contributorNames, VoiceLabel } from "./contributor-identity.js";
import { LucideGlyph } from "./iconography.js";
import { Tooltip } from "./layers.js";
import {
  knownConversationAgent,
  type ConversationController,
  type ConversationState,
} from "./conversation-controller.js";
import "./conversation.css";

const subscribeWithoutComposer = () => () => {};
const defaultDraftAgent = () => "virgilio" as const;

function SynthesisReferences({
  sources,
  locale,
  reveal,
}: {
  readonly sources: readonly SynthesisSource[];
  readonly locale: InterfaceLocale;
  readonly reveal: (id: string) => void;
}) {
  const list = new Intl.ListFormat(locale, { style: "long", type: "conjunction" });
  const parts = list.formatToParts(sources.map(({ key }) => key));
  let sourceIndex = 0;
  return (
    <p className="synthesis-references" lang={locale} dir="auto">
      {message(locale, "synthesis.basedOn")}{" "}
      {parts.map((part, index) => {
        const source = part.type === "element" ? sources[sourceIndex++] : undefined;
        if (!source) return <Fragment key={index}>{part.value}</Fragment>;
        const label = `${source.key} · ${contributorNames[source.agentId]}`;
        if (source.state !== "completed")
          return (
            <bdi key={index}>
              {label} ({message(locale, `synthesis.state.${source.state}`)})
            </bdi>
          );
        const id = source.messageId;
        return (
          <a
            className="primitive-link"
            href={`#message-${id}`}
            key={index}
            onClick={(event) => {
              event.preventDefault();
              reveal(id);
            }}
          >
            <bdi>{label}</bdi>
          </a>
        );
      })}
    </p>
  );
}

export function ConversationView({
  state,
  controller,
  locale,
  commands,
  onOpenConnections,
  onOpenAgents,
  sharedReplyAnnouncements = false,
  onboardingGuidance = false,
  onOpenMemory,
  onAddMemory,
  detailsPort,
  sourceRequest,
}: {
  readonly state: ConversationState;
  readonly controller: Pick<ConversationController, "reload" | "loadEarlier"> &
    Partial<
      Pick<
        ConversationController,
        | "readPlanCard"
        | "hasSharedPlanAttention"
        | "readPlanDestinations"
        | "observePlanDestinations"
        | "performPlanChange"
        | "performMemoryUndo"
        | "performPlanAction"
        | "performPlanProgressAction"
        | "composer"
        | "performSetupAction"
        | "performConsultationAction"
        | "performHandoffAction"
        | "observeConsultationDestination"
        | "performTaskAction"
        | "connections"
        | "claimTaskNotice"
        | "readingPositions"
        | "revealMessage"
        | "previewOnboarding"
        | "confirmOnboarding"
        | "pendingOnboarding"
      >
    >;
  readonly locale: InterfaceLocale;
  readonly commands: Pick<CommandBridge, "copyMessage" | "openExternalLink"> &
    Partial<Pick<CommandBridge, "openLink">>;
  readonly onOpenConnections?: () => void;
  readonly onOpenAgents?: (agent?: ReplyAgent) => void;
  readonly sharedReplyAnnouncements?: boolean;
  readonly onboardingGuidance?: boolean;
  readonly onOpenMemory?: () => void;
  readonly onAddMemory?: (source: { messageId: string; researcherText?: string }) => void;
  readonly detailsPort?: ReplyDetailsPort;
  readonly sourceRequest?: { conversationId: string; messageId: string } | undefined;
}) {
  const hasHandoffCard = state.items.some(
    (item) => item.kind === "handoffProposal" && item.state !== "invalid",
  );
  useEffect(() => {
    if (hasHandoffCard) return controller.observeConsultationDestination?.();
  }, [hasHandoffCard, controller.observeConsultationDestination, state.scope.conversationId]);
  const viewport = useRef<HTMLDivElement>(null);
  const statusViewport = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchors = useRef(
    controller.readingPositions ?? new Map<string, { top: number; follow: boolean }>(),
  );
  const anchor = useRef<{ id: string; offset: number } | undefined>(undefined);
  const previous = useRef<string | null>(null);
  const earlierTrigger = useRef<
    { button: HTMLButtonElement; conversation: string | null } | undefined
  >(undefined);
  const [jump, setJump] = useState(false);
  const [target, setTarget] = useState<{ conversationId: string | null; messageId: string } | null>(
    null,
  );
  const id = state.scope.conversationId;
  const handledSource = useRef<typeof sourceRequest>(undefined);
  useEffect(() => {
    if (
      !sourceRequest ||
      sourceRequest === handledSource.current ||
      sourceRequest.conversationId !== id ||
      state.status !== "ready"
    )
      return;
    handledSource.current = sourceRequest;
    setTarget(sourceRequest);
    void controller.revealMessage?.(sourceRequest.messageId).then((found) => {
      if (!found) setTarget((current) => (current === sourceRequest ? null : current));
    });
  }, [sourceRequest, id, state.status, controller.revealMessage]);
  const draftAgent = useSyncExternalStore(
    controller.composer?.subscribe ?? subscribeWithoutComposer,
    controller.composer?.selectedAgent ?? defaultDraftAgent,
  );
  const agentId = knownConversationAgent(state) ?? (id ? undefined : draftAgent);
  const confirmation = useRef({
    id: state.scope.projectId,
    confirmed: state.project ? !!state.project.setupConfirmedAt : null,
  });
  const [setupAnnouncement, setSetupAnnouncement] = useState<{
    readonly title: string;
    readonly language: string | null;
    readonly locale: InterfaceLocale;
  } | null>(null);
  useEffect(() => {
    if (
      confirmation.current.id === state.scope.projectId &&
      confirmation.current.confirmed === false &&
      state.project?.setupConfirmedAt &&
      !state.project.isDevelopment
    )
      setSetupAnnouncement({
        title: state.project.title ?? "",
        language: state.project.documentLanguage,
        locale,
      });
    else if (confirmation.current.id !== state.scope.projectId) setSetupAnnouncement(null);
    confirmation.current = {
      id: state.scope.projectId,
      confirmed: state.project ? !!state.project.setupConfirmedAt : null,
    };
  }, [state.scope.projectId, state.project, locale]);
  useEffect(() => {
    setSetupAnnouncement((current) => (current?.locale === locale ? current : null));
  }, [locale]);
  useEffect(() => {
    if (!setupAnnouncement) return;
    const timer = setTimeout(() => {
      setSetupAnnouncement((current) => (current === setupAnnouncement ? null : current));
    }, 1000);
    return () => {
      clearTimeout(timer);
    };
  }, [setupAnnouncement]);
  // The typed formatter retains catalog word order; each marker receives language-tagged text.
  const setupParts = setupAnnouncement
    ? message(setupAnnouncement.locale, "setup.announcement", { title: "\u0000" }).split("\u0000")
    : [];
  const completion = useRef({ id, count: state.completed });
  const [announcement, setAnnouncement] = useState({ text: "", count: 0 });
  const completedAgent = state.completedAgent ?? agentId;
  useEffect(() => {
    const previous = completion.current;
    if (sharedReplyAnnouncements) return;
    if (previous.id !== id) setAnnouncement({ text: "", count: 0 });
    else if (state.completed > previous.count && completedAgent)
      setAnnouncement({
        text: message(locale, "conversation.replied", {
          agent: contributorNames[completedAgent],
        }),
        count: state.completed,
      });
    completion.current = { id, count: state.completed };
  }, [id, state.completed, completedAgent, locale, sharedReplyAnnouncements]);
  const visibleRunning = state.items.find(
    (item) => item.kind === "task" && (item.state === "running" || item.state === "cancelling"),
  );
  const running =
    state.conversation?.runningTask ??
    (visibleRunning?.kind === "task" ? visibleRunning : undefined);
  const remember = () => {
    const element = viewport.current;
    if (!element || !id) return;
    anchors.current.set(id, { top: element.scrollTop, follow: follow.current });
    const first = [...element.querySelectorAll<HTMLElement>("[data-timeline-id]")].find(
      (item) => item.offsetTop + item.offsetHeight > element.scrollTop,
    );
    anchor.current = first
      ? { id: first.dataset.timelineId ?? "", offset: first.offsetTop - element.scrollTop }
      : undefined;
  };
  const restoreReading = () => {
    const element = viewport.current;
    if (!element || state.status !== "ready" || element.closest("[hidden], [inert]")) return;
    if (previous.current !== id) {
      previous.current = id;
      anchor.current = undefined;
      const saved = id ? anchors.current.get(id) : undefined;
      follow.current = saved?.follow ?? true;
      element.scrollTop = saved?.top ?? element.scrollHeight;
    } else if (follow.current) element.scrollTop = element.scrollHeight;
    else if (anchor.current) {
      const item = [...element.querySelectorAll<HTMLElement>("[data-timeline-id]")].find(
        (item) => item.dataset.timelineId === anchor.current?.id,
      );
      if (item) element.scrollTop = item.offsetTop - anchor.current.offset;
    }
    setJump(!follow.current);
    remember();
  };
  const restore = useRef(restoreReading);
  restore.current = restoreReading;
  useLayoutEffect(() => {
    restore.current();
    if (target && target.conversationId === id) {
      const message = document.getElementById(`message-${target.messageId}`);
      if (
        message &&
        viewport.current?.contains(message) &&
        !viewport.current.closest("[hidden], [inert]")
      ) {
        follow.current = false;
        message.scrollIntoView({ block: "start" });
        message.focus({ preventScroll: true });
        remember();
        setJump(true);
        setTarget(null);
      }
    }
    const trigger = earlierTrigger.current;
    if (!trigger || state.loadingEarlier) return;
    earlierTrigger.current = undefined;
    const active = document.activeElement;
    if (
      trigger.conversation === id &&
      state.next === null &&
      state.status === "ready" &&
      (active === trigger.button || active === document.body) &&
      !viewport.current?.closest("[hidden], [inert]")
    )
      viewport.current?.focus({ preventScroll: true });
  });
  useEffect(() => {
    const element = viewport.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      restore.current();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [state.status]);
  const planController: PlanCardController | null =
    controller.readPlanCard &&
    controller.readPlanDestinations &&
    controller.observePlanDestinations &&
    controller.performPlanAction &&
    controller.connections
      ? {
          readPlanCard: controller.readPlanCard,
          readPlanDestinations: controller.readPlanDestinations,
          observePlanDestinations: controller.observePlanDestinations,
          performPlanAction: controller.performPlanAction,
          ...(controller.performPlanProgressAction
            ? { performPlanProgressAction: controller.performPlanProgressAction }
            : {}),
          ...(controller.hasSharedPlanAttention
            ? { hasSharedPlanAttention: controller.hasSharedPlanAttention }
            : {}),
          connections: controller.connections,
        }
      : null;
  const reveal = (messageId: string) => {
    const request = { conversationId: id, messageId };
    setTarget(request);
    void controller.revealMessage?.(messageId).then((found) => {
      if (!found) setTarget((current) => (current === request ? null : current));
    });
  };
  const notice = (text: string, danger = false) => (
    <div
      className={`conversation-notice ${danger ? "danger" : "attention"}`}
      role={danger ? "alert" : "status"}
    >
      <LucideGlyph name={danger ? "octagon-alert" : "triangle-alert"} size={16} />
      <span>{text}</span>
    </div>
  );
  return (
    <RecoveryFocusBoundary
      className="conversation-view"
      onRecover={() => {
        const target = viewport.current ?? statusViewport.current;
        target?.focus();
      }}
    >
      {state.status !== "ready" ? (
        <div
          className="conversation-status-scroll"
          ref={statusViewport}
          role="region"
          tabIndex={0}
          aria-label={message(locale, "command.panels.chat")}
        >
          {state.status === "unavailable" ? (
            notice(message(locale, "conversation.unavailable"))
          ) : state.status === "failed" ? (
            <div className="conversation-state">
              {notice(message(locale, "conversation.failed"), true)}
              <button type="button" className="primitive-button" onClick={controller.reload}>
                {message(locale, "conversation.reload")}
              </button>
            </div>
          ) : (
            <div className="conversation-state" aria-busy="true">
              <p role="status">{message(locale, "conversation.loading")}</p>
              <div className="conversation-skeleton" aria-hidden="true">
                <span />
                <span />
                <span />
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="conversation-content">
          <div
            className="conversation-timeline"
            ref={viewport}
            tabIndex={0}
            role="region"
            aria-label={message(locale, "command.panels.chat")}
            onScroll={() => {
              const element = viewport.current;
              if (!element) return;
              follow.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
              setJump(!follow.current);
              remember();
            }}
          >
            {state.next && (
              <div className="conversation-earlier">
                {state.failedEarlier && notice(message(locale, "conversation.earlierFailed"), true)}
                <button
                  type="button"
                  className="primitive-button"
                  disabled={state.loadingEarlier}
                  onClick={(event) => {
                    earlierTrigger.current = { button: event.currentTarget, conversation: id };
                    remember();
                    controller.loadEarlier();
                  }}
                >
                  {message(locale, "conversation.earlier")}
                </button>
                <p role="status">
                  {state.loadingEarlier ? message(locale, "conversation.earlierLoading") : ""}
                </p>
              </div>
            )}
            {!state.items.some(
              (item) =>
                item.kind === "message" ||
                item.kind === "memoryChange" ||
                item.kind === "setupProposal" ||
                item.kind === "consultation" ||
                item.kind === "handoffProposal" ||
                item.kind === "planChangeProposal" ||
                item.kind === "handoffDivider" ||
                item.kind === "plan",
            ) &&
              state.replies.size === 0 && (
                <p className="conversation-empty">
                  {message(
                    locale,
                    state.project && !state.project.setupConfirmedAt
                      ? "setup.empty"
                      : !id && state.scope.projectId
                        ? agentId === "josefa"
                          ? "agentSelector.emptyJosefa"
                          : "history.empty"
                        : "conversation.empty",
                  )}
                </p>
              )}
            {state.items.map((item) => {
              if (item.kind === "memoryChange")
                return (
                  <MemoryChangeLine
                    key={item.id}
                    item={item}
                    locale={locale}
                    undo={controller.performMemoryUndo}
                    openMemory={onOpenMemory}
                    showVoice={
                      !state.items.some(
                        (other) =>
                          other.id !== item.id &&
                          other.position === item.position &&
                          (other.kind === "message" ||
                            other.kind === "plan" ||
                            other.kind === "consultation" ||
                            other.kind === "handoffProposal" ||
                            other.kind === "planChangeProposal"),
                      )
                    }
                  />
                );
              if (item.kind === "memoryReview")
                return <MemoryReviewLine key={item.id} item={item} locale={locale} />;
              if (item.kind === "handoffDivider")
                return (
                  <div key={item.id} data-timeline-id={item.id}>
                    <HandoffDivider agent={item.agentId} locale={locale} />
                  </div>
                );
              if (item.kind === "handoffProposal")
                return controller.performHandoffAction ? (
                  <div key={item.id} data-timeline-id={item.id}>
                    <HandoffProposal
                      proposal={item}
                      note={
                        state.texts.get(item.id) ?? (typeof item.note === "string" ? item.note : "")
                      }
                      hasText={state.items.some(
                        (saved) => saved.kind === "message" && saved.taskId === item.taskId,
                      )}
                      controller={{ performHandoffAction: controller.performHandoffAction }}
                      documentLanguage={state.project?.documentLanguage}
                      service={
                        controller.connections?.find(
                          ({ id }) => id === state.consultationDestination,
                        )?.displayName
                      }
                      locale={locale}
                    />
                  </div>
                ) : null;
              if (item.kind === "planChangeProposal")
                return controller.performPlanChange ? (
                  <div key={item.id} data-timeline-id={item.id}>
                    <PlanChangeProposal
                      proposal={item}
                      preview={state.planChanges?.get(item.id)}
                      locale={locale}
                      texts={state.texts}
                      language={state.project?.documentLanguage ?? ""}
                      hasText={state.items.some(
                        (saved) =>
                          saved.kind === "message" &&
                          saved.position === item.position &&
                          saved.taskId === item.taskId,
                      )}
                      connectionName={(id) =>
                        controller.connections?.find((route) => route.id === id)?.displayName ?? id
                      }
                      decide={controller.performPlanChange}
                    />
                  </div>
                ) : null;
              if (item.kind === "plan")
                return planController ? (
                  <div key={item.id} data-timeline-id={item.id}>
                    <PlanProposal
                      proposal={item}
                      locale={locale}
                      controller={planController}
                      {...(state.pauses ? { pauses: state.pauses } : {})}
                      {...(onOpenConnections ? { onOpenConnections } : {})}
                      {...(onOpenAgents ? { onOpenAgents } : {})}
                      revealResult={reveal}
                      hasText={state.items.some(
                        (saved) =>
                          saved.kind === "message" &&
                          saved.agentId === "virgilio" &&
                          saved.position === item.position &&
                          saved.taskId === item.taskId,
                      )}
                      openExternalLink={commands.openExternalLink}
                    />
                  </div>
                ) : null;
              if (item.kind === "consultation")
                return controller.performConsultationAction &&
                  controller.observeConsultationDestination &&
                  controller.connections ? (
                  <div key={item.id} data-timeline-id={item.id}>
                    <ConsultationProposal
                      proposal={item}
                      request={
                        state.texts.get(item.id) ??
                        (typeof item.request === "string" ? item.request : "")
                      }
                      destination={state.consultationDestination}
                      locale={locale}
                      controller={{
                        performConsultationAction: controller.performConsultationAction,
                        observeConsultationDestination: controller.observeConsultationDestination,
                        connections: controller.connections,
                      }}
                      hasText={state.items.some(
                        (saved) =>
                          saved.kind === "message" &&
                          saved.agentId === "virgilio" &&
                          saved.taskId === item.taskId,
                      )}
                      openExternalLink={commands.openExternalLink}
                    />
                  </div>
                ) : null;
              if (item.kind === "setupProposal")
                return controller.composer && controller.performSetupAction ? (
                  <div key={item.id} data-timeline-id={item.id}>
                    <SetupProposal
                      proposal={item}
                      state={state}
                      controller={{
                        composer: controller.composer,
                        performSetupAction: controller.performSetupAction,
                      }}
                      locale={locale}
                      hasText={state.items.some(
                        (saved) =>
                          saved.kind === "message" &&
                          saved.authorKind === "agent" &&
                          saved.taskId === item.taskId,
                      )}
                    />
                  </div>
                ) : null;
              const streaming =
                item.kind === "task" &&
                (item.state === "running" || item.state === "cancelling") &&
                !state.items.some((saved) => saved.kind === "message" && saved.taskId === item.id);
              if (item.kind === "task") {
                const saved = state.items.find(
                  (saved) => saved.kind === "message" && saved.taskId === item.id,
                );
                const text = state.replies.get(item.id)?.text ?? "";
                const connection = controller.connections?.find((c) => c.id === item.connection);
                if (
                  !connection ||
                  (!text &&
                    !item.onboardingAdjustment &&
                    !taskNoticeContent(item, locale, connection, !!saved, undefined))
                )
                  return null;
                const announcedOnPlan =
                  !!planController &&
                  item.synthesisPlanId !== undefined &&
                  state.items.some(
                    (entry) => entry.kind === "plan" && entry.id === item.synthesisPlanId,
                  );
                return (
                  <article
                    key={item.id}
                    data-timeline-id={item.id}
                    className="conversation-message agent"
                  >
                    {item.consultation && !text && !saved && (
                      <VoiceLabel
                        identity={{ kind: "ai", contributor: item.agentId, definitionVersion: "1" }}
                        locale={locale}
                      />
                    )}
                    {streaming && text && (
                      <>
                        <VoiceLabel
                          identity={{
                            kind: "ai",
                            contributor: item.agentId,
                            definitionVersion: "1",
                          }}
                          locale={locale}
                        />
                        {(item.consultation || item.synthesis) && (
                          <p className="consultation-caption">
                            {message(
                              locale,
                              item.synthesis ? "synthesis.caption" : "consultation.caption",
                            )}
                          </p>
                        )}
                        <div
                          className="conversation-text"
                          aria-busy="true"
                          lang={item.language ?? ""}
                          dir="auto"
                        >
                          <MessageMarkdown
                            text={text}
                            locale={locale}
                            language={item.language ?? undefined}
                            openExternalLink={commands.openExternalLink}
                          />
                        </div>
                        <div className="conversation-writing" aria-hidden="true">
                          <LucideGlyph name="pen-line" size={16} />
                          {message(locale, "conversation.writing", {
                            agent: contributorNames[item.agentId],
                          })}
                        </div>
                      </>
                    )}
                    <TaskNotice
                      announce={(signature) =>
                        (controller.claimTaskNotice?.(item.id, item.revision, signature) ??
                          false) &&
                        !announcedOnPlan
                      }
                      task={item}
                      locale={locale}
                      connection={connection}
                      hasText={!!saved || !!text}
                      details={
                        detailsPort &&
                        state.scope.projectId &&
                        !item.replyMessageId &&
                        !saved &&
                        (item.state === "failed" ||
                          item.state === "cancelled" ||
                          item.state === "uncertain")
                          ? {
                              port: detailsPort,
                              projectId: state.scope.projectId,
                              taskId: item.id,
                              service: connection.displayName,
                            }
                          : undefined
                      }
                      latest={
                        item.consultation || item.synthesis
                          ? !item.superseded && !item.synthesisStopped
                          : state.conversation?.latestReplyTaskId === item.id
                      }
                      // Only tasks accepted before the document language was confirmed are setup tasks.
                      previousOwner={
                        !item.consultation &&
                        !item.synthesis &&
                        state.conversation?.ownerPosition &&
                        item.position < state.conversation.ownerPosition
                          ? state.conversation.agentId
                          : undefined
                      }
                      setupFinal={
                        item.language === null &&
                        !!state.project?.setupConfirmedAt &&
                        !state.project.isDevelopment
                      }
                      runningAgent={
                        running && running.id !== item.id
                          ? contributorNames[running.agentId]
                          : undefined
                      }

                      {...(state.pauses ? { pauses: state.pauses } : {})}
                      controller={{
                        performTaskAction: (id, action, task) =>
                          controller.performTaskAction
                            ? controller.performTaskAction(id, action, task)
                            : Promise.reject(new Error("Task actions unavailable.")),
                      }}
                      commands={{ openLink: commands.openLink ?? (() => Promise.resolve(false)) }}
                      {...(onOpenConnections ? { onOpenConnections } : {})}
                      {...(onOpenAgents ? { onOpenAgents } : {})}
                    />
                    {item.onboardingAdjustment && (
                      <OnboardingProposal task={item} locale={locale} />
                    )}
                  </article>
                );
              }
              const sources = isSynthesisSources(item.synthesisSources)
                ? item.synthesisSources
                : state.synthesisSources?.get(item.id);
              const researcher = item.authorKind === "researcher";
              const agent = item.agentId;
              return (
                <article
                  key={item.id}
                  id={`message-${item.id}`}
                  tabIndex={-1}
                  data-timeline-id={item.id}
                  className={`conversation-message ${researcher ? "researcher" : "agent"}`}
                  aria-label={agent ? contributorNames[agent] : message(locale, "conversation.you")}
                  aria-busy={streaming || undefined}
                >
                  {agent && (
                    <VoiceLabel
                      identity={{ kind: "ai", contributor: agent, definitionVersion: "1" }}
                      locale={locale}
                    />
                  )}
                  {item.planContribution && (
                    <p className="consultation-caption">
                      <a
                        className="primitive-link"
                        href={`#message-${item.planContribution.planId}`}
                        onClick={(event) => {
                          if (controller.revealMessage && item.planContribution) {
                            event.preventDefault();
                            reveal(item.planContribution.planId);
                          }
                        }}
                      >
                        {message(locale, "plan.result", { key: item.planContribution.key })}
                      </a>
                    </p>
                  )}
                  {(item.consultation || item.synthesisSources) && (
                    <p className="consultation-caption">
                      {message(
                        locale,
                        item.synthesisSources ? "synthesis.caption" : "consultation.caption",
                      )}
                    </p>
                  )}
                  <div className="conversation-text" lang={item.language ?? ""} dir="auto">
                    <MessageMarkdown
                      text={state.texts.get(item.id) ?? ""}
                      locale={locale}
                      language={item.language ?? undefined}
                      openExternalLink={commands.openExternalLink}
                    />
                  </div>
                  {sources && (
                    <SynthesisReferences sources={sources} locale={locale} reveal={reveal} />
                  )}
                  <SavedMessageActions
                    key={`${id ?? ""}/${item.id}`}
                    messageId={item.id}
                    locale={locale}
                    commands={commands}
                    details={
                      detailsPort && state.scope.projectId && agent && item.taskId
                        ? {
                            port: detailsPort,
                            projectId: state.scope.projectId,
                            taskId: item.taskId,
                            connections: controller.connections,
                          }
                        : undefined
                    }
                    {...(state.project?.setupConfirmedAt && onAddMemory
                      ? {
                          onAddMemory: () => {
                            onAddMemory({
                              messageId: item.id,
                              ...(researcher
                                ? { researcherText: state.texts.get(item.id) ?? "" }
                                : {}),
                            });
                          },
                        }
                      : {})}
                    {...(researcher && controller.composer
                      ? {
                          onReuse: () => controller.composer?.reuse(state.texts.get(item.id) ?? ""),
                        }
                      : {})}
                  />
                </article>
              );
            })}
          </div>
          <div className="conversation-jump-place">
            {jump && (
              <Tooltip label={message(locale, "conversation.latest")}>
                <button
                  type="button"
                  className="conversation-jump"
                  aria-label={message(locale, "conversation.latest")}
                  onClick={() => {
                    follow.current = true;
                    if (viewport.current)
                      viewport.current.scrollTop = viewport.current.scrollHeight;
                    setJump(false);
                    remember();
                  }}
                >
                  <LucideGlyph name="arrow-down" size={20} />
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      )}
      {controller.composer && agentId && (
        <MessageComposer
          key={state.scope.conversationId}
          controller={controller.composer}
          locale={locale}
          agentId={agentId}
        />
      )}
      {onboardingGuidance &&
        state.project?.setupConfirmedAt &&
        state.scope.projectId &&
        state.scope.conversationId &&
        state.researchScopeReady &&
        state.researchSubscriptionId &&
        agentId === "virgilio" &&
        controller.previewOnboarding &&
        controller.confirmOnboarding &&
        controller.pendingOnboarding && (
          <OnboardingGuidance
            key={state.researchSubscriptionId}
            projectId={state.scope.projectId}
            conversationId={state.scope.conversationId}
            locale={locale}
            controller={{
              previewOnboarding: controller.previewOnboarding,
              confirmOnboarding: controller.confirmOnboarding,
              pendingOnboarding: controller.pendingOnboarding,
            }}
          />
        )}
      <p className="primitive-announcement" role="status" aria-live="polite" aria-atomic="true">
        <span key={announcement.count}>{announcement.text}</span>
      </p>
      <p
        className="primitive-announcement setup-confirmation"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        lang={locale}
      >
        {setupAnnouncement?.locale === locale &&
          setupParts.map((part, index) => (
            <Fragment key={index}>
              {index > 0 && (
                <bdi lang={setupAnnouncement.language ?? ""}>{setupAnnouncement.title}</bdi>
              )}
              {part}
            </Fragment>
          ))}
      </p>
    </RecoveryFocusBoundary>
  );
}

function SavedMessageActions({
  messageId,
  locale,
  commands,
  onReuse,
  onAddMemory,
  details,
}: {
  readonly details?: import("./reply-details.js").DetailsSource | undefined;
  readonly onAddMemory?: () => void;
  readonly onReuse?: () => void;
  readonly messageId: string;
  readonly locale: InterfaceLocale;
  readonly commands: Pick<CommandBridge, "copyMessage">;
}) {
  const disclosure = useReplyDetails(locale, details);
  const [status, setStatus] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const pending = useRef(false);
  const alive = useRef(true);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (feedbackTimer.current !== undefined) clearTimeout(feedbackTimer.current);
    };
  }, []);
  async function copy() {
    if (pending.current) return;
    pending.current = true;
    if (feedbackTimer.current !== undefined) clearTimeout(feedbackTimer.current);
    feedbackTimer.current = undefined;
    setStatus("copying");
    let copied = false;
    try {
      copied = await commands.copyMessage(messageId);
    } catch {
      /* The failure notice offers manual copying. */
    }
    pending.current = false;
    if (!alive.current) return;
    setStatus(copied ? "copied" : "failed");
    if (copied)
      feedbackTimer.current = setTimeout(() => {
        feedbackTimer.current = undefined;
        setStatus("idle");
      }, 5000);
  }
  return (
    <div className="conversation-saved-actions" lang={locale} dir="auto">
      <div className="conversation-actions">
        <Tooltip label={message(locale, "conversation.copyMessage")}>
          <button
            type="button"
            className="primitive-button primitive-quiet"
            aria-label={message(locale, "conversation.copyMessage")}
            aria-disabled={status === "copying" || undefined}
            onClick={() => {
              void copy();
            }}
          >
            <LucideGlyph name="copy" size={16} />
          </button>
        </Tooltip>
        {disclosure.button}
        {onReuse && (
          <Tooltip label={message(locale, "composer.reuse")}>
            <button
              type="button"
              className="primitive-button primitive-quiet"
              aria-label={message(locale, "composer.reuse")}
              onClick={onReuse}
            >
              <LucideGlyph name="text-cursor-input" size={16} />
            </button>
          </Tooltip>
        )}
        {onAddMemory && (
          <Tooltip label={message(locale, "memory.addEntry")}>
            <button
              type="button"
              className="primitive-button primitive-quiet"
              aria-label={message(locale, "memory.addEntry")}
              onClick={onAddMemory}
            >
              <LucideGlyph name="notebook-pen" size={16} />
            </button>
          </Tooltip>
        )}
        <span className="conversation-copy-status" role="status" aria-atomic="true">
          {status === "copied" && (
            <>
              <LucideGlyph name="clipboard-check" size={16} />
              {message(locale, "conversation.copied")}
            </>
          )}
        </span>
      </div>
      {disclosure.panel}
      {status === "failed" && (
        <div className="conversation-notice danger" role="alert">
          <LucideGlyph name="octagon-alert" size={16} />
          <span>{message(locale, "conversation.copyFailed")}</span>
        </div>
      )}
    </div>
  );
}
