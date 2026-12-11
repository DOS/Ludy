// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for bounded multi-turn Ly Finance Ops loop, PII masking, stream unmasking,
// Confirmation Action Card grounding, role gating, and AI-off fallback (Wave 67b, #7934).
import { describe, expect, it } from 'vitest';
import {
  LY_OPS_AGENT_MAX_TOOL_STEPS,
  runLyOpsTurn,
  type LyOpsAgentSseEvent,
  type LyOpsStepDecider,
  type LyOpsToolExecutor,
} from '../src/index.ts';

const DOC_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';
const HALLUCINATED_ID = '99999999-9999-4999-8999-999999999999';

describe('runLyOpsTurn (Wave 67b)', () => {
  it('masks raw PII before LLM calls, unmasks streamed deltas, and grounds confirmation cards', async () => {
    const promptsSeenByLlm: string[] = [];
    let callCount = 0;

    const decider: LyOpsStepDecider = async ({ prompt }) => {
      promptsSeenByLlm.push(prompt);
      callCount += 1;
      if (callCount === 1) {
        return { kind: 'tool_call', tool: 'ly_payables_open', input: { limit: 10 } };
      }
      if (callCount === 2) {
        return { kind: 'tool_call', tool: 'ly_receivables_aging', input: { limit: 10 } };
      }
      // Put [PARTY_1] right across a 64-char chunk boundary to exercise StreamUnmasker.
      const pad = 'Theo so sach hien co, cong no nha cung cap can xem xet som la ';
      return {
        kind: 'final',
        answer: `${pad}[PARTY_1] va khach hang qua han [PARTY_2].\u200B`,
        actionIntents: [
          {
            kind: 'prepare_supplier_payment',
            purchaseDocumentId: DOC_ID,
            reason: 'Hoa don mua vao chua co de xuat thanh toan cho [PARTY_1].',
          },
          {
            kind: 'prepare_supplier_payment',
            purchaseDocumentId: HALLUCINATED_ID,
            reason: 'Hallucinated invoice should be dropped.',
          },
          {
            kind: 'draft_payment_reminder',
            partyId: PARTY_ID,
            reason: 'Khach hang [PARTY_2] qua han 45 ngay.',
          },
          {
            kind: 'draft_payment_reminder',
            partyId: HALLUCINATED_ID,
            reason: 'Hallucinated customer should be dropped.',
          },
        ],
      };
    };

    const executeTool: LyOpsToolExecutor = async (tool, _input, { shield }) => {
      if (tool === 'ly_payables_open') {
        return {
          status: 'done',
          periodLabel: '2026-10-31',
          rowCount: 1,
          durationMs: 42,
          maskedPayload: shield.maskValue({
            openInvoices: [
              {
                purchaseDocumentId: DOC_ID,
                supplierName: 'Cong ty TNHH Minh Phat',
                taxCode: '0312345678',
                bankAccount: '19001234567890',
                series: '1C26TAA',
                number: '0000123',
                amount: '32832000',
                currency: 'VND',
              },
            ],
          }),
        };
      }
      return {
        status: 'done',
        periodLabel: '2026-10-31',
        rowCount: 1,
        durationMs: 31,
        maskedPayload: shield.maskValue({
          reminders: {
            currency: 'VND',
            customers: [
              {
                partyId: PARTY_ID,
                partyName: 'Nguyen Van An',
                email: 'an.nguyen@example.com',
                phone: '0912345678',
                overdueTotal: '15500000',
                overdueCount: 2,
                oldestOverdueDays: 45,
              },
            ],
          },
        }),
      };
    };

    const events: LyOpsAgentSseEvent[] = [];
    const summary = await runLyOpsTurn({
      message: 'Kiem tra MST 0312345678 va STK 19001234567890, lien he 0912345678',
      language: 'vi',
      callerRole: 'owner',
      todayIso: '2026-10-31',
      decider,
      executeTool,
      emit: (ev) => events.push(ev),
    });

    expect(summary.stepsUsed).toBe(2);
    expect(summary.maskedCount).toBeGreaterThanOrEqual(5);
    expect(summary.cardsCount).toBe(2);

    // Zero raw PII ever reaches the LLM prompt!
    const allPromptText = promptsSeenByLlm.join('\n');
    expect(allPromptText).not.toContain('Cong ty TNHH Minh Phat');
    expect(allPromptText).not.toContain('Nguyen Van An');
    expect(allPromptText).not.toContain('0312345678');
    expect(allPromptText).not.toContain('19001234567890');
    expect(allPromptText).not.toContain('0912345678');
    expect(allPromptText).not.toContain('an.nguyen@example.com');

    // Streamed text deltas unmask placeholders and strip stealth zero-width chars.
    const fullText = events
      .filter((e): e is Extract<LyOpsAgentSseEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.delta)
      .join('');
    expect(fullText).toContain('Cong ty TNHH Minh Phat');
    expect(fullText).toContain('Nguyen Van An');
    expect(fullText).not.toContain('\u200B');

    // Only grounded action cards are emitted, with server-rehydrated decimal amounts and real names.
    const cards = events
      .filter((e): e is Extract<LyOpsAgentSseEvent, { type: 'action_card' }> => e.type === 'action_card')
      .map((e) => e.card);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({
      kind: 'prepare_supplier_payment',
      purchaseDocumentId: DOC_ID,
      partyName: 'Cong ty TNHH Minh Phat',
      invoiceRef: '1C26TAA-0000123',
      amount: '32832000',
      currency: 'VND',
      canExecute: true,
    });
    expect(cards[1]).toMatchObject({
      kind: 'draft_payment_reminder',
      partyId: PARTY_ID,
      partyName: 'Nguyen Van An',
      amount: '15500000',
      overdueCount: 2,
      oldestOverdueDays: 45,
      canExecute: true,
    });

    // Done event emitted cleanly.
    const done = events.find((e) => e.type === 'done');
    expect(done).toMatchObject({
      type: 'done',
      stepsUsed: 2,
      mode: 'ai',
    });
  });

  it('enforces max tool steps and forces final synthesis after 4 tool calls', async () => {
    let toolCalls = 0;
    const decider: LyOpsStepDecider = async ({ allowTools }) => {
      if (allowTools) {
        return { kind: 'tool_call', tool: 'ly_finance_overview', input: { range: 'last_30_days' } };
      }
      return { kind: 'final', answer: 'Tong hop sau 4 buoc doc so.', actionIntents: [] };
    };
    const executeTool: LyOpsToolExecutor = async () => {
      toolCalls += 1;
      return { status: 'done', periodLabel: 'last_30_days', rowCount: 4, durationMs: 12, maskedPayload: { ok: true } };
    };

    const events: LyOpsAgentSseEvent[] = [];
    const result = await runLyOpsTurn({
      message: 'Xem tong quan',
      language: 'vi',
      callerRole: 'member',
      decider,
      executeTool,
      emit: (ev) => events.push(ev),
    });

    expect(toolCalls).toBe(LY_OPS_AGENT_MAX_TOOL_STEPS);
    expect(result.stepsUsed).toBe(LY_OPS_AGENT_MAX_TOOL_STEPS);
  });

  it('restricts privileged supplier payment action cards for non-admin roles', async () => {
    let round = 0;
    const decider: LyOpsStepDecider = async () => {
      round += 1;
      if (round === 1) {
        return { kind: 'tool_call', tool: 'ly_payables_open', input: {} };
      }
      return {
        kind: 'final',
        answer: 'Co 1 hoa don cho thanh toan.',
        actionIntents: [
          {
            kind: 'prepare_supplier_payment',
            purchaseDocumentId: DOC_ID,
            reason: 'Chua co de xuat thanh toan.',
          },
        ],
      };
    };

    const executeTool: LyOpsToolExecutor = async (_tool, _input, { shield }) => ({
      status: 'done',
      rowCount: 1,
      durationMs: 10,
      maskedPayload: shield.maskValue({
        openInvoices: [{ purchaseDocumentId: DOC_ID, supplierName: 'NCC Alpha', amount: '5000000', currency: 'VND' }],
      }),
    });

    const events: LyOpsAgentSseEvent[] = [];
    await runLyOpsTurn({
      message: 'Xem cong no 331',
      language: 'vi',
      callerRole: 'member',
      decider,
      executeTool,
      emit: (ev) => events.push(ev),
    });

    const cards = events
      .filter((e): e is Extract<LyOpsAgentSseEvent, { type: 'action_card' }> => e.type === 'action_card')
      .map((e) => e.card);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.canExecute).toBe(false);
    expect(cards[0]?.roleRestricted).toBe(true);
  });

  it('returns deterministic fallback cleanly with zero LLM/tool calls when AI is not configured', async () => {
    let toolCalled = false;
    const events: LyOpsAgentSseEvent[] = [];
    const result = await runLyOpsTurn({
      message: 'Xem dong tien',
      language: 'vi',
      callerRole: 'owner',
      executeTool: async () => {
        toolCalled = true;
        return { status: 'done', rowCount: 0, durationMs: 0, maskedPayload: {} };
      },
      emit: (ev) => events.push(ev),
    });

    expect(toolCalled).toBe(false);
    expect(result.stepsUsed).toBe(0);
    expect(events).toEqual([
      {
        type: 'done',
        stepsUsed: 0,
        privacyShield: { maskedCount: 0 },
        mode: 'deterministic_fallback',
        fallbackReason: 'AI_NOT_CONFIGURED',
      },
    ]);
  });
});
