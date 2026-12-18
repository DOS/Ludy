// SPDX-License-Identifier: AGPL-3.0-only
// Retry, draft reset, pending-recovery locking, and WCAG/mobile layout for multi-invoice bank reconciliation (#9291, #9826).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { BankMultiMatch, CashVoucherRequest } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  client: {},
  queryClient: { invalidateQueries: vi.fn() },
  errorMessage: (e: unknown) => String(e),
}));

const { AllocationEditor, submitMultiMatchLines } = await import('../src/components/bank-multi-match-panel.tsx');

const makeDraft = (lineId: string, amount: string): CashVoucherRequest => ({
  type: 'bank_credit',
  date: '2026-10-05',
  cashAccount: '1121',
  partyId: 'party-1',
  description: `Line ${lineId}`,
  lines: [{ account: '131', amount, memo: `Thu ${amount}` }],
  bankLineId: lineId,
  matchedBy: { kind: 'manual' },
  legalEntityId: 'entity-1',
});

describe('submitMultiMatchLines (#9291)', () => {
  it('clears rejected draft and rotates idempotency key on deterministic 4xx refusal so retry re-checks edited amounts', async () => {
    const pendingDrafts: Record<string, CashVoucherRequest> = {};
    const keys: Record<string, string> = { L1: 'key-1' };
    let keySeq = 1;
    const nextKey = () => `key-${++keySeq}`;
    const asked: Array<{ bankLineId: string; proposalId: string }> = [];
    const draftEvents: Array<[string, string | null]> = [];

    const checkCandidates = vi
      .fn()
      .mockResolvedValueOnce({ drafts: [{ bankLineId: 'L1', request: makeDraft('L1', '5000000') }] })
      .mockResolvedValueOnce({ drafts: [{ bankLineId: 'L1', request: makeDraft('L1', '4000000') }] });

    const requestProposal = vi
      .fn()
      .mockRejectedValueOnce({ status: 422, code: 'VOUCHER_INVALID' })
      .mockResolvedValueOnce({ proposalId: 'prop-1' });

    // First attempt gets a deterministic 422 refusal.
    await expect(
      submitMultiMatchLines({
        pendingLineIds: ['L1'],
        partyId: 'party-1',
        allocations: [{ bankLineId: 'L1', invoiceId: 'I1', amount: '5000000' }],
        pendingDrafts,
        keys,
        nextKey,
        checkCandidates,
        requestProposal,
        onAsked: (entry) => asked.push(entry),
        onPendingDraftChange: (lineId, draft) => draftEvents.push([lineId, draft ? draft.lines[0]?.amount ?? null : null]),
      }),
    ).rejects.toMatchObject({ status: 422 });

    expect(pendingDrafts.L1).toBeUndefined();
    expect(keys.L1).toBe('key-2');
    expect(draftEvents).toEqual([
      ['L1', '5000000'],
      ['L1', null],
    ]);

    // Retry after editing the amount must re-call checkCandidates and send the fresh draft with the rotated key.
    await submitMultiMatchLines({
      pendingLineIds: ['L1'],
      partyId: 'party-1',
      allocations: [{ bankLineId: 'L1', invoiceId: 'I1', amount: '4000000' }],
      pendingDrafts,
      keys,
      nextKey,
      checkCandidates,
      requestProposal,
      onAsked: (entry) => asked.push(entry),
      onPendingDraftChange: (lineId, draft) => draftEvents.push([lineId, draft ? draft.lines[0]?.amount ?? null : null]),
    });

    expect(checkCandidates).toHaveBeenCalledTimes(2);
    expect(requestProposal).toHaveBeenNthCalledWith(2, {
      command: 'finance.voucher.record',
      idempotencyKey: 'key-2',
      input: makeDraft('L1', '4000000'),
    });
    expect(asked).toEqual([{ bankLineId: 'L1', proposalId: 'prop-1' }]);
    expect(pendingDrafts.L1).toBeUndefined();
    expect(keys.L1).toBe('key-3');
  });

  it('keeps draft and idempotency key on uncertain failure so retry recovers without re-checking candidates', async () => {
    const pendingDrafts: Record<string, CashVoucherRequest> = {};
    const keys: Record<string, string> = { L1: 'key-1' };
    let keySeq = 1;
    const nextKey = () => `key-${++keySeq}`;
    const asked: Array<{ bankLineId: string; proposalId: string }> = [];
    const draftEvents: Array<[string, boolean]> = [];

    const firstDraft = makeDraft('L1', '5000000');
    const checkCandidates = vi.fn().mockResolvedValue({ drafts: [{ bankLineId: 'L1', request: firstDraft }] });
    const requestProposal = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ proposalId: 'prop-recovered' });

    await expect(
      submitMultiMatchLines({
        pendingLineIds: ['L1'],
        partyId: 'party-1',
        allocations: [{ bankLineId: 'L1', invoiceId: 'I1', amount: '5000000' }],
        pendingDrafts,
        keys,
        nextKey,
        checkCandidates,
        requestProposal,
        onAsked: (entry) => asked.push(entry),
        onPendingDraftChange: (lineId, draft) => draftEvents.push([lineId, draft !== null]),
      }),
    ).rejects.toThrow('Failed to fetch');

    // Draft and key remain pending recovery so editing stays locked.
    expect(pendingDrafts.L1).toEqual(firstDraft);
    expect(keys.L1).toBe('key-1');
    expect(draftEvents).toEqual([['L1', true]]);

    // Retry replays the exact same draft and idempotency key without re-calling checkCandidates.
    await submitMultiMatchLines({
      pendingLineIds: ['L1'],
      partyId: 'party-1',
      allocations: [{ bankLineId: 'L1', invoiceId: 'I1', amount: '5000000' }],
      pendingDrafts,
      keys,
      nextKey,
      checkCandidates,
      requestProposal,
      onAsked: (entry) => asked.push(entry),
      onPendingDraftChange: (lineId, draft) => draftEvents.push([lineId, draft !== null]),
    });

    expect(checkCandidates).toHaveBeenCalledTimes(1);
    expect(requestProposal).toHaveBeenNthCalledWith(2, {
      command: 'finance.voucher.record',
      idempotencyKey: 'key-1',
      input: firstDraft,
    });
    expect(asked).toEqual([{ bankLineId: 'L1', proposalId: 'prop-recovered' }]);
    expect(pendingDrafts.L1).toBeUndefined();
    expect(keys.L1).toBe('key-2');
  });

  it('unlocks editing if a recovery retry receives a deterministic 409 refusal', async () => {
    const firstDraft = makeDraft('L1', '5000000');
    const pendingDrafts: Record<string, CashVoucherRequest> = { L1: firstDraft };
    const keys: Record<string, string> = { L1: 'key-1' };
    let keySeq = 1;
    const nextKey = () => `key-${++keySeq}`;
    const checkCandidates = vi.fn();
    const requestProposal = vi.fn().mockRejectedValueOnce({ status: 409, code: 'BANK_LINE_PROPOSED' });
    const draftEvents: Array<[string, boolean]> = [];

    await expect(
      submitMultiMatchLines({
        pendingLineIds: ['L1'],
        partyId: 'party-1',
        allocations: [{ bankLineId: 'L1', invoiceId: 'I1', amount: '5000000' }],
        pendingDrafts,
        keys,
        nextKey,
        checkCandidates,
        requestProposal,
        onAsked: vi.fn(),
        onPendingDraftChange: (lineId, draft) => draftEvents.push([lineId, draft !== null]),
      }),
    ).rejects.toMatchObject({ status: 409 });

    expect(checkCandidates).not.toHaveBeenCalled();
    expect(pendingDrafts.L1).toBeUndefined();
    expect(keys.L1).toBe('key-2');
    expect(draftEvents).toEqual([
      ['L1', true],
      ['L1', false],
    ]);
  });
});

