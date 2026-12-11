// SPDX-License-Identifier: AGPL-3.0-only
// Typed SSE client, AbortController cancel support, width persistence, and pure drawer state
// reducer for the Interactive Ly Finance Operations Drawer (Wave 67b, #7934).
import {
  zLyOpsSseEvent,
  type LyActionDraftContract,
  type LyConfirmationActionCard,
  type LyOpsFallbackReason,
  type LyOpsLanguage,
  type LyOpsSseEvent,
  type LyOpsToolName,
  type LyOpsTraceStatus,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { accessToken } from './auth.ts';
import { apiErrorFromResponse } from './errors.ts';
import { requestHeaders } from './org-access.ts';

export const LY_DRAWER_WIDTH_KEY = 'ludy-ly-drawer-width';
export const LY_DRAWER_MIN_WIDTH = 360;
export const LY_DRAWER_MAX_WIDTH = 640;
export const LY_DRAWER_DEFAULT_WIDTH = 420;
export const LY_DRAWER_COMPACT_WIDTH = 380;
export const LY_DRAWER_WIDE_WIDTH = 560;
export const LY_DRAWER_STEP_PX = 24;

export function clampLyDrawerWidth(width: number): number {
  if (!Number.isFinite(width)) return LY_DRAWER_DEFAULT_WIDTH;
  return Math.max(LY_DRAWER_MIN_WIDTH, Math.min(LY_DRAWER_MAX_WIDTH, Math.round(width)));
}

export function readSavedLyDrawerWidth(): number {
  try {
    const raw = globalThis.localStorage?.getItem(LY_DRAWER_WIDTH_KEY);
    if (!raw) return LY_DRAWER_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampLyDrawerWidth(parsed) : LY_DRAWER_DEFAULT_WIDTH;
  } catch {
    return LY_DRAWER_DEFAULT_WIDTH;
  }
}

export function saveLyDrawerWidth(width: number): void {
  try {
    globalThis.localStorage?.setItem(LY_DRAWER_WIDTH_KEY, String(clampLyDrawerWidth(width)));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export interface LyOpsTraceItem {
  readonly step: number;
  readonly tool: LyOpsToolName;
  readonly status: LyOpsTraceStatus;
  readonly periodLabel?: string | undefined;
  readonly rowCount?: number | undefined;
  readonly durationMs?: number | undefined;
}

export interface LyOpsCardState {
  readonly card: LyConfirmationActionCard;
  readonly dismissed: boolean;
  readonly confirmedProposalId?: string | undefined;
}

export interface LyOpsTurn {
  readonly id: string;
  readonly question: string;
  readonly traces: readonly LyOpsTraceItem[];
  readonly answer: string;
  readonly cards: readonly LyOpsCardState[];
  readonly actionDraft?: LyActionDraftContract | null | undefined;
  readonly actionDraftDismissed?: boolean | undefined;
  readonly status: 'streaming' | 'done' | 'error';
  readonly errorCode?: string | undefined;
  readonly maskedCount: number;
  readonly stepsUsed: number;
  readonly fallbackReason?: LyOpsFallbackReason | undefined;
}

export interface LyOpsDrawerState {
  readonly turns: readonly LyOpsTurn[];
  readonly streamingTurnId: string | null;
  readonly fallbackReason: LyOpsFallbackReason | null;
}

export function createInitialLyOpsState(): LyOpsDrawerState {
  return {
    turns: [],
    streamingTurnId: null,
    fallbackReason: null,
  };
}

export type LyOpsAction =
  | { readonly type: 'start_turn'; readonly id: string; readonly question: string }
  | { readonly type: 'sse_event'; readonly turnId: string; readonly event: LyOpsSseEvent }
  | { readonly type: 'turn_failed'; readonly turnId: string; readonly code: string }
  | { readonly type: 'turn_aborted'; readonly turnId: string }
  | { readonly type: 'dismiss_card'; readonly turnId: string; readonly cardId: string }
  | { readonly type: 'confirm_card'; readonly turnId: string; readonly cardId: string; readonly proposalId?: string | undefined }
  | { readonly type: 'set_action_draft'; readonly turnId: string; readonly draft: LyActionDraftContract }
  | { readonly type: 'dismiss_action_draft'; readonly turnId: string }
  | { readonly type: 'finish_with_note'; readonly turnId: string; readonly note: string }
  | { readonly type: 'clear' };

function updateTurn(
  turns: readonly LyOpsTurn[],
  turnId: string,
  updater: (turn: LyOpsTurn) => LyOpsTurn,
): readonly LyOpsTurn[] {
  return turns.map((t) => (t.id === turnId ? updater(t) : t));
}

export function lyOpsReducer(state: LyOpsDrawerState, action: LyOpsAction): LyOpsDrawerState {
  switch (action.type) {
    case 'start_turn': {
      const nextTurn: LyOpsTurn = {
        id: action.id,
        question: action.question,
        traces: [],
        answer: '',
        cards: [],
        status: 'streaming',
        maskedCount: 0,
        stepsUsed: 0,
      };
      return {
        ...state,
        turns: [...state.turns, nextTurn],
        streamingTurnId: action.id,
      };
    }

    case 'sse_event': {
      const { turnId, event } = action;
      if (event.type === 'tool_trace') {
        return {
          ...state,
          turns: updateTurn(state.turns, turnId, (turn) => {
            const idx = turn.traces.findIndex((tr) => tr.step === event.step && tr.tool === event.tool);
            const nextTrace: LyOpsTraceItem = {
              step: event.step,
              tool: event.tool,
              status: event.status,
              ...(event.periodLabel !== undefined ? { periodLabel: event.periodLabel } : {}),
              ...(event.rowCount !== undefined ? { rowCount: event.rowCount } : {}),
              ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            };
            if (idx === -1) {
              return { ...turn, traces: [...turn.traces, nextTrace] };
            }
            const nextTraces = turn.traces.slice();
            nextTraces[idx] = nextTrace;
            return { ...turn, traces: nextTraces };
          }),
        };
      }
      if (event.type === 'text_delta') {
        return {
          ...state,
          turns: updateTurn(state.turns, turnId, (turn) => ({
            ...turn,
            answer: turn.answer + event.delta,
          })),
        };
      }
      if (event.type === 'action_card') {
        return {
          ...state,
          turns: updateTurn(state.turns, turnId, (turn) => {
            if (turn.cards.some((c) => c.card.id === event.card.id)) return turn;
            return {
              ...turn,
              cards: [...turn.cards, { card: event.card, dismissed: false }],
            };
          }),
        };
      }
      if (event.type === 'done') {
        const nextFallback = event.mode === 'deterministic_fallback' ? (event.fallbackReason ?? 'AI_OFF') : null;
        return {
          ...state,
          streamingTurnId: state.streamingTurnId === turnId ? null : state.streamingTurnId,
          fallbackReason: nextFallback ?? state.fallbackReason,
          turns: updateTurn(state.turns, turnId, (turn) => ({
            ...turn,
            status: 'done',
            stepsUsed: event.stepsUsed,
            maskedCount: event.privacyShield.maskedCount,
            ...(nextFallback ? { fallbackReason: nextFallback } : {}),
          })),
        };
      }
      if (event.type === 'error') {
        const fallbackFromError: LyOpsFallbackReason | null =
          event.code === 'AI_BUDGET_EXHAUSTED'
            ? 'AI_BUDGET_EXHAUSTED'
            : event.code === 'KILL_SWITCH_ON'
              ? 'KILL_SWITCH_ON'
              : null;
        return {
          ...state,
          streamingTurnId: state.streamingTurnId === turnId ? null : state.streamingTurnId,
          fallbackReason: fallbackFromError ?? state.fallbackReason,
          turns: updateTurn(state.turns, turnId, (turn) => ({
            ...turn,
            status: 'error',
            errorCode: event.code,
            ...(fallbackFromError ? { fallbackReason: fallbackFromError } : {}),
          })),
        };
      }
      return state;
    }

    case 'turn_failed':
      return {
        ...state,
        streamingTurnId: state.streamingTurnId === action.turnId ? null : state.streamingTurnId,
        turns: updateTurn(state.turns, action.turnId, (turn) => ({
          ...turn,
          status: 'error',
          errorCode: action.code,
        })),
      };

    case 'turn_aborted':
      return {
        ...state,
        streamingTurnId: state.streamingTurnId === action.turnId ? null : state.streamingTurnId,
        turns: updateTurn(state.turns, action.turnId, (turn) => ({
          ...turn,
          status: 'done',
        })),
      };

    case 'dismiss_card':
      return {
        ...state,
        turns: updateTurn(state.turns, action.turnId, (turn) => ({
          ...turn,
          cards: turn.cards.map((c) => (c.card.id === action.cardId ? { ...c, dismissed: true } : c)),
        })),
      };

    case 'confirm_card':
      return {
        ...state,
        turns: updateTurn(state.turns, action.turnId, (turn) => ({
          ...turn,
          cards: turn.cards.map((c) =>
            c.card.id === action.cardId
              ? { ...c, confirmedProposalId: action.proposalId ?? 'confirmed' }
              : c,
          ),
        })),
      };

    case 'set_action_draft':
      return {
        ...state,
        streamingTurnId: state.streamingTurnId === action.turnId ? null : state.streamingTurnId,
        turns: updateTurn(state.turns, action.turnId, (turn) => ({
          ...turn,
          actionDraft: action.draft,
          actionDraftDismissed: false,
          status: 'done',
        })),
      };

    case 'dismiss_action_draft':
      return {
        ...state,
        turns: updateTurn(state.turns, action.turnId, (turn) => ({
          ...turn,
          actionDraftDismissed: true,
        })),
      };

    case 'finish_with_note':
      return {
        ...state,
        streamingTurnId: state.streamingTurnId === action.turnId ? null : state.streamingTurnId,
        turns: updateTurn(state.turns, action.turnId, (turn) => ({
          ...turn,
          answer: action.note,
          status: 'done',
        })),
      };

    case 'clear':
      return {
        ...createInitialLyOpsState(),
        fallbackReason: state.fallbackReason,
      };
  }
}

/**
 * Parses complete SSE frames from a text buffer, returning parsed LyOpsSseEvents and the remaining partial buffer.
 */
export function parseLyOpsSseBuffer(buffer: string): {
  readonly events: LyOpsSseEvent[];
  readonly rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  const events: LyOpsSseEvent[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    try {
      const raw = JSON.parse(dataLines.join('\n')) as unknown;
      const parsed = zLyOpsSseEvent.safeParse(raw);
      if (parsed.success) {
        events.push(parsed.data);
      }
    } catch {
      // Ignore malformed SSE payloads safely.
    }
  }

  return { events, rest };
}

export async function* streamLyOpsTurn(params: {
  readonly orgId: string;
  readonly orgSlug?: string | undefined;
  readonly message: string;
  readonly legalEntityId?: string | undefined;
  readonly language: LyOpsLanguage;
  readonly signal?: AbortSignal | undefined;
}): AsyncGenerator<LyOpsSseEvent, void, void> {
  const token = await accessToken();
  const headers: Record<string, string> = {
    ...requestHeaders(token, params.orgSlug ?? null),
    'content-type': 'application/json',
    accept: 'text/event-stream',
  };

  const response = await fetch(apiUrl(`/api/orgs/${encodeURIComponent(params.orgId)}/finance/ly-ops/stream`), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      message: params.message,
      ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
      language: params.language,
    }),
    ...(params.signal ? { signal: params.signal } : {}),
  });

  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  if (!response.body) {
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { events, rest } = parseLyOpsSseBuffer(buffer);
      buffer = rest;
      for (const ev of events) {
        yield ev;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const { events } = parseLyOpsSseBuffer(`${buffer}\n\n`);
      for (const ev of events) {
        yield ev;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
