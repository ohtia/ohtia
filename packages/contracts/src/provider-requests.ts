import { validConversationTitle } from "./research.js";
import { isResearchId, researcherMessageLimit } from "./research-port.js";
import { portLimits, utf8Size, isIdentifier } from "./port.js";
import { isConnectionId } from "./connections.js";
import { onboardingContextBytes, onboardingGuidanceVersion } from "./onboarding-guidance.js";

/**
 * Provider requests between the data service, which decides and prepares them without credentials,
 * and main, which checks the dispatch permit, attaches the credential and sends them (ADR-0028).
 */
export const providerMessageVersion = 1;
/** Ordinary provider messages retain their existing envelope. */
export const providerMessageBytes = 2 * 1024 * 1024;
/** Synthesis can send 768 KiB of text with up to six JSON bytes per input byte. */
export const providerDispatchBytes = 5 * 1024 * 1024;
/** Fits the role and shared thesis route with the rendered context, including an 800-byte title. */
const providerInstructionBytes = 10 * 1024;
const planGuidanceInstructionBytes = 12 * 1024;
const redirectionInstructionBytes = 13 * 1024;
/** ADR-0028's versioned permit validity: not a response deadline. Real-account checks measure it. */
export const dispatchPermitPolicy = Object.freeze({ version: 1, validity_ms: 2000 });
export const providerOperations = [
  "development_test",
  "development_test_synthesis",
  "contribution_synthesis",
  "project_setup",
  "direct_guidance",
  "search_strategy_planning",
] as const;
export type ProviderOperation = (typeof providerOperations)[number];
export const providerFailureReasons = [
  "refused",
  "rate_limited",
  "max_output_reached",
  "model_unavailable",
  "billing_limit_reached",
  "usage_limit_reached",
  "not_eligible",
  "connection_expired",
  "provider_unavailable",
  "request_rejected",
  "provider_error",
  "invalid_output",
  "output_limit_exceeded",
  "empty_reply",
  "connection_lost",
  "permit_expired",
  "deadline_exceeded",
  "inactivity_timeout",
] as const;
export type ProviderFailureReason = (typeof providerFailureReasons)[number];
/** Only these reasons mark an attempt that main never sent. */
export const notDispatchedReasons = [
  "connection_expired",
  "provider_unavailable",
  "permit_expired",
] as const;
export type NotDispatchedReason = (typeof notDispatchedReasons)[number];
export type ProviderResult =
  | { readonly status: "completed"; readonly conversation_title?: string }
  | {
      readonly status: "failed";
      readonly reason: Exclude<ProviderFailureReason, "connection_lost" | "permit_expired">;
      readonly dispatched: true;
      readonly refusal_category?: string;
      readonly retry_not_before_at?: string;
      readonly provider_message?: string;
    }
  | { readonly status: "failed"; readonly reason: NotDispatchedReason; readonly dispatched: false }
  | { readonly status: "cancelled" }
  | { readonly status: "uncertain"; readonly reason: "connection_lost" };
/** Reported token counts; null is unknown, never zero. */
export interface ProviderUsage {
  readonly input_tokens: number | null;
  readonly cached_input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly reasoning_tokens: number | null;
}
export interface LateUsageReport {
  readonly revision: number;
  readonly usage: ProviderUsage;
  readonly estimated: boolean;
}
export const lateUsageRejections = [
  "attempt_unavailable",
  "revision_conflict",
  "window_closed",
  "clock_unreliable",
] as const;
export type LateUsageDecision =
  | { readonly accepted: true; readonly acceptedAt: string }
  | {
      readonly accepted: false;
      readonly code: (typeof lateUsageRejections)[number] | "receipt_unavailable";
    };
export interface LateUsageReceipt {
  readonly kind: "provider_usage_receipt";
  readonly version: typeof providerMessageVersion;
  readonly generation: string;
  readonly attempt: string;
  readonly report_id: string;
  readonly decision: LateUsageDecision;
}
/**
 * A provider's own name for the company that served a request: 1 to 128 characters, with no
 * control character and no lone surrogate, which UTF-8 cannot carry.
 */
export function isServedBy(value: unknown): value is string {
  return typeof value === "string" && /^[^\p{Cc}\p{Cs}]{1,128}$/u.test(value);
}
export function isAccountFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
export type ProviderEventBody =
  | {
      readonly type: "started";
      readonly provider_request_id: string | null;
      readonly account_fingerprint?: string;
      readonly model: string | null;
      readonly effort?: string | null;
    }
  | { readonly type: "activity" }
  | { readonly type: "text"; readonly text: string }
  | ({ readonly type: "tool_call" } & ProviderToolCall)
  | { readonly type: "usage"; readonly usage: ProviderUsage }
  | ({
      readonly type: "late_usage";
      readonly report_id: string;
      readonly terminal_at: string;
      readonly clock_unreliable?: true;
    } & LateUsageReport)
  | {
      readonly type: "result";
      readonly result: ProviderResult;
      /** The company that delivered the reply, for a service that routes requests among several. */
      readonly served_by?: string;
    };
