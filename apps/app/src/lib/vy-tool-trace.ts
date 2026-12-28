// SPDX-License-Identifier: AGPL-3.0-only
// Tool trace, connect hints and record references on Vy's turns (#13586, docs/plan/vy-workspace-v2.md section 4, Slice 3).
// Everything here comes from the AI gateway, so it is tainted display data (ADR-0018): connectors and record types are matched
// against fixed lists, ids must be UUIDs, and a destination never comes from the event.
export const VY_CONNECTORS = ['ludy_mcp', 'google_calendar', 'gmail'] as const;
export type VyConnector = (typeof VY_CONNECTORS)[number];

/** The only places a connect card can lead. */
export const VY_CONNECT_CARD_TARGETS = {
  ludy_mcp: { to: '/$slug/ai-connections' },
  google_calendar: { to: '/$slug/settings/sales', hash: 'booking-settings' },
  // The member's own mailbox: any member but a viewer can connect it, unlike the shared mailboxes of /mail.
  gmail: { to: '/$slug/settings/sales', hash: 'rep-mailbox' },
} as const satisfies Record<VyConnector, { to: `/$slug/${string}`; hash?: string }>;

export type VyEntityType = 'task' | 'proposal';
export interface VyEntityRef {
  type: VyEntityType;
  id: string;
}

export interface VyToolCall {
  toolCallId: string;
  tool: string | null;
}

export interface VyToolResult {
  toolCallId: string;
  status: 'ok' | 'error';
  tool?: string | undefined;
  durationMs?: number | undefined;
  summary?: string | undefined;
  missingConnector?: VyConnector | undefined;
  refs?: readonly VyEntityRef[] | undefined;
}

export interface VyToolStep {
  id: string;
  /** Null when the gateway never named the tool. */
  tool: string | null;
  status: 'running' | 'ok' | 'error';
  durationMs?: number | undefined;
  summary?: string | undefined;
  missingConnector?: VyConnector | undefined;
  refs?: readonly VyEntityRef[] | undefined;
}

export const VY_TOOL_STEPS_MAX = 60;
export const VY_ENTITY_CHIPS_MAX = 6;
const TOOL_LABEL_MAX = 160;
const TOOL_SUMMARY_MAX = 400;
const REFS_MAX = 5;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// An in-app path of a task or a proposal inside a reply, for example "/acme/tasks/<uuid>". Only the type and the id are kept.
const ENTITY_PATH_RE = /\/(tasks|inbox)\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-z-])/gi;
const INVISIBLE_RE = /[\p{C}\u2028\u2029]+/gu;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = value.slice(0, max).replace(INVISIBLE_RE, ' ').trim();
  return line === '' ? undefined : line;
}

// The relay names a tool "tool" when the gateway gave no name: the screen then uses its own translated word.
function toolName(value: unknown): string | undefined {
  const name = text(value, TOOL_LABEL_MAX);
  return name === 'tool' ? undefined : name;
}

export function parseToolCall(obj: Record<string, unknown>): VyToolCall | null {
  const toolCallId = text(obj['toolCallId'], 128);
  if (toolCallId === undefined) return null;
  return { toolCallId, tool: toolName(obj['tool']) ?? null };
}

