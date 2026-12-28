// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral ports, typed SSE events, typed errors, and safe no-op defaults for external agent chat and provisioning (#5681, #5673).

export const EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES = 32_768;
export const EXTERNAL_AGENT_SSE_MAX_BYTES = 1_048_576;
export const EXTERNAL_AGENT_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const COWORKER_ENTITLEMENT_STATUSES = ['active', 'disabled', 'suspended'] as const;
export type CoworkerEntitlementStatus = (typeof COWORKER_ENTITLEMENT_STATUSES)[number];

export const PROVISIONABLE_COWORKER_ROLE_MAP = {
  gm: 'vy',
  finance: 'ly',
  sales: 'dy',
  marketing: 'uy',
} as const;

export type ProvisionableCoworkerKey = keyof typeof PROVISIONABLE_COWORKER_ROLE_MAP;
export type GatewayProvisionRole = (typeof PROVISIONABLE_COWORKER_ROLE_MAP)[ProvisionableCoworkerKey];

export function gatewayRoleForCoworkerKey(coworkerKey: string): GatewayProvisionRole | null {
  if (Object.hasOwn(PROVISIONABLE_COWORKER_ROLE_MAP, coworkerKey)) {
    return PROVISIONABLE_COWORKER_ROLE_MAP[coworkerKey as ProvisionableCoworkerKey];
  }
  return null;
}

export interface ExternalAgentScope {
  grantId: string;
  memberId?: string | undefined;
  subOrgId?: string | undefined;
}

export interface CreateExternalAgentSessionInput {
  agentId: string;
  scope: ExternalAgentScope;
  title?: string | undefined;
  metadata?: Readonly<Record<string, string>> | undefined;
  signal?: AbortSignal | undefined;
}

export interface ExternalAgentSession {
  sessionId: string;
  agentId: string;
  status: string;
  createdAt?: string | undefined;
}

// Images a vision-capable gateway may see (#13114 Phase 2, docs/plan/vy-chat-attachments.md section 3).
export const EXTERNAL_AGENT_VISION_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ExternalAgentVisionMimeType = (typeof EXTERNAL_AGENT_VISION_MIME_TYPES)[number];
export const EXTERNAL_AGENT_VISION_MAX_IMAGES = 3;
export const EXTERNAL_AGENT_VISION_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** What the AI meter reserves for each image before a turn; the gateway's reported usage is what is recorded after it. */
export const EXTERNAL_AGENT_VISION_RESERVE_TOKENS_PER_IMAGE = 1_500;

export interface ExternalAgentImageAttachment {
  readonly attachmentId: string;
  readonly mimeType: ExternalAgentVisionMimeType;
  readonly sha256: string;
  readonly sizeBytes: number;
  /** `data:<mimeType>;base64,...` of the image with its metadata already removed. No other scheme is accepted. */
  readonly mediaUrl: string;
  readonly detail?: 'auto' | 'low' | 'high' | undefined;
}

export interface SendExternalAgentMessageInput {
  agentId: string;
  sessionId: string;
  scope: ExternalAgentScope;
  text: string;
  /** Sent only when the port's `visionEnabled` is true; ignored otherwise. */
  attachments?: readonly ExternalAgentImageAttachment[] | undefined;
  /** The text of the same turn for a gateway that is not shown the images; `text` when absent. */
  textWithoutImages?: string | undefined;
  idempotencyKey: string;
  signal?: AbortSignal | undefined;
}

