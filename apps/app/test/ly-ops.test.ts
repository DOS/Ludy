// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Interactive Ly Finance Drawer SSE parser, state reducer, width bounds,
// Confirmation Action Card confirmation/dismissal, and deterministic fallback transitions (Wave 67b, #7934).
import { describe, expect, it } from 'vitest';
import {
  LY_DRAWER_DEFAULT_WIDTH,
  LY_DRAWER_MAX_WIDTH,
  LY_DRAWER_MIN_WIDTH,
  clampLyDrawerWidth,
  createInitialLyOpsState,
  lyOpsReducer,
  parseLyOpsSseBuffer,
} from '../src/lib/ly-ops.ts';

const DOC_ID = '11111111-1111-4111-8111-111111111111';

describe('Ly Ops Drawer client state & SSE parser (Wave 67b)', () => {
  it('clamps desktop drawer width strictly between 360px and 640px', () => {
    expect(clampLyDrawerWidth(200)).toBe(LY_DRAWER_MIN_WIDTH);
    expect(clampLyDrawerWidth(420)).toBe(420);
    expect(clampLyDrawerWidth(900)).toBe(LY_DRAWER_MAX_WIDTH);
    expect(clampLyDrawerWidth(Number.NaN)).toBe(LY_DRAWER_DEFAULT_WIDTH);
  });

  it('parses chunked SSE frames and preserves trailing partial frames', () => {
    const chunk1 =
      'event: tool_trace\ndata: {"type":"tool_trace","step":1,"tool":"ly_payables_open","status":"running"}\n\n' +
      'event: text_delta\ndata: {"type":"text_del';
    const first = parseLyOpsSseBuffer(chunk1);
    expect(first.events).toHaveLength(1);
    expect(first.events[0]).toEqual({
      type: 'tool_trace',
      step: 1,
      tool: 'ly_payables_open',
      status: 'running',
    });

    const chunk2 = `${first.rest}ta","delta":"Theo so sach hien co..."}\n\n`;
    const second = parseLyOpsSseBuffer(chunk2);
    expect(second.events).toEqual([{ type: 'text_delta', delta: 'Theo so sach hien co...' }]);
    expect(second.rest).toBe('');
  });

  it('applies tool_trace updates, text deltas, action cards, confirmation, and dismissal cleanly', () => {
    let state = createInitialLyOpsState();
    state = lyOpsReducer(state, { type: 'start_turn', id: 't1', question: 'Xem cong no 331' });
    expect(state.streamingTurnId).toBe('t1');

    state = lyOpsReducer(state, {
      type: 'sse_event',
      turnId: 't1',
      event: { type: 'tool_trace', step: 1, tool: 'ly_payables_open', status: 'running' },
    });
    state = lyOpsReducer(state, {
      type: 'sse_event',
      turnId: 't1',
      event: {
        type: 'tool_trace',
        step: 1,
        tool: 'ly_payables_open',
        status: 'done',
        periodLabel: '2026-10-31',
        rowCount: 3,
        durationMs: 45,
      },
    });
    expect(state.turns[0]?.traces).toHaveLength(1);
    expect(state.turns[0]?.traces[0]?.status).toBe('done');
    expect(state.turns[0]?.traces[0]?.rowCount).toBe(3);

    state = lyOpsReducer(state, {
      type: 'sse_event',
      turnId: 't1',
      event: { type: 'text_delta', delta: 'Co 3 hoa don cho thanh toan.' },
    });
    state = lyOpsReducer(state, {
      type: 'sse_event',
      turnId: 't1',
      event: {
        type: 'action_card',
        card: {
          id: `prepare_supplier_payment:${DOC_ID}`,
          kind: 'prepare_supplier_payment',
          title: 'De xuat thanh toan cho NCC A',
          reason: 'Hoa don qua han 10 ngay.',
          purchaseDocumentId: DOC_ID,
          partyName: 'NCC A',
          amount: '12500000',
          currency: 'VND',
          canExecute: true,
        },
      },
    });
    state = lyOpsReducer(state, {
      type: 'sse_event',
      turnId: 't1',
      event: {
        type: 'done',
        stepsUsed: 1,
        privacyShield: { maskedCount: 4 },
        mode: 'ai',
      },
    });

    expect(state.streamingTurnId).toBeNull();
    expect(state.turns[0]?.status).toBe('done');
    expect(state.turns[0]?.maskedCount).toBe(4);
    expect(state.turns[0]?.cards).toHaveLength(1);

    state = lyOpsReducer(state, {
      type: 'confirm_card',
      turnId: 't1',
      cardId: `prepare_supplier_payment:${DOC_ID}`,
      proposalId: 'prop-123',
    });
    expect(state.turns[0]?.cards[0]?.confirmedProposalId).toBe('prop-123');

    state = lyOpsReducer(state, {
      type: 'dismiss_card',
      turnId: 't1',
      cardId: `prepare_supplier_payment:${DOC_ID}`,
    });
    expect(state.turns[0]?.cards[0]?.dismissed).toBe(true);
  });

  it('switches cleanly to deterministic fallback when AI is off or budget exhausted', () => {
    let state = createInitialLyOpsState();
    state = lyOpsReducer(state, { type: 'start_turn', id: 't2', question: 'Xem VAT' });
    state = lyOpsReducer(state, {
      type: 'sse_event',
      turnId: 't2',
      event: {
        type: 'done',
        stepsUsed: 0,
        privacyShield: { maskedCount: 0 },
        mode: 'deterministic_fallback',
        fallbackReason: 'AI_OFF',
      },
    });
    expect(state.fallbackReason).toBe('AI_OFF');
    expect(state.streamingTurnId).toBeNull();
  });
});