export type ProviderEvent = ProviderEventBody & { readonly sequence: number };
export interface ProviderInputItem {
  readonly role: "user" | "assistant";
  readonly text: string;
}
export interface ProviderRequestLimits {
  readonly max_output_bytes: number;
  readonly max_attempt_duration_ms: number;
  readonly max_inactivity_ms: number;
}
/** Everything main needs to send one attempt, never a credential. */
/** Strict, bounded application-owned tool definitions. */
interface ToolObject {
  readonly type: "object";
  readonly properties: Readonly<Record<string, ToolField>>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}
type ToolField =
  | { readonly type: "string"; readonly description: string; readonly enum?: readonly string[] }
  | { readonly type: "boolean"; readonly description: string }
  | {
      readonly type: "array";
      readonly description: string;
      readonly items: ToolObject | { readonly type: "string" };
    };
export interface ProviderTool {
  readonly namespace: string;
  readonly name: string;
  readonly description: string;
  readonly strict: true;
  readonly parameters: ToolObject;
}
export function isHandoffTool(tool: { namespace: unknown; name: unknown }): boolean {
  return tool.namespace === "ohtia" && tool.name === "propose_handoff";
}
export function isPlanChangeTool(tool: { namespace: unknown; name: unknown }): boolean {
  return tool.namespace === "ohtia" && tool.name === "propose_plan_change";
}
export function isMemoryTool(tool: { namespace: unknown; name: unknown }): boolean {
  return tool.namespace === "ohtia" && tool.name === "update_memory";
}
export function isOnboardingAdjustmentTool(tool: { namespace: unknown; name: unknown }): boolean {
  return tool.namespace === "ohtia" && tool.name === "propose_onboarding_adjustment";
}
export function isCollaborationProposal(tool: { namespace: unknown; name: unknown }): boolean {
  return (
    isConsultationTool(tool) || isPlanTool(tool) || isHandoffTool(tool) || isPlanChangeTool(tool)
  );
}
export function isPlanTool(tool: { namespace: unknown; name: unknown }): boolean {
  return tool.namespace === "ohtia" && tool.name === "propose_plan";
}
export function isConsultationTool(tool: { namespace: unknown; name: unknown }): boolean {
  return tool.namespace === "ohtia" && tool.name === "propose_consultation";
}

/** Version 1 of the optional title metadata returned alongside a Virgilio reply. */
export const conversationTitlePolicy = Object.freeze({
  version: 1,
  namespace: "ohtia_metadata",
  name: "suggest_conversation_title",
  max_argument_bytes: 4096,
});
export function conversationTitleInstructionSuffix(operation: ProviderOperation): string {
  const setup = operation === "project_setup";
  return (
    "\n\n" +
    [
      setup
        ? "Complete the setup turn first. Write the setup reply as visible assistant text or call propose_project_setup when the title and language are agreed."
        : "Write your ordinary research reply first.",
      setup
        ? `If the researcher's messages establish a topic, call ${conversationTitlePolicy.name} exactly once in the same response, including when you call propose_project_setup. Omit this optional title call if it would be the only output.`
        : `If the researcher's messages establish a topic, then call ${conversationTitlePolicy.name} exactly once in the same response.`,
      `Use a short, plain-text title in ${setup ? "the conversation language" : "the document language"} that describes the earliest clear exchange. Base it on what the researcher is discussing and use your reply when it clarifies the topic.`,
      "A concrete research question or task qualifies even when the thesis is still being defined. Use the conversation's topic independently of the project's working title.",
      "If the conversation contains only a greeting, or the topic is still unclear, omit the call.",
      "Keep the title in the tool arguments and out of your ordinary reply.",
    ].join(" ")
  );
}

