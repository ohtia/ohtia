import {
  listManuscripts,
  readManuscript,
  readManuscriptPart,
  readManuscriptReceipt,
} from "./manuscript-revisions.js";
import {
  listPrivateNotes,
  privateNoteRevisionCount,
  readPrivateNote,
  readPrivateNotePart,
  readPrivateNoteReceipt,
} from "./private-notes.js";
import { inferenceModelUnavailable } from "./agent-preferences.js";
import { listProviderModels, readAgentPreferences } from "./agent-preferences.js";
import {
  listPlanEvents,
  planRevisions,
  readPlan,
  readPlanText,
  synthesisSources,
} from "./plan-coordination.js";
import {
  readPlanChangePart,
  readPlanChangePreview,
  readPlanChangeTimelineItem,
} from "./plan-change-reads.js";
import { handoffBoundary, returnableMessages, type HandoffRow } from "./handoffs.js";
import { planInvalidReason } from "./plan-proposals.js";
import {
  profileReviewSequence,
  readProfileReview,
  readProfileReviewReceipt,
} from "./profile-reviews.js";
import { consultationRetryFits } from "./work-limits.js";
import { sql, type Kysely } from "kysely";
import {
  failure,
  isOnboardingAdjustment,
  isReplyAgent,
  conversationPreviewPrefixLimit,
  handoffSelectionPageSize,
  type HandoffSelectionPage,
  type ConversationSummary,
  encodeEnvelope,
  splitText,
  type Outcome,
  type Request,
  type ResearchEvent,
  type ResearchScope,
  type TimelineItem,
  consultationInvalidReasons,
  type ConsultationInvalidReason,
  type ServiceConnections,
} from "@ohtia/contracts";
import {
  bytes,
  conversationRecord,
  conversationSummaries,
  projectRecord,
  identifier,
  type ConversationRow,
  type ResearchSchema,
} from "./research.js";
import { TaskTransaction, currentPauses, type TaskContext } from "./tasks.js";
import { recordedOperationPolicy, replyAgent } from "./operations.js";
import { conversationAttention, type ResearchAttention } from "./research-attention.js";
import { taskPosition } from "./research-task-position.js";
import { setupRevision } from "./project-setup.js";
import {
  listProjectMemory,
  memoryRevision,
  readMemoryHistory,
  readMemoryText,
} from "./project-memory.js";
import { readReplyDetails } from "./reply-details.js";
import { storedText } from "./research-text.js";
import {
  currentProfileNumber,
  readProfile,
  readProfilePart,
  readProfileReceipt,
} from "./thesis-profile.js";

import { focusRevision, readFocus, readFocusReceipt } from "./research-focus.js";
import {
  readStage,
  readStageHistory,
  readStageReceipt,
  stageProjectOrder,
} from "./research-stage.js";

/** Test the actual envelope as well as its payload: containers, node count, strings and bytes compose. */
export function fitsResearchResult(request: Request, value: unknown): boolean {
  return encodeEnvelope({ ...request, kind: "result", payload: { ok: true, value } }).ok;
}
const cursorOf = ({ position, rank, id }: TimelineItem) => ({ position, rank, id });
async function exists(db: Kysely<ResearchSchema>, conversationId: string): Promise<boolean> {
  return !!(await db
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", bytes(conversationId))
    .executeTakeFirst());
}
// Model proposals and the explicit development run have an identifiable chat position.
const visibleIntervention = sql<boolean>`(i.proposed_by_attempt_id IS NOT NULL OR EXISTS (
  SELECT 1 FROM command_receipts r WHERE r.operation_id=i.decided_by_operation_id
    AND r.command='development.runPlan'))`;
const interventionPosition = sql<number | null>`coalesce(t.reply_position,
  (SELECT min(m.position) FROM messages m WHERE m.conversation_id=i.conversation_id))`;

function proposalRevision({ state }: Pick<HandoffRow, "state">) {
  return state === "proposed" || state === "invalid" ? 1 : 2;
}

