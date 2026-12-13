// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 77 (#8472): the closed-contract recovery queue on the Closed tab.
// - Grouping by reason (declined, expired, voided), each list kept to its own status, deduplicated, confidential left out
// - The 30 and 90 day windows and newest-first order, with the closing date per status
// - Per-currency Decimal totals (0.10 + 0.20 = 0.30, VND and USD never summed), missing values counted apart
// - The offered value read from the envelope detail (pricing table total, else the deposit) and the decline date
// - Vy drafts with any signing link sentence dropped, and the new version title sent to Vy
// - Copy-only VI/EN re-engage texts per reason (no em or en dashes), Vy text plus the deterministic reason paragraph
// - SignClosedRecoveryView SSR (groups, totals, clone only when allowed, no Vy for viewers, empty, alerts, show more)
import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  CLOSED_RECOVERY_REASONS,
  buildClosedRecoveryMessage,
  buildClosedRecoveryQueue,
  closedAtOf,
  closedRecoveryDetailFromEnvelope,
  closedRecoveryReasonNote,
  closedRecoveryTone,
  closedRecoveryTotals,
  closedRecoveryTruncated,
  closedRecoveryVyDocTitle,
  composeVyRecoveryMessage,
  isWithinRecoveryWindow,
  pickRecoveryContact,
  resolveRecoveryDraft,
  stripLinkSentences,
  type ClosedRecoveryEnvelope,
  type ClosedRecoveryRow,
} from '../src/lib/sign-closed-recovery.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
  };
});

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    // Only the AI meter read is wired; no `sign.ai.draft_invite`, so the panel shows no Vy control.
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({ queryKey: ['ai', 'meter', 'sign'], queryFn: () => Promise.resolve(undefined) }),
        },
      },
    },
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    listEnvelopes: vitest.fn(() => new Promise(() => undefined)),
    getEnvelope: vitest.fn(),
  },
}));

// The real button reads the AI meter through a query; these tests only check where the Vy part shows.
vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({ children, 'data-testid': testId }: { children?: ReactNode; 'data-testid'?: string }) =>
      h('button', { type: 'button', 'data-testid': testId }, children),
  };
});

import {
  SignClosedRecoveryPanel,
  SignClosedRecoveryView,
  type ClosedRecoveryVy,
} from '../src/components/sign/sign-closed-recovery-panel.tsx';

const NOW_MS = Date.parse('2026-12-10T05:00:00Z');
const DASHES = /[\u2013\u2014]/;

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function daysAgo(days: number): string {
  return new Date(NOW_MS - days * 86_400_000).toISOString();
}

function makeEnvelope(
  n: number,
  overrides: Partial<ClosedRecoveryEnvelope> & Pick<ClosedRecoveryEnvelope, 'status'>,
): ClosedRecoveryEnvelope {
  return {
    id: uid(n),
    title: `Hợp đồng dịch vụ ${String(n)}`,
    sourceKind: 'upload',
    updatedAt: daysAgo(3),
    voidedAt: null,
    expiredAt: null,
    recipients: [{ displayName: `Chị Lan ${String(n)}`, status: 'pending', signerRole: 'signer' }],
    ...overrides,
  };
}

function makeRow(overrides: Partial<ClosedRecoveryRow> & Pick<ClosedRecoveryRow, 'reason'>): ClosedRecoveryRow {
  return {
    envelopeId: uid(900),
    title: 'Hợp đồng thiết kế logo',
    sourceKind: 'upload',
    closedAt: daysAgo(2),
    closedYmd: '2026-12-08',
    displayYmd: '2026-12-08',
    contactName: 'Chị Mai',
    declineReason: null,
    amount: null,
    amountSource: null,
    currency: 'VND',
    ...overrides,
  };
}