export function isConversationTitleTool(tool: { namespace: unknown; name: unknown }): boolean {
  return (
    tool.namespace === conversationTitlePolicy.namespace &&
    tool.name === conversationTitlePolicy.name
  );
}
export function requestsConversationTitle(
  request: Pick<ProviderRequestData, "operation" | "tools">,
): boolean {
  return (
    (request.operation === "direct_guidance" || request.operation === "project_setup") &&
    request.tools.some(isConversationTitleTool)
  );
}
export interface ProviderToolCall {
  /** Adapter-normalized namespace. Null cannot match a namespaced permitted tool. */
  readonly namespace: string | null;
  readonly name: string;
  /** Complete JSON arguments, kept exactly as received. */
  readonly arguments: string;
}
export interface ProviderRequestData {
  readonly attempt: string;
  readonly operation: ProviderOperation;
  readonly onboarding_intent?: typeof onboardingGuidanceVersion;
  readonly project: string;
  readonly policy_version: number;
  readonly instruction_version: number;
  readonly document_language: string | null;
  readonly connection: string;
  readonly model: string;
  readonly effort?: string;
  readonly catalog_account_fingerprint?: string;
  readonly instructions: string;
  readonly input: readonly ProviderInputItem[];
  readonly tools: readonly ProviderTool[];
  readonly limits: ProviderRequestLimits;
}
export interface DispatchPermit {
  readonly id: string;
  readonly attempt: string;
  /** Wall-clock milliseconds, which keep counting through suspension on every platform. */
  readonly issued_at: number;
}
export interface ProviderDispatchMessage {
  readonly kind: "provider_dispatch";
  readonly version: typeof providerMessageVersion;
  readonly generation: string;
  readonly request: ProviderRequestData;
  readonly permit: DispatchPermit;
}
/** Main's measurements of the provider payload and elapsed dispatch time. */
export interface ProviderWorkUsage {
  readonly dispatched: boolean;
  readonly input_bytes: number;
  readonly output_bytes: number;
  readonly work_ms: number;
}
export interface ProviderEventMessage {
  readonly kind: "provider_event";
  readonly version: typeof providerMessageVersion;
  readonly generation: string;
  readonly attempt: string;
  readonly event: ProviderEvent;
  readonly work?: ProviderWorkUsage;
}
export interface ProviderInterruptMessage {
  readonly kind: "provider_interrupt";
  readonly version: typeof providerMessageVersion;
  readonly generation: string;
  readonly attempt: string;
}
/** Main's observation, echoed by the service after serialized review and before fresh permits. */
export interface ServiceWakeMessage {
  readonly kind: "service_wake";
  readonly version: typeof providerMessageVersion;
  readonly generation: string;
  readonly suspendedAt: string;
  readonly resumedAt: string;
  readonly asleepMs: number;
}
export interface ServiceShutdownMessage {
  readonly kind: "shutdown";
  readonly generation: string;
  readonly orderly: boolean;
}
/** Partial text crosses the channel in pieces that each fit the port's string bound. */
export const providerTextChunk = 1024;
export const providerModelBytes = 256;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}
function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
function boundedText(value: unknown, maximum: number): value is string {
  if (typeof value !== "string" || value.length > maximum) return false;
  try {
    return utf8Size(value) <= maximum;
  } catch {
    return false;
  }
}
/** Foreign provider labels stay opaque; only exact permitted-tool matches have effects. */
export function isProviderToolLabel(value: unknown): value is string {
  return boundedText(value, portLimits.identifier_bytes) && value.length > 0;
}
export function isProviderModelSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= providerModelBytes &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value)
  );
}
export function isProviderEffort(value: unknown): value is string {
  return boundedText(value, 128) && value.length > 0;
}
function isUsage(value: unknown): value is ProviderUsage {
  return (
    record(value) &&
    exact(value, ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_tokens"]) &&
    Object.values(value).every((item) => item === null || count(item))
  );
}
export function isProviderResult(value: unknown): value is ProviderResult {
  if (!record(value)) return false;
  switch (value.status) {
    case "completed":
      return (
        exact(value, ["status"]) ||
        (exact(value, ["status", "conversation_title"]) &&
          validConversationTitle(value.conversation_title))
      );
    case "cancelled":
      return exact(value, ["status"]);
    case "uncertain":
      return exact(value, ["status", "reason"]) && value.reason === "connection_lost";
    case "failed":
      return (
        exact(value, [
          "status",
          "reason",
          "dispatched",
          ...(Object.hasOwn(value, "refusal_category") ? ["refusal_category"] : []),
          ...(Object.hasOwn(value, "retry_not_before_at") ? ["retry_not_before_at"] : []),
          ...(Object.hasOwn(value, "provider_message") ? ["provider_message"] : []),
        ]) &&
        (!Object.hasOwn(value, "refusal_category") ||
          (value.dispatched === true &&
            value.reason === "refused" &&
            typeof value.refusal_category === "string" &&
            /^[a-z0-9_]{1,64}$/.test(value.refusal_category))) &&
        (!Object.hasOwn(value, "retry_not_before_at") ||
          (value.dispatched === true &&
            value.reason === "rate_limited" &&
            typeof value.retry_not_before_at === "string" &&
            /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.retry_not_before_at) &&
            Number.isFinite(Date.parse(value.retry_not_before_at)) &&
            new Date(value.retry_not_before_at).toISOString() === value.retry_not_before_at)) &&
        (!Object.hasOwn(value, "provider_message") ||
          (value.dispatched === true &&
            value.reason === "request_rejected" &&
            typeof value.provider_message === "string" &&
            value.provider_message.length > 0 &&
            utf8Size(value.provider_message) <= 4096)) &&
        (value.dispatched === false
          ? notDispatchedReasons.includes(value.reason as NotDispatchedReason)
          : value.dispatched === true &&
            providerFailureReasons.includes(value.reason as ProviderFailureReason) &&
            value.reason !== "connection_lost" &&
            value.reason !== "permit_expired")
      );
    default:
      return false;
  }
}
export function isProviderEvent(value: unknown): value is ProviderEvent {
  if (!record(value) || !Number.isSafeInteger(value.sequence) || (value.sequence as number) < 1)
    return false;
  switch (value.type) {
    case "started":
      return (
        exact(value, [
          "sequence",
          "type",
          "provider_request_id",
          "model",
          ...(Object.hasOwn(value, "effort") ? ["effort"] : []),
          ...(Object.hasOwn(value, "account_fingerprint") ? ["account_fingerprint"] : []),
        ]) &&
        (!Object.hasOwn(value, "account_fingerprint") ||
          isAccountFingerprint(value.account_fingerprint)) &&
        (value.provider_request_id === null ||
          (boundedText(value.provider_request_id, 256) && value.provider_request_id.length > 0)) &&
        (value.model === null || isProviderModelSlug(value.model)) &&
        (!Object.hasOwn(value, "effort") || value.effort === null || isProviderEffort(value.effort))
      );
    case "activity":
      return exact(value, ["sequence", "type"]);
    case "text":
      return (
        exact(value, ["sequence", "type", "text"]) &&
        typeof value.text === "string" &&
        value.text.length > 0 &&
        boundedText(value.text, portLimits.string_bytes)
      );
    case "tool_call":
      return (
        exact(value, ["sequence", "type", "namespace", "name", "arguments"]) &&
        (value.namespace === null || isProviderToolLabel(value.namespace)) &&
        isProviderToolLabel(value.name) &&
        boundedText(value.arguments, providerMessageBytes / 2)
      );
    case "late_usage":
      return (
        exact(value, [
          "sequence",
          "type",
          "report_id",
          "terminal_at",
          "revision",
          "usage",
          "estimated",
          ...(Object.hasOwn(value, "clock_unreliable") ? ["clock_unreliable"] : []),
        ]) &&
        (!Object.hasOwn(value, "clock_unreliable") || value.clock_unreliable === true) &&
        isIdentifier(value.report_id) &&
        isProviderTimestamp(value.terminal_at) &&
        count(value.revision) &&
        value.revision > 0 &&
        isUsage(value.usage) &&
        typeof value.estimated === "boolean"
      );
    case "usage":
      return exact(value, ["sequence", "type", "usage"]) && isUsage(value.usage);
    case "result":
      return (
        exact(value, [
          "sequence",
          "type",
          "result",
          ...(Object.hasOwn(value, "served_by") ? ["served_by"] : []),
        ]) &&
        isProviderResult(value.result) &&
        (!Object.hasOwn(value, "served_by") || isServedBy(value.served_by))
      );
    default:
      return false;
  }
}
function isInput(value: unknown, maxBytes: number): value is ProviderInputItem {
  return (
    record(value) &&
    exact(value, ["role", "text"]) &&
    (value.role === "user" || value.role === "assistant") &&
    typeof value.text === "string" &&
    value.text.length > 0 &&
    boundedText(value.text, maxBytes)
  );
}
function isTool(value: unknown): value is ProviderTool {
  if (
    !record(value) ||
    !exact(value, ["namespace", "name", "description", "strict", "parameters"]) ||
    !isIdentifier(value.namespace) ||
    !isIdentifier(value.name) ||
    !boundedText(value.description, 4096) ||
    value.strict !== true
  )
    return false;
  return isToolObject(
    value.parameters,
    isPlanTool(value as unknown as ProviderTool) ||
      isPlanChangeTool(value as unknown as ProviderTool) ||
      isMemoryTool(value as unknown as ProviderTool),
  );
}
function isToolObject(p: unknown, arrays: boolean): boolean {
  return (
    record(p) &&
    exact(p, ["type", "properties", "required", "additionalProperties"]) &&
    p.type === "object" &&
    p.additionalProperties === false &&
    record(p.properties) &&
    Object.keys(p.properties).length <= 32 &&
    Array.isArray(p.required) &&
    p.required.length === Object.keys(p.properties).length &&
    new Set(p.required).size === p.required.length &&
    p.required.every(
      (key) => typeof key === "string" && Object.hasOwn(p.properties as object, key),
    ) &&
    Object.entries(p.properties).every(
      ([key, field]) => isIdentifier(key) && isToolField(field, arrays),
    )
  );
}
function isToolField(field: unknown, arrays: boolean): boolean {
  if (!record(field) || !boundedText(field.description, 4096)) return false;
  if (field.type === "boolean") return exact(field, ["type", "description"]);
  if (field.type === "string")
    return (
      exact(field, ["type", "description"]) ||
      (exact(field, ["type", "description", "enum"]) &&
        Array.isArray(field.enum) &&
        field.enum.length > 0 &&
        field.enum.length <= 32 &&
        field.enum.every(isProviderToolLabel))
    );
  if (field.type !== "array" || !exact(field, ["type", "description", "items"])) return false;
  return (
    (record(field.items) && exact(field.items, ["type"]) && field.items.type === "string") ||
    (arrays && isToolObject(field.items, false))
  );
}
export function isProviderRequestData(value: unknown): value is ProviderRequestData {
  if (!record(value)) return false;
  const version = value.instruction_version;
  const onboarding = Object.hasOwn(value, "onboarding_intent");
  const withMemory =
    !onboarding &&
    typeof version === "number" &&
    ((value.operation === "direct_guidance" && version >= 6) ||
      (value.operation === "search_strategy_planning" && version >= 4) ||
      (value.operation === "contribution_synthesis" && version >= 3));
  const memoryInstructionAllowance = withMemory ? 2 * 1024 : 0;
  return (
    exact(value, [
      "attempt",
      "operation",
      ...(onboarding ? ["onboarding_intent"] : []),
      "project",
      "policy_version",
      "instruction_version",
      "document_language",
      "connection",
      "model",
      ...(Object.hasOwn(value, "effort") ? ["effort"] : []),
      ...(Object.hasOwn(value, "catalog_account_fingerprint")
        ? ["catalog_account_fingerprint"]
        : []),
      "instructions",
      "input",
      "tools",
      "limits",
    ]) &&
    isIdentifier(value.attempt) &&
    isIdentifier(value.project) &&
    count(value.policy_version) &&
    value.policy_version > 0 &&
    count(value.instruction_version) &&
    value.instruction_version > 0 &&
    (value.document_language === null || boundedText(value.document_language, 32)) &&
    providerOperations.includes(value.operation as ProviderOperation) &&
    (!onboarding ||
      (value.onboarding_intent === onboardingGuidanceVersion &&
        value.operation === "direct_guidance" &&
        value.policy_version === 6 &&
        value.instruction_version === 6 &&
        typeof value.document_language === "string")) &&
    isConnectionId(value.connection) &&
    isProviderModelSlug(value.model) &&
    (!Object.hasOwn(value, "catalog_account_fingerprint") ||
      isAccountFingerprint(value.catalog_account_fingerprint)) &&
    (!Object.hasOwn(value, "effort") || isProviderEffort(value.effort)) &&
    typeof value.instructions === "string" &&
    value.instructions.length > 0 &&
    boundedText(
      value.instructions,
      (value.operation === "direct_guidance" && value.instruction_version >= 3
        ? value.instruction_version >= 5
          ? redirectionInstructionBytes
          : planGuidanceInstructionBytes
        : providerInstructionBytes) + memoryInstructionAllowance,
    ) &&
    Array.isArray(value.input) &&
    value.input.length > 0 &&
    value.input.length <=
      (value.operation === "direct_guidance"
        ? value.instruction_version >= 2
          ? 1502
          : 1002
        : 1001) &&
    value.input.every((item) =>
      isInput(item, withMemory || onboarding ? 256 * 1024 : researcherMessageLimit * 4),
    ) &&
    Array.isArray(value.tools) &&
    value.tools.length <= 32 &&
    (value.tools as ProviderTool[]).filter((tool) => record(tool) && isMemoryTool(tool)).length ===
      (!onboarding && value.operation === "direct_guidance" && value.instruction_version >= 6
        ? 1
        : 0) &&
    (!onboarding ||
      (value.tools.length === 1 &&
        value.input.length >= 2 &&
        value.input.length <= 500 &&
        value.input[0]?.role === "user" &&
        utf8Size(value.input[0].text) <= onboardingContextBytes &&
        value.input.reduce((size, item) => size + utf8Size(item.text), 0) <= 256 * 1024)) &&
    (value.operation !== "contribution_synthesis" ||
      (value.input.length <= 50 &&
        value.input.every(({ role }) => role === "user") &&
        value.input.reduce((bytes, item) => bytes + utf8Size(item.text), 0) <= 768 * 1024 &&
        value.tools.length === 0)) &&
    (value.operation !== "search_strategy_planning" || value.tools.length === 0) &&
    (value.operation !== "development_test_synthesis" ||
      (value.connection === "fake" && value.tools.length === 0)) &&
    value.tools.every(
      (tool) =>
        isTool(tool) &&
        isOnboardingAdjustmentTool(tool) === onboarding &&
        (!isHandoffTool(tool) ||
          (value.operation === "direct_guidance" && Number(value.instruction_version) >= 4)) &&
        (!isPlanChangeTool(tool) ||
          (value.operation === "direct_guidance" &&
            Number(value.instruction_version) >= 5 &&
            (value.tools as ProviderTool[]).filter(isCollaborationProposal).length === 1)) &&
        (!isPlanTool(tool) ||
          (value.operation === "direct_guidance" && Number(value.instruction_version) >= 3)),
    ) &&
    record(value.limits) &&
    exact(value.limits, ["max_output_bytes", "max_attempt_duration_ms", "max_inactivity_ms"]) &&
    Object.values(value.limits).every((item) => count(item) && item > 0)
  );
}
function isPermit(value: unknown): value is DispatchPermit {
  return (
    record(value) &&
    exact(value, ["id", "attempt", "issued_at"]) &&
    isIdentifier(value.id) &&
    isIdentifier(value.attempt) &&
    count(value.issued_at)
  );
}
function parse(
  text: unknown,
  maxBytes = providerMessageBytes,
): Record<string, unknown> | undefined {
  if (typeof text !== "string" || text.length > maxBytes) return;
  try {
    if (utf8Size(text) > maxBytes) return;
    const value: unknown = JSON.parse(text);
    return record(value) ? value : undefined;
  } catch {
    return;
  }
}
function header(
  value: Record<string, unknown> | undefined,
  kind: string,
  generation: string,
): value is Record<string, unknown> {
  return (
    !!value &&
    value.kind === kind &&
    value.version === providerMessageVersion &&
    isIdentifier(value.generation) &&
    value.generation === generation
  );
}
/** Runtime-validated decoders; a message for another generation decodes as nothing. */
export function decodeProviderDispatch(
  text: unknown,
  generation: string,
): ProviderDispatchMessage | undefined {
  const value = parse(text, providerDispatchBytes);
  if (
    header(value, "provider_dispatch", generation) &&
    exact(value, ["kind", "version", "generation", "request", "permit"]) &&
    isProviderRequestData(value.request) &&
    (value.request.operation === "contribution_synthesis" ||
      (typeof text === "string" && utf8Size(text) <= providerMessageBytes)) &&
    isPermit(value.permit)
  )
    return value as unknown as ProviderDispatchMessage;
  return;
}
function isProviderWorkUsage(value: unknown, result: ProviderResult): value is ProviderWorkUsage {
  if (!record(value) || !exact(value, ["dispatched", "input_bytes", "output_bytes", "work_ms"]))
    return false;
  const counts = [value.input_bytes, value.output_bytes, value.work_ms];
  if (!counts.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0))
    return false;
  const expected =
    result.status === "cancelled"
      ? value.dispatched
      : result.status === "failed"
        ? result.dispatched
        : true;
  return (
    typeof value.dispatched === "boolean" &&
    value.dispatched === expected &&
    (value.dispatched || counts.every((n) => n === 0))
  );
}
export function decodeProviderEvent(
  text: unknown,
  generation: string,
): ProviderEventMessage | undefined {
  const value = parse(text);
  if (
    header(value, "provider_event", generation) &&
    exact(value, [
      "kind",
      "version",
      "generation",
      "attempt",
      "event",
      ...(Object.hasOwn(value, "work") ? ["work"] : []),
    ]) &&
    isIdentifier(value.attempt) &&
    isProviderEvent(value.event) &&
    (value.event.type !== "late_usage" || isResearchId(value.attempt)) &&
    (!Object.hasOwn(value, "work") ||
      (value.event.type === "result" && isProviderWorkUsage(value.work, value.event.result)))
  )
    return value as unknown as ProviderEventMessage;
  return;
}
function isProviderTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}
export function decodeLateUsageReceipt(
  text: unknown,
  generation: string,
): LateUsageReceipt | undefined {
  const value = parse(text);
  if (
    !header(value, "provider_usage_receipt", generation) ||
    !exact(value, ["kind", "version", "generation", "attempt", "report_id", "decision"]) ||
    !isResearchId(value.attempt) ||
    !isIdentifier(value.report_id) ||
    !record(value.decision)
  )
    return;
  const decision = value.decision;
  if (
    decision.accepted === true
      ? exact(decision, ["accepted", "acceptedAt"]) && isProviderTimestamp(decision.acceptedAt)
      : decision.accepted === false &&
        exact(decision, ["accepted", "code"]) &&
        (decision.code === "receipt_unavailable" ||
          lateUsageRejections.some((code) => code === decision.code))
  )
    return value as unknown as LateUsageReceipt;
}
export function decodeProviderInterrupt(
  text: unknown,
  generation: string,
): ProviderInterruptMessage | undefined {
  const value = parse(text);
  if (
    header(value, "provider_interrupt", generation) &&
    exact(value, ["kind", "version", "generation", "attempt"]) &&
    isIdentifier(value.attempt)
  )
    return value as unknown as ProviderInterruptMessage;
  return;
}
/** Wake decoding validates another generation too, allowing the receiver to discard it. */
export function decodeServiceWake(text: unknown): ServiceWakeMessage | undefined {
  const value = parse(text);
  const utc = (time: unknown): time is string =>
    typeof time === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time) &&
    Number.isFinite(Date.parse(time)) &&
    new Date(time).toISOString() === time;
  if (
    value &&
    header(value, "service_wake", value.generation as string) &&
    exact(value, ["kind", "version", "generation", "suspendedAt", "resumedAt", "asleepMs"]) &&
    utc(value.suspendedAt) &&
    utc(value.resumedAt) &&
    count(value.asleepMs) &&
    value.asleepMs === Math.max(0, Date.parse(value.resumedAt) - Date.parse(value.suspendedAt))
  )
    return value as unknown as ServiceWakeMessage;
  return;
}
export function decodeServiceShutdown(
  text: unknown,
  generation: string,
): ServiceShutdownMessage | undefined {
  const value = parse(text);
  if (
    value &&
    exact(value, ["kind", "generation", "orderly"]) &&
    value.kind === "shutdown" &&
    value.generation === generation &&
    isIdentifier(value.generation) &&
    typeof value.orderly === "boolean"
  )
    return value as unknown as ServiceShutdownMessage;
  return;
}
/** Split partial text into channel-sized pieces without breaking a code point. */
export function providerTextPieces(text: string): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const char of text) {
    if (current.length + char.length > providerTextChunk) {
      pieces.push(current);
      current = "";
    }
    current += char;
  }
  if (current) pieces.push(current);
  return pieces;
}