describe('BankMultiMatchPanel WCAG 4.1.2 & mobile layout (#9826)', () => {
  it('uses useId-prefixed amount IDs, responsive mobile amount rows, break-words labels, and text-destructive on over-allocated lines', () => {
    const qc = new QueryClient();
    const match: BankMultiMatch = {
      mode: 'one_to_many',
      fit: 'partial',
      partyId: '00000000-0000-4000-8000-000000000001',
      truncated: false,
      lines: [
        {
          id: '00000000-0000-4000-8000-0000000000a1',
          date: '2026-12-01',
          amount: '5000000',
          inflow: true,
        },
      ],
      invoices: [
        {
          id: '00000000-0000-4000-8000-0000000000b1',
          series: '1C26TAA',
          number: '0000001',
          date: '2026-11-20',
          total: '6000000',
          open: '6000000',
        },
      ],
      allocations: [
        {
          bankLineId: '00000000-0000-4000-8000-0000000000a1',
          invoiceId: '00000000-0000-4000-8000-0000000000b1',
          amount: '6000000',
        },
      ],
      unallocated: [],
      drafts: [],
    };

    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AllocationEditor slug="acme" match={match} onDone={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).not.toContain('id="mm-');
    expect(html).toMatch(/id="[^"]+-mm-00000000-0000-4000-8000-0000000000a1:00000000-0000-4000-8000-0000000000b1"/);
    expect(html).toContain('flex-col');
    expect(html).toContain('sm:flex-row');
    expect(html).toContain('w-full');
    expect(html).toContain('sm:w-40');
    expect(html).toContain('min-w-0 flex-1 break-words');
    expect(html).toMatch(/<li[^>]*class="text-destructive"[^>]*data-testid="bank-multi-match-rest"/);
  });

  it('associates PartyCombobox via explicit Label htmlFor + inputProps.id instead of wrapping combobox in <label>', () => {
    const source = readFileSync(new URL('../src/components/bank-multi-match-panel.tsx', import.meta.url), 'utf8');
    expect(source).toContain('<Label htmlFor={partyInputId}');
    expect(source).toContain('inputProps={{ id: partyInputId }}');
    expect(source).not.toMatch(/<label[^>]*>\s*<span[^>]*>\{t\('party'\)\}<\/span>\s*<PartyCombobox/);
  });
});