export function parseToolResult(obj: Record<string, unknown>): VyToolResult | null {
  const toolCallId = text(obj['toolCallId'], 128);
  if (toolCallId === undefined) return null;
  const tool = toolName(obj['tool']);
  const summary = text(obj['summary'], TOOL_SUMMARY_MAX);
  const durationRaw = obj['durationMs'];
  const missingConnector = VY_CONNECTORS.find((known) => known === obj['missingConnector']);
  const refs: VyEntityRef[] = [];
  for (const raw of Array.isArray(obj['refs']) ? (obj['refs'] as unknown[]).slice(0, REFS_MAX) : []) {
    const ref = raw as { type?: unknown; id?: unknown } | null;
    if ((ref?.type === 'task' || ref?.type === 'proposal') && typeof ref.id === 'string' && UUID_RE.test(ref.id)) {
      refs.push({ type: ref.type, id: ref.id.toLowerCase() });
    }
  }
  return {
    toolCallId,
    status: obj['status'] === 'error' ? 'error' : 'ok',
    ...(tool !== undefined ? { tool } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(typeof durationRaw === 'number' && Number.isFinite(durationRaw) && durationRaw >= 0 ? { durationMs: durationRaw } : {}),
    ...(missingConnector !== undefined ? { missingConnector } : {}),
    ...(refs.length > 0 ? { refs } : {}),
  };
}

export function addToolCall(steps: readonly VyToolStep[], call: VyToolCall): readonly VyToolStep[] {
  if (steps.length >= VY_TOOL_STEPS_MAX || steps.some((step) => step.id === call.toolCallId)) return steps;
  return [...steps, { id: call.toolCallId, tool: call.tool, status: 'running' }];
}

export function addToolResult(steps: readonly VyToolStep[], result: VyToolResult): readonly VyToolStep[] {
  const index = steps.findIndex((step) => step.id === result.toolCallId);
  if (index < 0 && steps.length >= VY_TOOL_STEPS_MAX) return steps;
  const step: VyToolStep = {
    id: result.toolCallId,
    tool: result.tool ?? steps[index]?.tool ?? null,
    status: result.status,
    ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
    ...(result.summary !== undefined ? { summary: result.summary } : {}),
    ...(result.missingConnector !== undefined ? { missingConnector: result.missingConnector } : {}),
    ...(result.refs !== undefined ? { refs: result.refs } : {}),
  };
  return index < 0 ? [...steps, step] : steps.map((existing, i) => (i === index ? step : existing));
}

export function areToolStepsEqual(a: readonly VyToolStep[] | undefined, b: readonly VyToolStep[] | undefined): boolean {
  if (a === b) return true;
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  return (a ?? []).every((step, i) => {
    const other = b![i]!;
    return (
      step.id === other.id &&
      step.tool === other.tool &&
      step.status === other.status &&
      step.durationMs === other.durationMs &&
      step.summary === other.summary &&
      step.missingConnector === other.missingConnector &&
      (step.refs?.length ?? 0) === (other.refs?.length ?? 0) &&
      (step.refs ?? []).every((ref, j) => ref.type === other.refs![j]!.type && ref.id === other.refs![j]!.id)
    );
  });
}

/** The integrations the tools of a turn reported as not connected, each once. */
export function missingConnectorsOf(steps: readonly VyToolStep[] | undefined): VyConnector[] {
  return VY_CONNECTORS.filter((connector) => (steps ?? []).some((step) => step.missingConnector === connector));
}

/** The one task or proposal an org path opens, so the brief can open the drawer instead of leaving the workspace. */
export function entityRefOfPath(path: string): VyEntityRef | null {
  const match = /^\/[^/?#]+\/(tasks|inbox)\/([^/?#]+)(?:[?#].*)?$/.exec(path);
  if (!match || !UUID_RE.test(match[2]!)) return null;
  return { type: match[1] === 'tasks' ? 'task' : 'proposal', id: match[2]!.toLowerCase() };
}

/**
 * Tasks and proposals a turn refers to: the tools' structured references first, then in-app paths in the reply. A path is
 * free text, so it counts only when `isKnown` finds the record among those the member already sees.
 */
export function entityRefsOf(
  message: { text: string; tools?: readonly VyToolStep[] | undefined },
  isKnown: (ref: VyEntityRef) => boolean,
): VyEntityRef[] {
  const refs: VyEntityRef[] = [];
  const add = (ref: VyEntityRef) => {
    if (refs.length < VY_ENTITY_CHIPS_MAX && !refs.some((known) => known.type === ref.type && known.id === ref.id)) {
      refs.push(ref);
    }
  };
  for (const step of message.tools ?? []) for (const ref of step.refs ?? []) add(ref);
  for (const match of message.text.matchAll(ENTITY_PATH_RE)) {
    const ref: VyEntityRef = { type: match[1]!.toLowerCase() === 'tasks' ? 'task' : 'proposal', id: match[2]!.toLowerCase() };
    if (isKnown(ref)) add(ref);
  }
  return refs;
}