/** The development command's actions and the data service's reports, development mode only. */
export type DevelopmentAction =
  | {
      readonly name: "open-conversation";
      readonly operation_id: string;
      readonly conversation: string;
    }
  | {
      readonly name: "resume-requests";
      readonly operation_id: string;
      readonly connection: "chatgpt";
    }
  | {
      readonly name: "request";
      readonly operation_id: string;
      readonly model: string;
      readonly text: string;
    }
  | { readonly name: "interrupt"; readonly operation_id: string; readonly attempt: string }
  | { readonly name: "create-development-project"; readonly operation_id: string }
  | { readonly name: "run-plan"; readonly operation_id: string; readonly project: string }
  | { readonly name: "create-project"; readonly operation_id: string }
  | { readonly name: "confirm-setup"; readonly operation_id: string; readonly proposal: string }
  | { readonly name: "reject-setup"; readonly operation_id: string; readonly proposal: string }
  | { readonly name: "continue-all"; readonly operation_id: string }
  | { readonly name: "stop"; readonly operation_id: string; readonly task: string }
  | { readonly name: "start-again"; readonly operation_id: string; readonly task: string }
  | {
      readonly name: "start-conversation";
      readonly operation_id: string;
      readonly project: string;
      readonly text: string;
    }
  | {
      readonly name: "send" | "send-to-josefa";
      readonly operation_id: string;
      readonly conversation: string;
      readonly text: string;
    };