export interface ListExternalAgentEventsInput {
  agentId: string;
  sessionId: string;
  scope: ExternalAgentScope;
  cursor?: string | undefined;
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface InterruptExternalAgentRunInput {
  agentId: string;
  sessionId: string;
  scope: ExternalAgentScope;
  runId?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface ExternalAgentInterruptResult {
  sessionId: string;
  interrupted: boolean;
  runId?: string | undefined;
}

export interface ExternalAgentUsage {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
}

export interface ExternalAgentSessionStatusRunningEvent {
  type: 'session.status_running';
  sessionId: string;
  runId?: string | undefined;
  eventId?: string | undefined;
}

export interface ExternalAgentMessageDeltaEvent {
  type: 'agent.message_delta';
  sessionId: string;
  messageId?: string | undefined;
  delta: string;
  runId?: string | undefined;
  eventId?: string | undefined;
}

export interface ExternalAgentMessageSnapshotEvent {
  type: 'agent.message_snapshot';
  sessionId: string;
  messageId?: string | undefined;
  text: string;
  runId?: string | undefined;
  eventId?: string | undefined;
}

export interface ExternalAgentMessageEvent {
  type: 'agent.message';
  sessionId: string;
  messageId: string;
  role: 'assistant' | 'user' | 'system';
  text: string;
  createdAt?: string | undefined;
  runId?: string | undefined;
  eventId?: string | undefined;
  usage?: ExternalAgentUsage | undefined;
}

export interface ExternalAgentSessionStatusIdleEvent {
  type: 'session.status_idle';
  sessionId: string;
  runId?: string | undefined;
  eventId?: string | undefined;
  usage?: ExternalAgentUsage | undefined;
}

export interface ExternalAgentSessionErrorEvent {
  type: 'session.error';
  sessionId: string;
  code: string;
  message: string;
  retryable?: boolean | undefined;
  runId?: string | undefined;
  eventId?: string | undefined;
}

// Tool trace of a turn (#13586). Display data only: it is tainted like the reply text and gates nothing.
// First-party Vy has automatic server-side org context (#13553), so only third-party personal connectors are allowed here.
export const EXTERNAL_AGENT_CONNECTORS = ['google_calendar', 'gmail'] as const;
export type ExternalAgentConnector = (typeof EXTERNAL_AGENT_CONNECTORS)[number];
export const EXTERNAL_AGENT_ENTITY_TYPES = ['task', 'proposal'] as const;
export type ExternalAgentEntityType = (typeof EXTERNAL_AGENT_ENTITY_TYPES)[number];
export const EXTERNAL_AGENT_TOOL_LABEL_MAX = 80;
export const EXTERNAL_AGENT_TOOL_SUMMARY_MAX = 200;
export const EXTERNAL_AGENT_TOOL_REFS_MAX = 5;
/** What the client hands to the relay, longer than what is shown: the relay blanks secrets first and cuts after. */
export const EXTERNAL_AGENT_TOOL_RAW_TEXT_MAX = 2_048;

/** A record a tool touched. The id says what to look up; the reader's own access decides what is shown. */
export interface ExternalAgentEntityRef {
  type: ExternalAgentEntityType;
  id: string;
}

export interface ExternalAgentToolCallEvent {
  type: 'agent.tool_call';
  sessionId: string;
  toolCallId: string;
  tool: string;
  runId?: string | undefined;
  eventId?: string | undefined;
}

export interface ExternalAgentToolResultEvent {
  type: 'agent.tool_result';
  sessionId: string;
  toolCallId: string;
  /** Absent when the gateway names the tool on the call only. */
  tool?: string | undefined;
  status: 'ok' | 'error';
  durationMs?: number | undefined;
  summary?: string | undefined;
  missingConnector?: ExternalAgentConnector | undefined;
  refs?: ExternalAgentEntityRef[] | undefined;
  runId?: string | undefined;
  eventId?: string | undefined;
}

export type ExternalAgentStreamEvent =
  | ExternalAgentSessionStatusRunningEvent
  | ExternalAgentMessageDeltaEvent
  | ExternalAgentMessageSnapshotEvent
  | ExternalAgentMessageEvent
  | ExternalAgentToolCallEvent
  | ExternalAgentToolResultEvent
  | ExternalAgentSessionStatusIdleEvent
  | ExternalAgentSessionErrorEvent;

export interface ExternalAgentEventPage {
  events: ExternalAgentStreamEvent[];
  nextCursor: string | null;
}

export interface ExternalAgentChatPort {
  /** True when the operator turned image forwarding on (AGENT_GATEWAY_VISION_ENABLED); absent or false: text only. */
  readonly visionEnabled?: boolean | undefined;
  createSession(input: CreateExternalAgentSessionInput): Promise<ExternalAgentSession>;
  sendMessage(input: SendExternalAgentMessageInput): AsyncIterable<ExternalAgentStreamEvent>;
  listEvents(input: ListExternalAgentEventsInput): Promise<ExternalAgentEventPage>;
  interruptRun(input: InterruptExternalAgentRunInput): Promise<ExternalAgentInterruptResult>;
  close?(): Promise<void> | void;
}

export interface ProvisionOrgDefaultInput {
  orgId: string;
  coworkerKey: string;
  displayName?: string | undefined;
  grantId?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface ProvisionOrgDefaultResult {
  externalAgentId: string;
  externalGrantId: string | null;
  status: CoworkerEntitlementStatus;
  /** Optional HTTPS wake webhook URL returned by the gateway for zero-touch wake auto-binding (#7289, #13531). */
  wakeUrl?: string | null | undefined;
  /** Optional wake signing secret returned by the gateway; sealed by CredentialBroker before crossing into kernel commands. */
  wakeSecret?: string | null | undefined;
}

export interface SetEntitlementInput {
  orgId: string;
  coworkerKey: string;
  status: CoworkerEntitlementStatus;
  displayName?: string | undefined;
  externalAgentId?: string | undefined;
  externalGrantId?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface SetEntitlementResult {
  orgId: string;
  coworkerKey: string;
  status: CoworkerEntitlementStatus;
  externalAgentId: string | null;
  externalGrantId: string | null;
  removedAgentId?: string | null | undefined;
  /** Optional HTTPS wake webhook URL returned by the gateway for zero-touch wake auto-binding (#7289, #13531). */
  wakeUrl?: string | null | undefined;
  /** Optional wake signing secret returned by the gateway; sealed by CredentialBroker before crossing into kernel commands. */
  wakeSecret?: string | null | undefined;
}

export interface AgentProvisioningPort {
  provisionOrgDefault(input: ProvisionOrgDefaultInput): Promise<ProvisionOrgDefaultResult>;
  setEntitlement(input: SetEntitlementInput): Promise<SetEntitlementResult>;
  close?(): Promise<void> | void;
}

export class ExternalAgentNotConfiguredError extends Error {
  readonly code = 'EXTERNAL_AGENT_NOT_CONFIGURED';

  constructor(message = 'External agent gateway is not configured') {
    super(message);
    this.name = 'ExternalAgentNotConfiguredError';
  }
}

export class ExternalAgentValidationError extends Error {
  readonly code = 'EXTERNAL_AGENT_VALIDATION_ERROR';
  readonly field: string | undefined;

  constructor(message: string, field?: string) {
    super(message);
    this.name = 'ExternalAgentValidationError';
    this.field = field;
  }
}

export class ExternalAgentHttpError extends Error {
  readonly status: number;
  readonly errorCode: string | null;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(
    status: number,
    message: string,
    options?: {
      errorCode?: string | null | undefined;
      retryable?: boolean | undefined;
      retryAfterMs?: number | null | undefined;
    },
  ) {
    super(message);
    this.name = 'ExternalAgentHttpError';
    this.status = status;
    this.errorCode = options?.errorCode ?? null;
    this.retryable = options?.retryable ?? (status === 408 || status === 429 || status >= 500);
    this.retryAfterMs = options?.retryAfterMs ?? null;
  }
}

export class ExternalAgentStreamError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'ExternalAgentStreamError';
    this.code = code;
    this.retryable = retryable;
  }
}

export const NOOP_EXTERNAL_AGENT_CHAT_PORT: ExternalAgentChatPort = {
  async createSession(): Promise<ExternalAgentSession> {
    throw new ExternalAgentNotConfiguredError();
  },
  // eslint-disable-next-line require-yield -- Fail-closed default adapter throws before yielding any event.
  async *sendMessage(): AsyncIterable<ExternalAgentStreamEvent> {
    throw new ExternalAgentNotConfiguredError();
  },
  async listEvents(): Promise<ExternalAgentEventPage> {
    throw new ExternalAgentNotConfiguredError();
  },
  async interruptRun(): Promise<ExternalAgentInterruptResult> {
    throw new ExternalAgentNotConfiguredError();
  },
  close(): void {},
};

export const NOOP_AGENT_PROVISIONING_PORT: AgentProvisioningPort = {
  async provisionOrgDefault(): Promise<ProvisionOrgDefaultResult> {
    throw new ExternalAgentNotConfiguredError();
  },
  async setEntitlement(): Promise<SetEntitlementResult> {
    throw new ExternalAgentNotConfiguredError();
  },
  close(): void {},
};

export const EXTERNAL_CONNECTOR_STATUSES = ['connected', 'disconnected', 'expired', 'error'] as const;
export type ExternalConnectorStatus = (typeof EXTERNAL_CONNECTOR_STATUSES)[number];

export interface ExternalConnectorView {
  id: string;
  slug: string;
  name: string;
  category: string;
  description?: string | undefined;
  status: ExternalConnectorStatus;
  accountLabel?: string | null | undefined;
  connectedAt?: string | null | undefined;
  scopes?: readonly string[] | undefined;
}

export interface ListExternalConnectorsInput {
  orgId: string;
  signal?: AbortSignal | undefined;
}

export interface StartExternalConnectorOAuthInput {
  orgId: string;
  connectorId: string;
  redirectUri: string;
  signal?: AbortSignal | undefined;
}

export interface StartExternalConnectorOAuthResult {
  authorizationUrl: string;
  state?: string | undefined;
}

export interface DisconnectExternalConnectorInput {
  orgId: string;
  connectorId: string;
  signal?: AbortSignal | undefined;
}

export interface DisconnectExternalConnectorResult {
  connectorId: string;
  disconnected: boolean;
}

export interface ExternalAgentConnectorsPort {
  listConnectors(input: ListExternalConnectorsInput): Promise<ExternalConnectorView[]>;
  startConnect(input: StartExternalConnectorOAuthInput): Promise<StartExternalConnectorOAuthResult>;
  disconnect(input: DisconnectExternalConnectorInput): Promise<DisconnectExternalConnectorResult>;
  close?(): Promise<void> | void;
}

export const NOOP_EXTERNAL_AGENT_CONNECTORS_PORT: ExternalAgentConnectorsPort = {
  async listConnectors(): Promise<ExternalConnectorView[]> {
    throw new ExternalAgentNotConfiguredError();
  },
  async startConnect(): Promise<StartExternalConnectorOAuthResult> {
    throw new ExternalAgentNotConfiguredError();
  },
  async disconnect(): Promise<DisconnectExternalConnectorResult> {
    throw new ExternalAgentNotConfiguredError();
  },
  close(): void {},
};