async function timelineItem(
  db: Kysely<ResearchSchema>,
  conversationId: string,
  id: string,
  context: TaskContext,
): Promise<TimelineItem | undefined> {
  const memoryChange = await db
    .selectFrom("memory_reply_changes as c")
    .innerJoin("tasks as t", "t.id", "c.task_id")
    .select([
      "c.task_id",
      "t.reply_position",
      "c.added",
      "c.edited",
      "c.merged",
      "c.withdrawn",
      "c.rejected",
      "c.undo_operation_id",
    ])
    .where("c.id", "=", bytes(id))
    .where("t.conversation_id", "=", bytes(conversationId))
    .executeTakeFirst();
  if (memoryChange) {
    const { task_id, reply_position, undo_operation_id, ...counts } = memoryChange;
    if (reply_position === null) throw new Error("Memory change lacks its reply position.");
    return {
      id,
      kind: "memoryChange",
      rank: 3,
      revision: undo_operation_id ? 2 : 1,
      taskId: identifier(task_id),
      position: reply_position,
      canUndo:
        !undo_operation_id && counts.added + counts.edited + counts.merged + counts.withdrawn > 0,
      ...counts,
    };
  }
  const memoryReview = await db
    .selectFrom("memory_reply_reviews as r")
    .innerJoin("tasks as t", "t.id", "r.task_id")
    .select(["t.id", "t.reply_position"])
    .where("r.id", "=", bytes(id))
    .where("t.conversation_id", "=", bytes(conversationId))
    .executeTakeFirst();
  if (memoryReview) {
    if (memoryReview.reply_position === null)
      throw new Error("Memory review lacks its reply position.");
    return {
      id,
      kind: "memoryReview",
      rank: 4,
      revision: 1,
      taskId: identifier(memoryReview.id),
      position: memoryReview.reply_position,
    };
  }
  const row = await db
    .selectFrom("messages")
    .leftJoin("tasks", "tasks.id", "messages.task_id")
    .selectAll("messages")
    .select([
      "tasks.document_language as language",
      "tasks.kind as task_kind",
      "tasks.operation as operation",
      "tasks.contribution_id as contribution_id",
    ])
    .where("messages.conversation_id", "=", bytes(conversationId))
    .where("messages.id", "=", bytes(id))
    .executeTakeFirst();
  if (row) {
    if (row.agent_id !== null && !isReplyAgent(row.agent_id))
      throw new Error("Unknown reply author.");
    const node =
      row.task_kind === "contribution" && row.contribution_id
        ? await db
            .selectFrom("contributions as c")
            .innerJoin("interventions as i", "i.id", "c.intervention_id")
            .select(["c.plan_key", "c.intervention_id"])
            .where("c.id", "=", row.contribution_id)
            .where(visibleIntervention)
            .executeTakeFirst()
        : undefined;
    const sources =
      row.task_id && row.operation === "contribution_synthesis"
        ? await synthesisSources(db, row.task_id)
        : undefined;
    const sourceText = sources && storedText(JSON.stringify(sources), `synthesis_sources_${id}`);
    return {
      id,
      kind: "message",
      ...(node?.plan_key
        ? { planContribution: { planId: identifier(node.intervention_id), key: node.plan_key } }
        : {}),
      ...(row.task_kind === "consultation" ? ({ consultation: true } as const) : {}),
      ...(sources
        ? { synthesisSources: typeof sourceText === "object" ? sourceText : sources }
        : {}),
      rank: 1,
      revision: 1,
      position: row.position,
      authorKind: row.author_kind,
      agentId: row.agent_id,
      taskId: row.task_id ? identifier(row.task_id) : null,
      content: storedText(row.content, `message_${id}`),
      language: row.author_kind === "agent" ? row.language : null,
      ending: row.ending,
    };
  }
  const proposal = await db
    .selectFrom("project_setup_proposals as p")
    .innerJoin("tasks as t", "t.id", "p.task_id")
    .selectAll("p")
    .select("t.reply_position")
    .where("t.conversation_id", "=", bytes(conversationId))
    .where("p.id", "=", bytes(id))
    .executeTakeFirst();
  if (proposal && proposal.reply_position !== null)
    return {
      id,
      kind: "setupProposal",
      rank: 2,
      position: proposal.reply_position,
      revision: setupRevision(proposal),
      taskId: identifier(proposal.task_id),
      title: storedText(proposal.title, `setup_title_${id}`),
      documentLanguage: storedText(proposal.document_language, `setup_language_${id}`),
      state: proposal.state,
      invalidReason: proposal.invalid_reason,
    };
  const plan = await db
    .selectFrom("interventions as i")
    .leftJoin("attempts as a", "a.id", "i.proposed_by_attempt_id")
    .leftJoin("tasks as t", "t.id", "a.task_id")
    .innerJoin("projects as p", "p.id", "i.project_id")
    .select([
      "i.state",
      "i.invalid_reason",
      "i.revision",
      "t.id as taskId",
      "p.document_language",
      interventionPosition.as("position"),
    ])
    .where("i.kind", "=", "plan")
    .where(visibleIntervention)
    .where("i.conversation_id", "=", bytes(conversationId))
    .where("i.id", "=", bytes(id))
    .executeTakeFirst();
  if (plan && plan.position !== null)
    return {
      id,
      kind: "plan",
      rank: 2,
      revision: plan.revision,
      position: plan.position,
      taskId: plan.taskId ? identifier(plan.taskId) : null,
      language: plan.document_language,
      state: plan.state,
      invalidReason: plan.state === "invalid" ? planInvalidReason(plan.invalid_reason) : null,
    };
  const consultation = await db
    .selectFrom("interventions as i")
    .innerJoin("attempts as a", "a.id", "i.proposed_by_attempt_id")
    .innerJoin("tasks as origin", "origin.id", "a.task_id")
    .leftJoin("contributions as c", "c.intervention_id", "i.id")
    .leftJoin("tasks as initial", (join) =>
      join.onRef("initial.contribution_id", "=", "c.id").on("initial.replaces_task_id", "is", null),
    )
    .select([
      "i.state",
      "i.invalid_reason",
      "i.revision",
      "origin.id as taskId",
      "origin.reply_position",
      "origin.document_language",
      "c.agent_id",
      "c.request",
      "c.reason",
      "initial.connection",
    ])
    .where("i.conversation_id", "=", bytes(conversationId))
    .where("i.kind", "=", "consultation")
    .where("i.id", "=", bytes(id))
    .executeTakeFirst();
  if (consultation && consultation.reply_position !== null) {
    if (consultation.agent_id !== null && consultation.agent_id !== "josefa")
      throw new Error("Unknown consultation agent.");
    if (
      consultation.invalid_reason !== null &&
      !consultationInvalidReasons.includes(consultation.invalid_reason as ConsultationInvalidReason)
    )
      throw new Error("Unknown consultation invalid reason.");
    return {
      id,
      kind: "consultation",
      rank: 2,
      revision: consultation.revision,
      position: consultation.reply_position,
      taskId: identifier(consultation.taskId),
      language: consultation.document_language,
      state: consultation.state,
      invalidReason: consultation.invalid_reason as ConsultationInvalidReason | null,
      agentId: consultation.agent_id,
      request:
        consultation.request === null
          ? null
          : storedText(consultation.request, `consultation_${id}`),
      reason: consultation.reason,
      connection: consultation.connection,
    };
  }
  // The originating attempt identifies the divider so the accepted card keeps its own ID.
  const change = await readPlanChangeTimelineItem(db, conversationId, id);
  if (change) return change;
  const handoff = await db
    .selectFrom("handoffs as h")
    .leftJoin("attempts as a", "a.id", "h.proposed_by_attempt_id")
    .leftJoin("tasks as t", "t.id", "a.task_id")
    .selectAll("h")
    .select(["t.id as taskId", "t.reply_position"])
    .where("h.conversation_id", "=", bytes(conversationId))
    .where((eb) =>
      eb.or([eb("h.id", "=", bytes(id)), eb("h.proposed_by_attempt_id", "=", bytes(id))]),
    )
    .executeTakeFirst();
  if (handoff) {
    if (
      handoff.state === "accepted" &&
      handoff.position !== null &&
      handoff.to_agent_id &&
      identifier(handoff.proposed_by_attempt_id ?? handoff.id) === id
    )
      return {
        id,
        kind: "handoffDivider",
        rank: 1,
        revision: 1,
        position: handoff.position,
        agentId: handoff.to_agent_id,
      };
    if (handoff.taskId && handoff.reply_position !== null && identifier(handoff.id) === id)
      return {
        id,
        kind: "handoffProposal",
        rank: 2,
        revision: proposalRevision(handoff),
        position: handoff.reply_position,
        taskId: identifier(handoff.taskId),
        expectedOwnerRevision: handoff.expected_owner_revision,
        state: handoff.state,
        invalidReason: handoff.invalid_reason,
        note: handoff.state === "invalid" ? null : storedText(handoff.note, `handoff_${id}`),
        reason: handoff.state === "invalid" ? null : handoff.reason,
      };
    return undefined;
  }
  const task = await db
    .selectFrom("tasks as t")
    .selectAll("t")
    .select(taskPosition.as("position"))
    .where("t.conversation_id", "=", bytes(conversationId))
    .where((eb) =>
      eb.or([
        eb("t.kind", "in", ["reply", "consultation"]),
        eb.and([
          eb("t.operation", "=", "contribution_synthesis"),
          eb("t.reply_position", "is not", null),
        ]),
      ]),
    )
    .where("t.id", "=", bytes(id))
    .executeTakeFirst();
  if (!task) return undefined;
  const transaction = new TaskTransaction(db, context);
  const retryNotBeforeAt =
    task.state === "queued" ? await transaction.retryNotBefore(task.connection) : undefined;
  const providerMessage = context.providerMessages?.get(id);
  const attempt = await db
    .selectFrom("attempts")
    .selectAll()
    .where("task_id", "=", task.id)
    .orderBy("attempt_number", "desc")
    .executeTakeFirst();
  const replacement = await db
    .selectFrom("tasks")
    .select("id")
    .where("replaces_task_id", "=", task.id)
    .executeTakeFirst();
  const saved = await db
    .selectFrom("messages")
    .select("id")
    .where("task_id", "=", task.id)
    .executeTakeFirst();
  const policy = recordedOperationPolicy(task.operation, task.policy_version);
  if (!policy) throw new Error("Task policy unavailable.");
  const onboarding =
    task.operation === "direct_guidance"
      ? await db
          .selectFrom("onboarding_guidance as g")
          .leftJoin("onboarding_guidance_adjustments as a", "a.task_id", "g.task_id")
          .select(["g.task_id", "g.profile_revision_id", "a.id", "a.attempt_id", "a.proposal"])
          .where("g.task_id", "=", task.id)
          .executeTakeFirst()
      : undefined;
  const adjustment: unknown = onboarding?.proposal ? JSON.parse(onboarding.proposal) : undefined;
  const synthesis =
    task.kind === "synthesis"
      ? await db
          .selectFrom("continuations")
          .select(["stopped", "intervention_id"])
          .where("task_id", "=", task.id)
          .executeTakeFirst()
      : undefined;
  const modelUnavailable =
    task.blocking_reason === "configuration_unavailable"
      ? await inferenceModelUnavailable(db, context.connections, task)
      : undefined;
  return {
    id,
    kind: "task",
    rank: 3,
    ...(onboarding ? { onboarding: true as const } : {}),
    ...(onboarding?.id && onboarding.attempt_id && isOnboardingAdjustment(adjustment)
      ? {
          onboardingAdjustment: {
            id: identifier(onboarding.id),
            attemptId: identifier(onboarding.attempt_id),
            profileRevisionId: onboarding.profile_revision_id
              ? identifier(onboarding.profile_revision_id)
              : null,
            adjustment,
          },
        }
      : {}),
    revision: task.state_revision,
    position: task.position,
    ...(task.kind === "consultation"
      ? {
          consultation: true as const,
          replacesTaskId: task.replaces_task_id ? identifier(task.replaces_task_id) : null,
          consultationRetryFits: !replacement && (await consultationRetryFits(db, task, policy)),
        }
      : {}),
    ...(task.kind === "synthesis"
      ? {
          synthesis: true as const,
          synthesisStopped: synthesis?.stopped === 1,
          ...(synthesis ? { synthesisPlanId: identifier(synthesis.intervention_id) } : {}),
        }
      : {}),
    agentId: replyAgent(task.operation),
    language: task.document_language,
    state: task.state === "waiting_capacity" ? "queued" : task.state,
    connection: task.connection,
    blockingReason: task.blocking_reason,
    outcomeReason: task.configuration_failure ?? attempt?.outcome_reason ?? null,
    ...(modelUnavailable !== undefined ? { modelUnavailable } : {}),
    ...((modelUnavailable || attempt?.outcome_reason === "model_unavailable") &&
    task.resolved_model_name
      ? { modelName: task.resolved_model_name }
      : {}),
    ...(providerMessage && attempt?.outcome_reason === "request_rejected"
      ? { providerMessage }
      : {}),
    ...(retryNotBeforeAt ? { retryNotBeforeAt } : {}),
    replyMessageId: saved ? identifier(saved.id) : null,
    waitingForModels:
      task.state === "queued" && context.connections.awaitingModels(task.connection),
    waitingLimit: task.state === "queued" ? await transaction.waitingLimit(task.connection) : null,
    dispatched:
      attempt?.dispatch_permitted_at !== null && attempt?.dispatch_permitted_at !== undefined,
    superseded:
      !!replacement ||
      (task.state === "cancelled" &&
        ["service_restarted", "permit_expired"].includes(attempt?.outcome_reason ?? "")),
    maxAttemptDurationMs: policy.max_attempt_duration_ms,
    maxInactivityMs: policy.max_inactivity_ms,
  };
}
export async function readPauseCounts(
  db: Kysely<ResearchSchema>,
  connections: ServiceConnections,
): Promise<import("@ohtia/contracts").PauseCounts> {
  const revision = await sql<{
    revision: number;
  }>`SELECT revision FROM pause_counts_revision`.execute(db);
  const restart = await db
    .selectFrom("tasks")
    .select(({ fn }) => fn.countAll<number>().as("count"))
    .where("state", "in", ["blocked", "waiting_capacity"])
    .where("blocking_reason", "=", "restart_paused")
    .executeTakeFirstOrThrow();
  const heldContributions = await db
    .selectFrom("contributions")
    .select(({ fn }) => fn.countAll<number>().as("count"))
    .where("restart_held", "=", 1)
    .where("state", "=", "waiting")
    .executeTakeFirstOrThrow();
  const heldContinuations = await db
    .selectFrom("continuations")
    .select(({ fn }) => fn.countAll<number>().as("count"))
    .where("admission", "=", "waiting")
    .where("restart_held", "=", 1)
    .executeTakeFirstOrThrow();
  const usage = [];
  for (const pause of await currentPauses(db, connections)) {
    const held = await db
      .selectFrom("tasks")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("state", "=", "blocked")
      .where("blocking_reason", "=", "usage_limit_reached")
      .where("connection", "=", pause.connection)
      .executeTakeFirstOrThrow();
    usage.push({ connection: pause.connection, count: held.count });
  }
  const snapshot = revision.rows[0];
  if (!snapshot) throw new Error("Pause revision unavailable.");
  return {
    revision: snapshot.revision,
    restart: restart.count + heldContributions.count + heldContinuations.count,
    usage,
  };
}
async function summarizeConversation(
  db: Kysely<ResearchSchema>,
  row: ConversationRow & { latestAt: string; latestMessageId: Uint8Array | null },
): Promise<ConversationSummary> {
  const latest = row.latestMessageId
    ? await db
        .selectFrom("messages")
        .leftJoin("tasks", "tasks.id", "messages.task_id")
        .select(["messages.content", "tasks.document_language as language"])
        .where("messages.id", "=", row.latestMessageId)
        .executeTakeFirstOrThrow()
    : undefined;
  const prefix = [];
  for (const character of latest?.content ?? "") {
    prefix.push(character);
    if (prefix.length > conversationPreviewPrefixLimit) break;
  }
  const tasks = db
    .selectFrom("tasks")
    .select(["id", "state"])
    .where("conversation_id", "=", row.id)
    .where("kind", "in", ["reply", "consultation"]);
  const attention = await conversationAttention(db, row.id);
  const latestReply = await tasks
    .where("kind", "=", "reply")
    .orderBy(sql`rowid`, "desc")
    .executeTakeFirst();
  const running = await tasks
    .select("operation")
    .where("state", "in", ["running", "cancelling"])
    .executeTakeFirst();
  const waiting = await db
    .selectFrom("tasks")
    .select("id")
    .where("conversation_id", "=", row.id)
    .where("state", "in", ["queued", "blocked", "waiting_capacity"])
    .executeTakeFirst();
  return {
    ...conversationRecord(row),
    ownerPosition: (await handoffBoundary(db, row.id))?.position ?? null,
    latestAt: row.latestAt,
    latestPrefix: prefix.slice(0, conversationPreviewPrefixLimit).join(""),
    latestTruncated: prefix.length > conversationPreviewPrefixLimit,
    latestLanguage: latest?.language ?? null,
    latestReplyTaskId: latestReply ? identifier(latestReply.id) : null,
    runningTask: running
      ? {
          id: identifier(running.id),
          agentId: replyAgent(running.operation),
          state: running.state === "cancelling" ? "cancelling" : "running",
        }
      : null,
    status:
      attention.reply_attention || attention.plan_id
        ? "attention"
        : running
          ? "replying"
          : waiting
            ? "waiting"
            : null,
  };
}
export async function readResearch(
  db: Kysely<ResearchSchema>,
  request: Request,
  context: TaskContext,
  attention: ResearchAttention,
): Promise<Outcome<unknown>> {
  switch (request.operation) {
    case "onboarding.preview": {
      const result = await new TaskTransaction(db, context).readOnboarding(
        request.payload,
        request.payload.subscriptionId,
      );
      return result.ok ? { ok: true, value: result.value.preview } : result;
    }
    case "agentPreference.list": {
      const { operationId } = request.payload;
      const preferences = await readAgentPreferences(db, context.connections);
      if (!operationId) return { ok: true, value: preferences };
      const receipt = await db
        .selectFrom("command_receipts")
        .select("operation_id")
        .where("operation_id", "=", operationId)
        .where("command", "=", "agentPreference.replace")
        .executeTakeFirst();
      return { ok: true, value: { ...preferences, receipt: receipt ? "recorded" : "not_found" } };
    }
    case "providerModel.list":
      return listProviderModels(db, request.payload, (page) => fitsResearchResult(request, page));
    case "reply.details":
      return readReplyDetails(db, request.payload, context);
    case "memory.list":
      return listProjectMemory(db, request, (page) => fitsResearchResult(request, page));
    case "memory.history":
      return readMemoryHistory(db, request, (page) => fitsResearchResult(request, page));
    case "handoff.selection": {
      const { conversationId, expectedOwnerRevision, after } = request.payload;
      const id = bytes(conversationId);
      const conversation = await db
        .selectFrom("conversations")
        .select(["owner_revision", "agent_id"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!conversation) return failure("record_not_found");
      if (
        conversation.owner_revision !== expectedOwnerRevision ||
        conversation.agent_id !== "josefa"
      )
        return failure("owner_changed");
      const prior = await db
        .selectFrom("messages as m")
        .innerJoin("tasks as t", "t.id", "m.task_id")
        .select("m.id")
        .where("m.conversation_id", "=", id)
        .where("m.agent_id", "=", "virgilio")
        .where("t.kind", "in", ["reply", "synthesis"])
        .executeTakeFirst();
      const priorHandoff = await db
        .selectFrom("handoffs")
        .select("id")
        .where("conversation_id", "=", id)
        .where("from_agent_id", "=", "virgilio")
        .where("state", "=", "accepted")
        .executeTakeFirst();
      const priorReply = !!(prior || priorHandoff);
      const rows = await returnableMessages(db, id)
        .where("m.position", ">", after)
        .select([
          "m.position",
          "m.agent_id",
          sql<string>`substr(m.content,1,${conversationPreviewPrefixLimit + 1})`.as("sample"),
        ])
        .orderBy("m.position")
        .limit(handoffSelectionPageSize + 1)
        .execute();
      const messages: HandoffSelectionPage["messages"] = rows
        .slice(0, handoffSelectionPageSize)
        .map((row) => {
          const symbols = Array.from(row.sample);
          if (row.agent_id !== null && !isReplyAgent(row.agent_id))
            throw new Error("Unknown message author.");
          return {
            position: row.position,
            agentId: row.agent_id,
            prefix: symbols.slice(0, conversationPreviewPrefixLimit).join(""),
            truncated: symbols.length > conversationPreviewPrefixLimit,
          };
        });
      let length = messages.length;
      while (length > 0) {
        const last = messages[length - 1];
        if (!last) break;
        const page = {
          priorReply,
          messages: messages.slice(0, length),
          next: rows.length > length ? last.position : null,
        };
        if (fitsResearchResult(request, page)) return { ok: true, value: page };
        length--;
      }
      return rows.length
        ? failure("invalid_service_result")
        : { ok: true, value: { priorReply, messages: [], next: null } };
    }
    case "planChange.read":
      return readPlanChangePreview(db, request.payload.conversationId, request.payload.proposalId);
    case "plan.read":
      return readPlan(db, request.payload.planId, context.connections, {
        providerMessages: context.providerMessages,
        retryDeadlines: await new TaskTransaction(db, context).retryDeadlines(),
      });
    case "planEvent.list":
      return listPlanEvents(db, request.payload.planId, request.payload.afterSequence);
    case "pause.read":
      return { ok: true, value: await readPauseCounts(db, context.connections) };
    case "destination.read": {
      const p = request.payload;
      const project = await db
        .selectFrom("projects")
        .select("id")
        .where("id", "=", bytes(p.projectId))
        .executeTakeFirst();
      if (!project) return failure("record_not_found");
      let agent = "agentId" in p ? p.agentId : undefined;
      let modelUnavailable = false;
      if ("conversationId" in p) {
        const conversation = await db
          .selectFrom("conversations")
          .select("agent_id")
          .where("id", "=", bytes(p.conversationId))
          .where("project_id", "=", project.id)
          .executeTakeFirst();
        if (!conversation) return failure("record_not_found");
        agent = conversation.agent_id;
        const blocked = await db
          .selectFrom("tasks")
          .select(["connection", "resolved_model"])
          .where("conversation_id", "=", bytes(p.conversationId))
          .where("kind", "=", "reply")
          .where("state", "=", "blocked")
          .where("blocking_reason", "=", "configuration_unavailable")
          .executeTakeFirst();
        modelUnavailable =
          !!blocked && (await inferenceModelUnavailable(db, context.connections, blocked)) === true;
      }
      const tasks = new TaskTransaction(db, context);
      const destination = await tasks.destination(project.id, agent);
      const retryNotBeforeAt = destination
        ? await tasks.retryNotBefore(destination.connection)
        : undefined;
      return {
        ok: true,
        value: {
          destination: destination
            ? {
                operation: destination.policy.operation,
                maxAttemptDurationMs: destination.policy.max_attempt_duration_ms,
                connection: destination.connection,
                ...(modelUnavailable ? { modelUnavailable } : {}),
                ...(retryNotBeforeAt ? { retryNotBeforeAt } : {}),
              }
            : null,
        },
      };
    }

    case "projectAttention.list": {
      const value = attention.list(request.payload);
      return fitsResearchResult(request, value)
        ? { ok: true, value }
        : failure("invalid_service_result");
    }
    case "manuscript.list":
      return listManuscripts(db, request.payload);
    case "manuscript.read":
      return readManuscript(db, request.payload);
    case "manuscript.readPart":
      return readManuscriptPart(db, request.payload);
    case "manuscript.receipt":
      return readManuscriptReceipt(db, request.payload);
    case "privateNote.list":
      return listPrivateNotes(db, request.payload);
    case "privateNote.read":
      return readPrivateNote(db, request.payload);
    case "privateNote.readPart":
      return readPrivateNotePart(db, request.payload);
    case "privateNote.receipt":
      return readPrivateNoteReceipt(db, request.payload);
    case "focus.read":
      return readFocus(db, request.payload);
    case "focus.receipt":
      return readFocusReceipt(db, request.payload);
    case "stage.read":
      return readStage(db, request.payload);
    case "stage.history":
      return readStageHistory(db, request.payload);
    case "stage.receipt":
      return readStageReceipt(db, request.payload);
    case "profile.reviewRead":
      return readProfileReview(db, request.payload);
    case "profile.reviewReceipt":
      return readProfileReviewReceipt(db, request.payload);
    case "profile.read":
      return readProfile(db, request.payload);
    case "profile.readPart":
      return readProfilePart(db, request.payload);
    case "profile.receipt":
      return readProfileReceipt(db, request.payload);
    case "project.read": {
      const row = await db
        .selectFrom("projects")
        .selectAll()
        .where("id", "=", bytes(request.payload.projectId))
        .executeTakeFirst();
      return row ? { ok: true, value: projectRecord(row) } : failure("record_not_found");
    }
    case "project.list": {
      const { cursor, count } = request.payload;
      let query = db.selectFrom("projects").selectAll();
      if (cursor)
        query = query.where((eb) =>
          eb.or([
            eb("last_opened_at", "<", cursor.lastOpenedAt),
            eb.and([
              eb("last_opened_at", "=", cursor.lastOpenedAt),
              eb("id", "<", bytes(cursor.id)),
            ]),
          ]),
        );
      const rows = await query
        .orderBy("last_opened_at", "desc")
        .orderBy("id", "desc")
        .limit(count + 1)
        .execute();
      const items: import("@ohtia/contracts").ProjectSummary[] = [];
      const cursorOf = (row: import("@ohtia/contracts").ProjectRecord) => ({
        lastOpenedAt: row.lastOpenedAt,
        id: row.id,
      });
      for (const row of rows.slice(0, count)) {
        const item = {
          ...projectRecord(row),
          needsAttention: attention.has(identifier(row.id)),
        };
        const hasMore = items.length + 1 < rows.length;
        if (
          !fitsResearchResult(request, {
            items: [...items, item],
            next: hasMore ? cursorOf(item) : null,
            hasMore,
          })
        )
          break;
        items.push(item);
      }
      const hasMore = items.length < rows.length;
      const last = items.at(-1);
      if (hasMore && !last) return failure("invalid_service_result");
      return { ok: true, value: { items, next: hasMore && last ? cursorOf(last) : null, hasMore } };
    }
    case "conversation.list": {
      const { projectId, cursor, count } = request.payload;
      const project = await db
        .selectFrom("projects")
        .select("id")
        .where("id", "=", bytes(projectId))
        .executeTakeFirst();
      if (!project) return failure("record_not_found");
      let query = conversationSummaries(db, projectId).selectAll();
      if (cursor)
        query = query.where((eb) =>
          eb.or([
            eb("latestAt", "<", cursor.latestAt),
            eb.and([eb("latestAt", "=", cursor.latestAt), eb("id", "<", bytes(cursor.id))]),
          ]),
        );
      const rows = await query
        .orderBy("latestAt", "desc")
        .orderBy("id", "desc")
        .limit(count + 1)
        .execute();
      const items: ConversationSummary[] = [];
      const cursorOf = ({ latestAt, id }: ConversationSummary) => ({ latestAt, id });
      for (const row of rows.slice(0, count)) {
        const item = await summarizeConversation(db, row);
        const hasMore = items.length + 1 < rows.length;
        if (
          !fitsResearchResult(request, {
            items: [...items, item],
            next: hasMore ? cursorOf(item) : null,
            hasMore,
          })
        )
          break;
        items.push(item);
      }
      const hasMore = items.length < rows.length;
      const last = items.at(-1);
      if (hasMore && !last) return failure("invalid_service_result");
      return { ok: true, value: { items, next: hasMore && last ? cursorOf(last) : null, hasMore } };
    }
    case "conversation.read": {
      const { projectId, ids } = request.payload;
      const project = await db
        .selectFrom("projects")
        .select("id")
        .where("id", "=", bytes(projectId))
        .executeTakeFirst();
      if (!project) return failure("record_not_found");
      if (!ids.length) return { ok: true, value: { items: [], remaining: [] } };
      const rows = await conversationSummaries(db, projectId)
        .selectAll()
        .where("id", "in", ids.map(bytes))
        .execute();
      const byId = new Map(rows.map((row) => [identifier(row.id), row]));
      const items: ConversationSummary[] = [];
      for (const id of ids) {
        const row = byId.get(id);
        if (!row) return failure("record_not_found");
        const item = await summarizeConversation(db, row);
        if (
          !fitsResearchResult(request, {
            items: [...items, item],
            remaining: ids.slice(items.length + 1),
          })
        )
          break;
        items.push(item);
      }
      if (!items.length) return failure("invalid_service_result");
      return { ok: true, value: { items, remaining: ids.slice(items.length) } };
    }
    case "timeline.listBefore": {
      const p = request.payload;
      if (!(await exists(db, p.conversationId))) return failure("record_not_found");
      const c = p.cursor;
      const before = c
        ? sql`WHERE position < ${c.position} OR (position = ${c.position} AND (rank < ${c.rank} OR (rank = ${c.rank} AND id < ${bytes(c.id)})))`
        : sql``;
      const rows = await sql<{ id: Uint8Array; position: number; rank: number }>`
        SELECT id, position, rank FROM (
          SELECT id, position, 1 AS rank FROM messages WHERE conversation_id = ${bytes(p.conversationId)}
          UNION ALL SELECT coalesce(proposed_by_attempt_id,id), position, 1 AS rank FROM handoffs
            WHERE conversation_id = ${bytes(p.conversationId)} AND state='accepted'
          UNION ALL SELECT p.id, t.reply_position, 2 AS rank
            FROM graph_change_proposals p JOIN interventions i ON i.id=p.intervention_id
            JOIN attempts a ON a.id=p.proposed_by_attempt_id JOIN tasks t ON t.id=a.task_id
            WHERE i.conversation_id = ${bytes(p.conversationId)}
          UNION ALL SELECT h.id, t.reply_position, 2 AS rank
            FROM handoffs h JOIN attempts a ON a.id=h.proposed_by_attempt_id JOIN tasks t ON t.id=a.task_id
            WHERE h.conversation_id = ${bytes(p.conversationId)}
          UNION ALL SELECT t.id, ${taskPosition} AS position, 3 AS rank FROM tasks t WHERE t.conversation_id = ${bytes(p.conversationId)} AND (t.kind IN ('reply','consultation') OR (t.operation='contribution_synthesis' AND t.reply_position IS NOT NULL))
          UNION ALL SELECT c.id, t.reply_position, 3
            FROM memory_reply_changes c JOIN tasks t ON t.id=c.task_id WHERE t.conversation_id=${bytes(p.conversationId)}
          UNION ALL SELECT r.id, t.reply_position, 4
            FROM memory_reply_reviews r JOIN tasks t ON t.id=r.task_id WHERE t.conversation_id=${bytes(p.conversationId)}
          UNION ALL SELECT p.id, t.reply_position AS position, 2 AS rank FROM project_setup_proposals p JOIN tasks t ON t.id=p.task_id WHERE t.conversation_id = ${bytes(p.conversationId)}
          UNION ALL SELECT i.id, ${interventionPosition} AS position, 2 AS rank
            FROM interventions i LEFT JOIN attempts a ON a.id=i.proposed_by_attempt_id LEFT JOIN tasks t ON t.id=a.task_id
            WHERE i.conversation_id = ${bytes(p.conversationId)} AND ${visibleIntervention}
        ) ${before} ORDER BY position DESC, rank DESC, id DESC LIMIT ${p.count + 1}`.execute(db);
      const items: TimelineItem[] = [];
      for (const row of rows.rows.slice(0, p.count)) {
        const item = await timelineItem(db, p.conversationId, identifier(row.id), context);
        if (!item) throw new Error("Timeline item vanished in snapshot.");
        const more = items.length + 1 < rows.rows.length;
        if (
          !fitsResearchResult(request, {
            items: [...items, item],
            next: more ? cursorOf(item) : null,
            hasMore: more,
          })
        )
          break;
        items.push(item);
      }
      const hasMore = items.length < rows.rows.length;
      if (hasMore && !items.length) return failure("invalid_service_result");
      const last = items.at(-1);
      return { ok: true, value: { items, next: hasMore && last ? cursorOf(last) : null, hasMore } };
    }
    case "timeline.read": {
      const p = request.payload;
      if (!(await exists(db, p.conversationId))) return failure("record_not_found");
      const items: TimelineItem[] = [];
      let consumed = 0;
      for (const id of p.ids) {
        const item = await timelineItem(db, p.conversationId, id, context);
        if (!item) return failure("record_not_found");
        if (
          !fitsResearchResult(request, {
            items: [...items, item],
            remaining: p.ids.slice(consumed + 1),
          })
        )
          break;
        items.push(item);
        consumed++;
      }
      if (p.ids.length && !consumed) return failure("invalid_service_result");
      return { ok: true, value: { items, remaining: p.ids.slice(consumed) } };
    }
    case "text.readPart": {
      if (request.payload.source.startsWith("memory_"))
        return readMemoryText(
          db,
          request.payload.source.slice("memory_".length),
          request.payload.index,
        );
      if (request.payload.source.startsWith("plan_change_"))
        return readPlanChangePart(db, request.payload.source, request.payload.index);
      if (request.payload.source.startsWith("plan_"))
        return readPlanText(db, request.payload.source, request.payload.index);
      const handoff = /^handoff_([0-9a-f-]+)$/.exec(request.payload.source);
      if (handoff?.[1]) {
        const row = await db
          .selectFrom("handoffs")
          .select("note")
          .where("id", "=", bytes(handoff[1]))
          .where("state", "!=", "invalid")
          .executeTakeFirst();
        const text = row && splitText(row.note)[request.payload.index - 1];
        return typeof text === "string"
          ? { ok: true, value: { text } }
          : failure("record_not_found");
      }
      const consultation = /^consultation_([0-9a-f-]+)$/.exec(request.payload.source);
      if (consultation?.[1]) {
        const row = await db
          .selectFrom("contributions")
          .select("request")
          .where("plan_key", "is", null)
          .where("intervention_id", "=", bytes(consultation[1]))
          .executeTakeFirst();
        const text = row && splitText(row.request)[request.payload.index - 1];
        return typeof text === "string"
          ? { ok: true, value: { text } }
          : failure("record_not_found");
      }
      const setup = /^setup_(title|language)_([0-9a-f-]+)$/.exec(request.payload.source);
      if (setup?.[2]) {
        const row = await db
          .selectFrom("project_setup_proposals")
          .select(["title", "document_language"])
          .where("id", "=", bytes(setup[2]))
          .executeTakeFirst();
        const text =
          row &&
          splitText(setup[1] === "title" ? row.title : row.document_language)[
            request.payload.index - 1
          ];
        return typeof text === "string"
          ? { ok: true, value: { text } }
          : failure("record_not_found");
      }
      const synthesis = /^synthesis_sources_([0-9a-f-]+)$/.exec(request.payload.source);
      if (synthesis?.[1]) {
        const row = await db
          .selectFrom("messages as m")
          .innerJoin("tasks as t", "t.id", "m.task_id")
          .select("t.id")
          .where("m.id", "=", bytes(synthesis[1]))
          .where("t.operation", "=", "contribution_synthesis")
          .executeTakeFirst();
        const text =
          row &&
          splitText(JSON.stringify(await synthesisSources(db, row.id)))[request.payload.index - 1];
        return text === undefined ? failure("record_not_found") : { ok: true, value: { text } };
      }
      const match = /^message_([0-9a-f-]+)$/.exec(request.payload.source);
      if (!match?.[1]) return failure("record_not_found");
      const row = await db
        .selectFrom("messages")
        .select("content")
        .where("id", "=", bytes(match[1]))
        .executeTakeFirst();
      const text = row && splitText(row.content)[request.payload.index - 1];
      return typeof text === "string" ? { ok: true, value: { text } } : failure("record_not_found");
    }
    default:
      return failure("invalid_message");
  }
}
/** Metadata only; no private message text enters the subscription revision map. */
export async function researchRevisions(
  db: Kysely<ResearchSchema>,
  scope: ResearchScope,
): Promise<readonly Extract<ResearchEvent, { kind: "changed" | "planChanged" }>[]> {
  const result: Extract<ResearchEvent, { kind: "changed" | "planChanged" }>[] = [];
  for (const row of await db
    .selectFrom("projects")
    .select(["id", "setup_confirmed_at", "title_revision"])
    .execute()) {
    const id = identifier(row.id);
    result.push({
      kind: "changed",
      record: "project",
      id,
      revision: row.setup_confirmed_at ? 2 : 1,
    });
    if (scope.projectId === id)
      result.push({ kind: "changed", record: "projectTitle", id, revision: row.title_revision });
  }
  if (scope.projectId) {
    const projectId = bytes(scope.projectId);
    const manuscript = await db
      .selectFrom("drafts as d")
      .innerJoin("draft_revisions as r", "r.draft_id", "d.id")
      .where("d.project_id", "=", projectId)
      .select((eb) => eb.fn.countAll<number>().as("revision"))
      .executeTakeFirstOrThrow();
    if (manuscript.revision > 0)
      result.push({
        kind: "changed",
        record: "manuscript",
        id: scope.projectId,
        revision: manuscript.revision,
      });
    const notes = await privateNoteRevisionCount(db, projectId);
    if (notes > 0)
      result.push({ kind: "changed", record: "privateNote", id: scope.projectId, revision: notes });
    const revision = await currentProfileNumber(db, projectId);
    if (revision !== undefined)
      result.push({ kind: "changed", record: "profile", id: scope.projectId, revision });
    const reviews = await profileReviewSequence(db, projectId);
    if (reviews > 0)
      result.push({
        kind: "changed",
        record: "profileReview",
        id: scope.projectId,
        revision: reviews,
      });
    const focus = await focusRevision(db, projectId);
    if (focus > 0)
      result.push({
        kind: "changed",
        record: "researchFocus",
        id: scope.projectId,
        revision: focus,
      });
    const order = await stageProjectOrder(db, projectId);
    if (order > 0)
      result.push({
        kind: "changed",
        record: "researchStage",
        id: scope.projectId,
        revision: order,
      });
  }
  for (const row of await db
    .selectFrom("usage_limit_pauses")
    .select(["id", "resumed_at"])
    .execute())
    result.push({
      kind: "changed",
      record: "usagePause",
      id: identifier(row.id),
      revision: row.resumed_at ? 2 : 1,
    });
  for (const row of await db
    .selectFrom("application_preferences")
    .select(["key", "revision"])
    .where("key", "=", "execution_limits")
    .execute())
    result.push({
      kind: "changed",
      record: "executionLimits",
      id: row.key,
      revision: row.revision,
    });
  if (scope.projectId)
    for (const row of await db
      .selectFrom("conversations")
      .select(["id", "revision"])
      .where("project_id", "=", bytes(scope.projectId))
      .execute())
      result.push({
        kind: "changed",
        record: "conversation",
        id: identifier(row.id),
        revision: row.revision,
      });
  if (scope.conversationId) {
    const conversation = await db
      .selectFrom("conversations")
      .select("project_id")
      .where("id", "=", bytes(scope.conversationId))
      .executeTakeFirst();
    if (!conversation || identifier(conversation.project_id) !== scope.projectId)
      throw new Error("Invalid research scope.");
    for (const row of await db
      .selectFrom("messages")
      .select("id")
      .where("conversation_id", "=", bytes(scope.conversationId))
      .execute())
      result.push({ kind: "changed", record: "timeline", id: identifier(row.id), revision: 1 });
    for (const row of await db
      .selectFrom("handoffs")
      .select(["id", "state", "proposed_by_attempt_id"])
      .where("conversation_id", "=", bytes(scope.conversationId))
      .execute()) {
      if (row.proposed_by_attempt_id)
        result.push({
          kind: "changed",
          record: "timeline",
          id: identifier(row.id),
          revision: proposalRevision(row),
        });
      if (row.state === "accepted")
        result.push({
          kind: "changed",
          record: "timeline",
          id: identifier(row.proposed_by_attempt_id ?? row.id),
          revision: 1,
        });
    }
    for (const row of await db
      .selectFrom("project_setup_proposals as p")
      .innerJoin("tasks as t", "t.id", "p.task_id")
      .select(["p.id", "p.state"])
      .where("t.conversation_id", "=", bytes(scope.conversationId))
      .execute())
      result.push({
        kind: "changed",
        record: "timeline",
        id: identifier(row.id),
        revision: setupRevision(row),
      });
    for (const row of await db
      .selectFrom("interventions as i")
      .select(["i.id", "i.revision"])
      .where("i.conversation_id", "=", bytes(scope.conversationId))
      .where(visibleIntervention)
      .execute())
      result.push({
        kind: "changed",
        record: "timeline",
        id: identifier(row.id),
        revision: row.revision,
      });
    for (const row of await db
      .selectFrom("tasks")
      .select(["id", "state_revision"])
      .where((eb) =>
        eb.or([
          eb("kind", "in", ["reply", "consultation"]),
          eb.and([
            eb("operation", "=", "contribution_synthesis"),
            eb("reply_position", "is not", null),
          ]),
        ]),
      )
      .where("conversation_id", "=", bytes(scope.conversationId))
      .execute())
      result.push({
        kind: "changed",
        record: "timeline",
        id: identifier(row.id),
        revision: row.state_revision,
      });
  }
  if (scope.conversationId) {
    const memory = await sql<{ id: Uint8Array; revision: number }>`
      SELECT c.id, CASE WHEN c.undo_operation_id IS NULL THEN 1 ELSE 2 END AS revision
      FROM memory_reply_changes c JOIN tasks t ON t.id=c.task_id WHERE t.conversation_id=${bytes(scope.conversationId)}
      UNION ALL
      SELECT r.id, 1 FROM memory_reply_reviews r JOIN tasks t ON t.id=r.task_id
      WHERE t.conversation_id=${bytes(scope.conversationId)}`.execute(db);
    for (const row of memory.rows)
      result.push({
        kind: "changed",
        record: "timeline",
        id: identifier(row.id),
        revision: row.revision,
      });
  }
  if (scope.projectId) {
    const revision = await memoryRevision(db, bytes(scope.projectId));
    if (revision) result.push({ kind: "changed", record: "memory", id: scope.projectId, revision });
  }
  return [...result, ...(await planRevisions(db, scope))];
}