export interface DevelopmentActionMessage {
  readonly kind: "development_action";
  readonly version: typeof providerMessageVersion;
  readonly generation: string;
  readonly action: DevelopmentAction;
}
export type TransferEntry =
  | {
      readonly kind: "instructions";
      readonly operation: ProviderOperation;
      readonly version: number;
    }
  | { readonly kind: "onboarding_instructions"; readonly version: typeof onboardingGuidanceVersion }
  | { readonly kind: "onboarding_context"; readonly reference: string }
  | { readonly kind: "memory_version"; readonly reference: string; readonly label?: string }
  | { readonly kind: "memory_message"; readonly reference: string; readonly label: string }
  | {
      readonly kind:
        | "message"
        | "consultation_request"
        | "contribution_request"
        | "plan_context"
        | "contribution_state";
      readonly reference: string;
    }
  | {
      readonly kind: "note";
      readonly note:
        | "earlier_messages_omitted"
        | "partial_reply"
        | "setup_proposal"
        | "consultation_proposal"
        | "plan_proposal"
        | "plan_change_proposal"
        | "handoff_proposal"
        | "handoff_context"
        | "plan_status"
        | "memory_rejections";
      readonly reference: string;
      readonly revision: number;
    };
export const developmentRefusals = [
  "connection_unavailable",
  "unknown_attempt",
  "uncertain",
  "busy",
  "invalid_action",
  "input_too_large",
  "pending_limit_reached",
  "record_not_found",
  "newer_task_exists",
  "task_not_retryable",
  "proposal_not_waiting",
  "setup_reply_active",
  "project_in_setup",
] as const;
export type DevelopmentReport =
  | {
      readonly type: "conversation_opened";
      readonly projectId: string;
      readonly conversationId: string;
    }
  | {
      readonly type: "record";
      readonly record:
        "project" | "conversation" | "message" | "task" | "receipt" | "proposal" | "plan";
      readonly id: string;
    }
  | { readonly type: "refused"; readonly reason: (typeof developmentRefusals)[number] }
  | { readonly type: "attempt"; readonly attempt: string }
  | { readonly type: "text"; readonly attempt: string; readonly text: string }
  | { readonly type: "interrupt_sent"; readonly attempt: string }
  | {
      readonly type: "finished";
      readonly attempt: string;
      readonly result: ProviderResult;
      readonly usage: ProviderUsage;
      readonly transfer: readonly TransferEntry[];
      readonly events: number;
      readonly duration_ms: number;
      readonly longest_silence_ms: number;
    };