function renderWith(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('closed recovery queue: grouping, window and order', () => {
  it('keeps each list to its own status, groups in a fixed order, dedupes and leaves confidential sources out', () => {
    const queue = buildClosedRecoveryQueue({
      declined: [
        makeEnvelope(1, { status: 'declined', updatedAt: daysAgo(5) }),
        makeEnvelope(2, { status: 'declined', updatedAt: daysAgo(1) }),
        // A stale row whose status changed since: it is not declined, so it is not listed here.
        makeEnvelope(3, { status: 'sent', updatedAt: daysAgo(1) }),
        makeEnvelope(4, { status: 'declined', sourceKind: 'hr_contract', updatedAt: daysAgo(1) }),
      ],
      expired: [
        makeEnvelope(5, { status: 'expired', expiredAt: daysAgo(10) }),
        makeEnvelope(6, { status: 'expired', sourceKind: 'meeting_minutes', expiredAt: daysAgo(2) }),
      ],
      voided: [
        makeEnvelope(7, { status: 'voided', voidedAt: daysAgo(4) }),
        makeEnvelope(7, { status: 'voided', voidedAt: daysAgo(4) }),
      ],
      nowMs: NOW_MS,
      windowDays: 30,
    });
    expect(queue.groups.map((g) => g.reason)).toEqual([...CLOSED_RECOVERY_REASONS]);
    expect(queue.groups[0]?.rows.map((r) => r.envelopeId)).toEqual([uid(2), uid(1)]);
    expect(queue.groups[1]?.rows.map((r) => r.envelopeId)).toEqual([uid(5)]);
    expect(queue.groups[2]?.rows.map((r) => r.envelopeId)).toEqual([uid(7)]);
    expect(queue.rowCount).toBe(4);
  });

  it('applies the 30 and 90 day windows to the closing date of each status', () => {
    const lists = {
      declined: [makeEnvelope(11, { status: 'declined' as const, updatedAt: daysAgo(45) })],
      expired: [makeEnvelope(12, { status: 'expired' as const, expiredAt: daysAgo(20), updatedAt: daysAgo(1) })],
      voided: [
        makeEnvelope(13, { status: 'voided' as const, voidedAt: daysAgo(80), updatedAt: daysAgo(1) }),
        makeEnvelope(14, { status: 'voided' as const, voidedAt: daysAgo(120) }),
      ],
    };
    const thirty = buildClosedRecoveryQueue({ ...lists, nowMs: NOW_MS, windowDays: 30 });
    expect(thirty.windowDays).toBe(30);
    expect(thirty.groups.flatMap((g) => g.rows.map((r) => r.envelopeId))).toEqual([uid(12)]);
    const ninety = buildClosedRecoveryQueue({ ...lists, nowMs: NOW_MS, windowDays: 90 });
    expect(ninety.groups.flatMap((g) => g.rows.map((r) => r.envelopeId))).toEqual([uid(11), uid(12), uid(13)]);
  });

  it('dates a row by voidedAt, expiredAt, or the last update for a decline, and orders ties by id', () => {
    expect(closedAtOf(makeEnvelope(21, { status: 'voided', voidedAt: daysAgo(4), updatedAt: daysAgo(1) }))).toBe(daysAgo(4));
    expect(closedAtOf(makeEnvelope(22, { status: 'expired', expiredAt: null, updatedAt: daysAgo(6) }))).toBe(daysAgo(6));
    expect(closedAtOf(makeEnvelope(23, { status: 'declined', updatedAt: 'not a date' }))).toBeNull();
    expect(isWithinRecoveryWindow(daysAgo(30), NOW_MS, 30)).toBe(true);
    expect(isWithinRecoveryWindow(daysAgo(31), NOW_MS, 30)).toBe(false);
    expect(isWithinRecoveryWindow('garbage', NOW_MS, 90)).toBe(false);
    const tie = buildClosedRecoveryQueue({
      voided: [
        makeEnvelope(25, { status: 'voided', voidedAt: daysAgo(2) }),
        makeEnvelope(24, { status: 'voided', voidedAt: daysAgo(2) }),
      ],
      nowMs: NOW_MS,
      windowDays: 30,
    });
    expect(tie.groups[2]?.rows.map((r) => r.envelopeId)).toEqual([uid(24), uid(25)]);
    expect(tie.groups[2]?.rows[0]?.closedYmd).toBe('2026-12-08');
  });

  it('greets the decliner, else the first signer still to sign, and merges the bounded row details', () => {
    const envelope = makeEnvelope(31, {
      status: 'declined',
      recipients: [
        { displayName: 'Anh Minh', status: 'signed', signerRole: 'signer' },
        { displayName: 'Chị Hoa', status: 'declined', signerRole: 'signer' },
      ],
    });
    expect(pickRecoveryContact(envelope)).toBe('Chị Hoa');
    expect(
      pickRecoveryContact(
        makeEnvelope(32, {
          status: 'expired',
          recipients: [
            { displayName: 'Duyệt viên', status: 'pending', signerRole: 'approver' },
            { displayName: 'Anh Tuấn', status: 'pending', signerRole: 'signer' },
          ],
        }),
      ),
    ).toBe('Anh Tuấn');
    const queue = buildClosedRecoveryQueue({
      declined: [envelope],
      nowMs: NOW_MS,
      windowDays: 30,
      details: {
        [uid(31)]: {
          declinedAt: '2026-12-01T18:30:00Z',
          declinerName: 'Chị Hoa Nguyễn',
          declineReason: `  Giá cao hơn dự kiến ${'x'.repeat(400)}`,
          offeredValue: '15000000.00',
          currency: 'vnd',
        },
      },
    });
    const row = queue.groups[0]?.rows[0];
    expect(row?.contactName).toBe('Chị Hoa Nguyễn');
    // The decline date shown comes from the detail (Vietnam time), the order still from the list date.
    expect(row?.displayYmd).toBe('2026-12-02');
    expect(row?.closedYmd).toBe('2026-12-07');
    expect(row?.amount).toBe('15000000');
    expect(row?.currency).toBe('VND');
    expect(row?.declineReason?.startsWith('Giá cao hơn dự kiến')).toBe(true);
    expect(row?.declineReason?.length).toBe(300);
  });

  it('never keeps a decline reason on an expired or voided row', () => {
    const queue = buildClosedRecoveryQueue({
      expired: [makeEnvelope(41, { status: 'expired', expiredAt: daysAgo(3) })],
      nowMs: NOW_MS,
      windowDays: 30,
      details: { [uid(41)]: { declineReason: 'should not show', declinedAt: daysAgo(20) } },
    });
    expect(queue.groups[1]?.rows[0]?.declineReason).toBeNull();
    expect(queue.groups[1]?.rows[0]?.displayYmd).toBe(queue.groups[1]?.rows[0]?.closedYmd);
  });

  it('reads the decliner, reason, date and offered value from the envelope detail', () => {
    const computed = JSON.stringify({
      packageId: 'pro',
      packageName: 'Gói Pro',
      subtotal: '20000000',
      vatRate: '10',
      vatAmount: '2000000',
      grandTotal: '22000000',
      summaryText: 'Gói Pro',
    });
    const config = {
      currency: 'VND' as const,
      vatRate: '10',
      packages: [
        { id: 'basic', name: 'Cơ bản', unitPrice: '10000000' },
        { id: 'plus', name: 'Plus', unitPrice: '30000000', defaultSelected: true },
      ],
      addons: [],
    };
    const detail = closedRecoveryDetailFromEnvelope({
      envelope: { declinedAt: '2026-12-01T18:30:00Z' },
      signers: [
        { name: 'Anh Minh', status: 'signed', declineReason: null },
        { name: 'Chị Hoa', status: 'declined', declineReason: 'Giá cao' },
      ],
      fields: [
        { fieldType: 'text', valueText: '99999999999' },
        { fieldType: 'pricing_table', valueText: computed, options: config },
        // No choice made: the default package (30.000.000 + 10% VAT) is the larger total.
        { fieldType: 'pricing_table', valueText: null, options: config },
      ],
      deposit: { amount: '5000000', currency: 'VND' },
    });
    expect(detail).toEqual({
      declinedAt: '2026-12-01T18:30:00Z',
      declinerName: 'Chị Hoa',
      declineReason: 'Giá cao',
      offeredValue: '33000000',
      offeredSource: 'pricing',
      currency: 'VND',
    });
  });

  it('falls back to the deposit amount, and to no value when the contract carries none', () => {
    const deposit = closedRecoveryDetailFromEnvelope({
      envelope: { declinedAt: null },
      signers: [{ name: 'Anh Tuấn', status: 'pending' }],
      fields: [{ fieldType: 'pricing_table', valueText: '{"broken":true}', options: { packages: 'x' } }],
      deposit: { amount: '4500000.50', currency: 'VND' },
    });
    expect(deposit.offeredValue).toBe('4500000.5');
    expect(deposit.offeredSource).toBe('deposit');
    expect(deposit.declinerName).toBeNull();
    const none = closedRecoveryDetailFromEnvelope({
      envelope: { declinedAt: null },
      signers: [],
      deposit: { amount: null, currency: 'VND' },
    });
    expect(none.offeredValue).toBeNull();
    expect(none.offeredSource).toBeNull();
    expect(closedRecoveryDetailFromEnvelope({ envelope: { declinedAt: null }, signers: [], deposit: null }).offeredValue).toBeNull();
  });

  it('reports a cut-off list', () => {
    expect(closedRecoveryTruncated([{ items: [1, 2], hasMore: true }])).toBe(true);
    expect(closedRecoveryTruncated([{ items: [1, 2], totalCount: 5 }])).toBe(true);
    expect(closedRecoveryTruncated([{ items: [1, 2], totalCount: 2 }, null, undefined])).toBe(false);
  });
});

describe('closed recovery totals', () => {
  it('sums per currency with Decimal and counts rows without a value apart', () => {
    const rows = [
      makeRow({ reason: 'voided', envelopeId: uid(51), amount: '0.10', currency: 'USD' }),
      makeRow({ reason: 'voided', envelopeId: uid(52), amount: '0.20', currency: 'USD' }),
      makeRow({ reason: 'voided', envelopeId: uid(53), amount: '12500000', currency: 'VND' }),
      makeRow({ reason: 'voided', envelopeId: uid(54), amount: '5000000', currency: 'VND' }),
      makeRow({ reason: 'voided', envelopeId: uid(55), amount: null }),
    ];
    const { totals, missingAmountCount } = closedRecoveryTotals(rows);
    expect(totals.map((t) => [t.currency, t.total])).toEqual([
      ['VND', '17500000'],
      ['USD', '0.30'],
    ]);
    expect(missingAmountCount).toBe(1);
  });

  it('drops an unparseable contract value instead of counting it as zero', () => {
    const queue = buildClosedRecoveryQueue({
      voided: [makeEnvelope(56, { status: 'voided', voidedAt: daysAgo(1) })],
      nowMs: NOW_MS,
      windowDays: 30,
      details: { [uid(56)]: { offeredValue: 'abc', currency: 'USD' } },
    });
    expect(queue.groups[2]?.rows[0]?.amount).toBeNull();
  });
});

describe('closed recovery re-engage texts', () => {
  it('fits the Vietnamese text to each reason and quotes the signer reason', () => {
    const declined = buildClosedRecoveryMessage(makeRow({ reason: 'declined', declineReason: 'Giá cao' }), 'vi');
    expect(declined).toBe(
      'Chào Chị Mai,\nCảm ơn anh/chị đã dành thời gian xem hợp đồng "Hợp đồng thiết kế logo". Bên em đã ghi nhận góp ý: "Giá cao". Bên em sẽ điều chỉnh cho phù hợp và gửi lại bản mới để anh/chị xem.\nAnh/chị phản hồi giúp bên em khi tiện nhé. Em cảm ơn!',
    );
    expect(buildClosedRecoveryMessage(makeRow({ reason: 'declined', contactName: '' }), 'vi')).toContain(
      'Chào anh/chị,\nCảm ơn anh/chị đã dành thời gian xem hợp đồng "Hợp đồng thiết kế logo". Nếu anh/chị cho bên em biết',
    );
    expect(buildClosedRecoveryMessage(makeRow({ reason: 'expired' }), 'vi')).toContain('đã hết hạn ký trước khi hoàn tất');
    expect(buildClosedRecoveryMessage(makeRow({ reason: 'voided' }), 'vi')).toContain('trước đây đã được hủy');
  });

  it('writes the English text per reason with a neutral greeting when no name is known', () => {
    expect(buildClosedRecoveryMessage(makeRow({ reason: 'declined', declineReason: 'Too expensive', contactName: 'Mai' }), 'en')).toBe(
      'Hi Mai,\nThank you for taking the time to review "Hợp đồng thiết kế logo". We have noted your feedback: "Too expensive". We will adjust the contract and send you a new version to review.\nPlease reply whenever convenient. Thank you!',
    );
    expect(buildClosedRecoveryMessage(makeRow({ reason: 'expired', contactName: '' }), 'en')).toMatch(/^Hello,\nThe signing period/);
    expect(buildClosedRecoveryMessage(makeRow({ reason: 'voided', title: '' }), 'en')).toContain('The contract "the contract" was cancelled');
  });

  it('keeps every template free of em and en dashes', () => {
    for (const reason of CLOSED_RECOVERY_REASONS) {
      for (const locale of ['vi', 'en'] as const) {
        for (const declineReason of [null, 'Điều khoản thanh toán']) {
          expect(buildClosedRecoveryMessage(makeRow({ reason, declineReason }), locale)).not.toMatch(DASHES);
        }
      }
    }
  });

  it('adds the reason paragraph after the Vy text and falls back to the template when Vy is empty', () => {
    const row = makeRow({ reason: 'expired' });
    expect(composeVyRecoveryMessage('  Chào chị Mai, bên em gửi lại hợp đồng.  ', row, 'vi')).toBe(
      `Chào chị Mai, bên em gửi lại hợp đồng.\n\n${closedRecoveryReasonNote(row, 'vi')}`,
    );
    expect(composeVyRecoveryMessage('   ', row, 'vi')).toBe(buildClosedRecoveryMessage(row, 'vi'));
    expect(closedRecoveryTone('expired')).toBe('friendly');
    expect(closedRecoveryTone('declined')).toBe('formal');
    expect(closedRecoveryTone('voided')).toBe('formal');
  });

  it('drops the sentences of a Vy draft that point at a signing link or button', () => {
    expect(
      stripLinkSentences(
        'Chào chị Mai,\nBên em gửi chị hợp đồng mới. Vui lòng mở liên kết ký kết an toàn bên dưới để hoàn tất. Em cảm ơn chị!',
      ),
    ).toBe('Chào chị Mai,\nBên em gửi chị hợp đồng mới. Em cảm ơn chị!');
    expect(stripLinkSentences('Hi Mai,\nPlease click the button below to sign.\nThanks!')).toBe('Hi Mai,\n\nThanks!');
    const row = makeRow({ reason: 'voided' });
    expect(composeVyRecoveryMessage('Use the link below to sign.', row, 'en')).toBe(buildClosedRecoveryMessage(row, 'en'));
  });

  it('sends Vy the contract as a new version, within the title limit', () => {
    expect(closedRecoveryVyDocTitle(makeRow({ reason: 'expired' }), 'vi')).toBe('Hợp đồng thiết kế logo (bản mới)');
    expect(closedRecoveryVyDocTitle(makeRow({ reason: 'expired', title: '' }), 'en')).toBe('Contract (new version)');
    const long = closedRecoveryVyDocTitle(makeRow({ reason: 'expired', title: 'x'.repeat(400) }), 'vi');
    expect(long.length).toBe(300);
    expect(long.endsWith(' (bản mới)')).toBe(true);
  });
});

describe('SignClosedRecoveryView SSR rendering and i18n parity', () => {
  const declinedRow = makeRow({
    reason: 'declined',
    envelopeId: uid(61),
    declineReason: 'Giá cao',
    amount: '12500000',
  });
  const expiredRows = Array.from({ length: 7 }, (_, i) =>
    makeRow({ reason: 'expired', envelopeId: uid(70 + i), title: `Hợp đồng hết hạn ${String(i)}`, amount: i === 0 ? '5000000' : null }),
  );
  const queue = {
    windowDays: 30 as const,
    groups: [
      { reason: 'declined' as const, rows: [declinedRow] },
      { reason: 'expired' as const, rows: expiredRows },
      { reason: 'voided' as const, rows: [] },
    ],
    rowCount: 8,
  };

  it('renders the groups with totals, the reason, clone for writers and no Vy for viewers', () => {
    const html = renderWith(<SignClosedRecoveryView queue={queue} onWindowChange={() => undefined} onDuplicate={() => undefined} onShowMore={() => undefined} />);
    expect(html).toContain('data-testid="sign-closed-recovery-group-declined"');
    expect(html).toContain('data-testid="sign-closed-recovery-group-expired"');
    expect(html).not.toContain('data-testid="sign-closed-recovery-group-voided"');
    expect(html).toContain('Tổng giá trị chào của các dòng đang hiện: 12.500.000 VND');
    expect(html).toContain('Giá trị chào: 12.500.000 VND');
    expect(html).toContain('Chưa có giá trị chào');
    expect(html).toContain('Chị Mai');
    expect(html).toContain('Từ chối ngày');
    expect(html).toContain('Lý do của người ký: Giá cao');
    expect(html).toContain('4 dòng chưa có giá trị chào nên không tính vào tổng.');
    expect(html).toContain(`data-testid="sign-closed-recovery-clone-${uid(61)}"`);
    expect(html).toContain('data-testid="sign-closed-recovery-more-expired"');
    expect(html).toContain('Xem thêm (2)');
    expect(html).not.toContain(`sign-closed-recovery-row-${uid(75)}`);
    expect(html).not.toContain('sign-closed-recovery-vy-');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-testid="sign-closed-recovery-window-90"');
    expect(html).toContain('8 hợp đồng đóng trong 30 ngày qua, mới nhất trước.');
  });

  it('shows no clone button for viewers and renders English', () => {
    const html = renderWith(<SignClosedRecoveryView queue={queue} onWindowChange={() => undefined} />, 'en');
    expect(html).not.toContain('sign-closed-recovery-clone-');
    expect(html).toContain('Offered value of the shown rows: 12,500,000 VND');
    expect(html).toContain('Offered value: 12,500,000 VND');
    expect(html).toContain('4 rows have no offered value and are left out of the total.');
    expect(html).toContain('8 contracts closed in the last 30 days, newest first.');
    expect(html).toContain('Declined');
  });

  it('renders the decline reason states and the composer toggle', () => {
    const noReason = { ...queue, groups: [{ reason: 'declined' as const, rows: [{ ...declinedRow, declineReason: null }] }], rowCount: 1 };
    const vy: ClosedRecoveryVy = { aiStatus: 'ready', pendingId: null, results: {}, onRequest: () => undefined };
    const loading = renderWith(
      <SignClosedRecoveryView queue={noReason} onWindowChange={() => undefined} detailStates={{ [uid(61)]: 'loading' }} vy={vy} />,
    );
    expect(loading).toContain('Đang tải lý do từ chối...');
    expect(loading).toContain(`data-testid="sign-closed-recovery-compose-${uid(61)}"`);
    expect(loading).toContain('aria-expanded="false"');
    expect(renderWith(<SignClosedRecoveryView queue={noReason} onWindowChange={() => undefined} detailStates={{ [uid(61)]: 'error' }} />)).toContain(
      'Chưa tải được lý do từ chối.',
    );
    expect(renderWith(<SignClosedRecoveryView queue={noReason} onWindowChange={() => undefined} detailStates={{ [uid(61)]: 'ready' }} />)).toContain(
      'Người ký không ghi lý do.',
    );
  });

  it('renders the empty, error, partial and truncated states', () => {
    const empty = { windowDays: 90 as const, groups: CLOSED_RECOVERY_REASONS.map((reason) => ({ reason, rows: [] })), rowCount: 0 };
    const html = renderWith(<SignClosedRecoveryView queue={empty} onWindowChange={() => undefined} partialError truncated />);
    expect(html).toContain('data-testid="sign-closed-recovery-empty"');
    expect(html).toContain('trong 90 ngày qua');
    expect(html).toContain('data-testid="sign-closed-recovery-partial"');
    expect(html).toContain('data-testid="sign-closed-recovery-truncated"');
    expect(renderWith(<SignClosedRecoveryView queue={empty} onWindowChange={() => undefined} isError />)).toContain(
      'data-testid="sign-closed-recovery-error"',
    );
    expect(renderWith(<SignClosedRecoveryView queue={empty} onWindowChange={() => undefined} isLoading />)).toContain(
      'data-testid="sign-closed-recovery-loading"',
    );
  });

  it('mounts the panel collapsed, so the Closed tab reads nothing until it is opened (#8489)', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderWith(
      <QueryClientProvider client={client}>
        <SignClosedRecoveryPanel slug="demo" canWriteSign canAskVy onDuplicate={() => undefined} />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="sign-closed-recovery-panel"');
    expect(html).toContain('Hợp đồng cần liên hệ lại');
    expect(html).not.toContain('data-testid="sign-closed-recovery-loading"');
    expect(html).not.toContain('data-testid="sign-closed-recovery-view"');
    expect(html).toContain('aria-expanded="false"');
  });

  it('keeps the VI and EN blocks in parity and free of em or en dashes', () => {
    const viBlock = vi.sign.closedRecovery as Record<string, string>;
    const enBlock = en.sign.closedRecovery as Record<string, string>;
    expect(Object.keys(viBlock).sort()).toEqual(Object.keys(enBlock).sort());
    for (const value of [...Object.values(viBlock), ...Object.values(enBlock)]) {
      expect(value).not.toMatch(DASHES);
      expect(value.trim().length).toBeGreaterThan(0);
    }
    const viKeys = Object.keys(vi.sign);
    expect(viKeys.indexOf('closedRecovery')).toBe(viKeys.indexOf('teamDigest') + 1);
  });
});

describe('closed recovery polish (#8489)', () => {
  it('drops call to action sentences that carry no link word', () => {
    expect(stripLinkSentences('Chào chị Mai,\nBên em gửi lại hợp đồng. Chị nhấn vào đây để ký nhé. Em cảm ơn!')).toBe(
      'Chào chị Mai,\nBên em gửi lại hợp đồng. Em cảm ơn!',
    );
    expect(stripLinkSentences('Anh bấm bên dưới để xem. Cảm ơn anh.')).toBe('Cảm ơn anh.');
    expect(stripLinkSentences('Hi Mai,\nPlease click here to sign. Thanks!')).toBe('Hi Mai,\nThanks!');
    expect(stripLinkSentences('Tap below to review. See you soon.')).toBe('See you soon.');
    // Ordinary sentences stay.
    expect(stripLinkSentences('Bên em xin gửi lại bản mới. Here is the update.')).toBe('Bên em xin gửi lại bản mới. Here is the update.');
  });

  it('keeps typed edits when the base text changes and asks before replacing them', () => {
    // No edits: the box follows the base.
    expect(resolveRecoveryDraft(null, 'Base 1')).toEqual({ text: 'Base 1', staleBase: false, dirty: false });
    expect(resolveRecoveryDraft({ base: 'Base 1', text: 'Base 1' }, 'Base 2')).toEqual({
      text: 'Base 2',
      staleBase: false,
      dirty: false,
    });
    // Edits on the same base: kept, nothing to ask.
    expect(resolveRecoveryDraft({ base: 'Base 1', text: 'Mine' }, 'Base 1')).toEqual({
      text: 'Mine',
      staleBase: false,
      dirty: true,
    });
    // The base changed under the edits (detail loaded, Vy answered): kept, and the person is asked.
    expect(resolveRecoveryDraft({ base: 'Base 1', text: 'Mine' }, 'Base 2')).toEqual({
      text: 'Mine',
      staleBase: true,
      dirty: true,
    });
    const panel = readFileSync(new URL('../src/components/sign/sign-closed-recovery-panel.tsx', import.meta.url), 'utf8');
    expect(panel).toContain('sign-closed-recovery-replace-prompt-');
    expect(panel).toContain('sign-closed-recovery-keep-');
    expect(panel).toContain('useState(false)');
  });

  it('labels a value that is only the deposit as a deposit', () => {
    const queue = buildClosedRecoveryQueue({
      voided: [makeEnvelope(81, { status: 'voided', voidedAt: daysAgo(1) })],
      nowMs: NOW_MS,
      windowDays: 30,
      details: { [uid(81)]: { offeredValue: '3000000', offeredSource: 'deposit', currency: 'VND' } },
    });
    const row = queue.groups[2]?.rows[0];
    expect(row?.amountSource).toBe('deposit');
    const noValue = buildClosedRecoveryQueue({
      voided: [makeEnvelope(82, { status: 'voided', voidedAt: daysAgo(1) })],
      nowMs: NOW_MS,
      windowDays: 30,
      details: { [uid(82)]: { offeredValue: null, offeredSource: 'deposit' } },
    });
    expect(noValue.groups[2]?.rows[0]?.amountSource).toBeNull();
    const depositRow = makeRow({ reason: 'voided', envelopeId: uid(83), amount: '3000000', amountSource: 'deposit' });
    const pricingRow = makeRow({ reason: 'voided', envelopeId: uid(84), amount: '9000000', amountSource: 'pricing' });
    const depositQueue = {
      windowDays: 30 as const,
      groups: [
        { reason: 'declined' as const, rows: [] },
        { reason: 'expired' as const, rows: [] },
        { reason: 'voided' as const, rows: [depositRow, pricingRow] },
      ],
      rowCount: 2,
    };
    const html = renderWith(<SignClosedRecoveryView queue={depositQueue} onWindowChange={() => undefined} />);
    expect(html).toContain('Tiền cọc: 3.000.000 VND');
    expect(html).toContain('Giá trị chào: 9.000.000 VND');
    const htmlEn = renderWith(<SignClosedRecoveryView queue={depositQueue} onWindowChange={() => undefined} />, 'en');
    expect(htmlEn).toContain('Deposit: 3,000,000 VND');
    expect(htmlEn).toContain('Offered value: 9,000,000 VND');
  });
});