export interface DevelopmentReportMessage {
  readonly kind: "development_report";
  readonly version: typeof providerMessageVersion;
  readonly generation: string;
  readonly operation_id: string;
  readonly report: DevelopmentReport;
}
function isTransferEntry(value: unknown): value is TransferEntry {
  if (!record(value)) return false;
  if (value.kind === "memory_version" || value.kind === "memory_message")
    return (
      isIdentifier(value.reference) &&
      ((value.kind === "memory_version" && exact(value, ["kind", "reference"])) ||
        (exact(value, ["kind", "reference", "label"]) &&
          typeof value.label === "string" &&
          (value.kind === "memory_version" ? /^E[1-9][0-9]*$/ : /^M[1-9][0-9]*$/).test(
            value.label,
          )))
    );
  if (value.kind === "onboarding_instructions")
    return exact(value, ["kind", "version"]) && value.version === onboardingGuidanceVersion;
  if (value.kind === "onboarding_context")
    return exact(value, ["kind", "reference"]) && isIdentifier(value.reference);
  if (value.kind === "instructions")
    return (
      exact(value, ["kind", "operation", "version"]) &&
      providerOperations.includes(value.operation as ProviderOperation) &&
      Number.isSafeInteger(value.version) &&
      (value.version as number) > 0
    );
  if (
    value.kind === "message" ||
    value.kind === "consultation_request" ||
    value.kind === "contribution_request" ||
    value.kind === "plan_context" ||
    value.kind === "contribution_state"
  )
    return exact(value, ["kind", "reference"]) && isIdentifier(value.reference);
  return (
    value.kind === "note" &&
    exact(value, ["kind", "note", "reference", "revision"]) &&
    isIdentifier(value.reference) &&
    count(value.revision) &&
    value.revision > 0 &&
    (value.note === "earlier_messages_omitted" ||
      value.note === "partial_reply" ||
      value.note === "setup_proposal" ||
      value.note === "consultation_proposal" ||
      value.note === "plan_proposal" ||
      value.note === "plan_change_proposal" ||
      value.note === "handoff_proposal" ||
      value.note === "handoff_context" ||
      value.note === "plan_status" ||
      value.note === "memory_rejections")
  );
}
function isDevelopmentReport(value: unknown): value is DevelopmentReport {
  if (!record(value)) return false;
  switch (value.type) {
    case "conversation_opened":
      return (
        exact(value, ["type", "projectId", "conversationId"]) &&
        isIdentifier(value.projectId) &&
        isIdentifier(value.conversationId)
      );

    case "record":
      return (
        exact(value, ["type", "record", "id"]) &&
        ["project", "conversation", "message", "task", "receipt", "proposal", "plan"].includes(
          value.record as string,
        ) &&
        isIdentifier(value.id)
      );
    case "refused":
      return (
        exact(value, ["type", "reason"]) &&
        developmentRefusals.includes(value.reason as (typeof developmentRefusals)[number])
      );
    case "attempt":
    case "interrupt_sent":
      return exact(value, ["type", "attempt"]) && isIdentifier(value.attempt);
    case "text":
      return (
        exact(value, ["type", "attempt", "text"]) &&
        isIdentifier(value.attempt) &&
        typeof value.text === "string" &&
        value.text.length > 0 &&
        boundedText(value.text, portLimits.string_bytes)
      );
    case "finished":
      return (
        exact(value, [
          "type",
          "attempt",
          "result",
          "usage",
          "transfer",
          "events",
          "duration_ms",
          "longest_silence_ms",
        ]) &&
        isIdentifier(value.attempt) &&
        isProviderResult(value.result) &&
        isUsage(value.usage) &&
        Array.isArray(value.transfer) &&
        value.transfer.length <= 2105 &&
        value.transfer.every(isTransferEntry) &&
        count(value.events) &&
        count(value.duration_ms) &&
        count(value.longest_silence_ms)
      );
    default:
      return false;
  }
}
/** Raw development text must fit its field bound before crossing the private channel. */
export function isDevelopmentText(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && boundedText(value, portLimits.message_bytes)
  );
}
export function decodeDevelopmentAction(
  text: unknown,
  generation: string,
): DevelopmentActionMessage | undefined {
  const value = parse(text);
  if (
    !header(value, "development_action", generation) ||
    !exact(value, ["kind", "version", "generation", "action"]) ||
    !record(value.action)
  )
    return;
  const action = value.action;
  if (!isIdentifier(action.operation_id)) return;
  if (
    (action.name === "confirm-setup" || action.name === "reject-setup") &&
    exact(action, ["name", "operation_id", "proposal"]) &&
    isIdentifier(action.proposal)
  )
    return value as unknown as DevelopmentActionMessage;
  if (
    action.name === "open-conversation" &&
    exact(action, ["name", "operation_id", "conversation"]) &&
    isIdentifier(action.conversation)
  )
    return value as unknown as DevelopmentActionMessage;
  if (
    action.name === "resume-requests" &&
    exact(action, ["name", "operation_id", "connection"]) &&
    action.connection === "chatgpt"
  )
    return value as unknown as DevelopmentActionMessage;
  if (
    (action.name === "create-development-project" ||
      action.name === "create-project" ||
      action.name === "continue-all") &&
    exact(action, ["name", "operation_id"])
  )
    return value as unknown as DevelopmentActionMessage;
  if (
    action.name === "run-plan" &&
    exact(action, ["name", "operation_id", "project"]) &&
    isResearchId(action.project)
  )
    return value as unknown as DevelopmentActionMessage;
  if (
    action.name === "start-conversation" ||
    action.name === "send" ||
    action.name === "send-to-josefa"
  ) {
    const target = action.name === "start-conversation" ? "project" : "conversation";
    if (
      exact(action, ["name", "operation_id", target, "text"]) &&
      isIdentifier(action[target]) &&
      isDevelopmentText(action.text)
    )
      return value as unknown as DevelopmentActionMessage;
  }
  if (
    action.name === "request" &&
    exact(action, ["name", "operation_id", "model", "text"]) &&
    isIdentifier(action.operation_id) &&
    isProviderModelSlug(action.model) &&
    typeof action.text === "string" &&
    action.text.length > 0 &&
    boundedText(action.text, portLimits.string_bytes)
  )
    return value as unknown as DevelopmentActionMessage;
  if (
    (action.name === "stop" || action.name === "start-again") &&
    exact(action, ["name", "operation_id", "task"]) &&
    isIdentifier(action.task)
  )
    return value as unknown as DevelopmentActionMessage;
  if (
    action.name === "interrupt" &&
    exact(action, ["name", "operation_id", "attempt"]) &&
    isIdentifier(action.operation_id) &&
    isIdentifier(action.attempt)
  )
    return value as unknown as DevelopmentActionMessage;
  return;
}
export function decodeDevelopmentReport(
  text: unknown,
  generation: string,
): DevelopmentReportMessage | undefined {
  const value = parse(text);
  if (
    header(value, "development_report", generation) &&
    exact(value, ["kind", "version", "generation", "operation_id", "report"]) &&
    isIdentifier(value.operation_id) &&
    isDevelopmentReport(value.report)
  )
    return value as unknown as DevelopmentReportMessage;
  return;
}

/** Data service asks main to refresh an account catalog before a human-requested new task. */
export interface ModelListRefreshMessage {
  readonly kind: "model_list_refresh";
  readonly version: typeof providerMessageVersion;
  readonly generation: string;
  readonly connection: string;
  readonly refresh_id: string;
}
export function decodeModelListRefresh(
  text: unknown,
  generation: string,
): ModelListRefreshMessage | undefined {
  const value = parse(text);
  if (
    header(value, "model_list_refresh", generation) &&
    exact(value, ["kind", "version", "generation", "connection", "refresh_id"]) &&
    isConnectionId(value.connection) &&
    isIdentifier(value.refresh_id)
  )
    return value as unknown as ModelListRefreshMessage;
  return;
}
