// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 75 (#8405): the weekly team digest per staff member, plus the #8400 calendar
// fixes (pending installment buckets only, a failed installment source degrades to a partial view, `#2` labels).
// - Grouping by the person who sent the contract (Slice 56 helper), member names, the unassigned fallback
// - Per-currency Decimal totals (0.10 + 0.20 = 0.30, VND and USD never summed), blank amounts left out
// - Deposit deduplication against an installment memo, reported transfers not chased, the 30-day renewal window
// - Copy-only VI/EN texts (no em or en dashes), the reviewed Vy lines only when included
// - SignTeamDigestPanel SSR (Vy hidden for viewers, empty state, copy buttons, partial alerts), VI/EN i18n parity
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type {
  SignInstallmentPortfolioItem,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
  SignSignerProgressItem,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  RENEWAL_CALENDAR_INSTALLMENT_BUCKETS,
  buildRenewalCalendar,
  buildRenewalPlanText,
  installmentRowLabel,
  loadPendingCalendarInstallments,
  resolveRenewalCalendarLoadState,
  type RenewalCalendarInstallmentBucket,
} from '../src/lib/sign-renewal-calendar.ts';
import {
  TEAM_DIGEST_UNASSIGNED,
  buildStaffDigestText,
  buildTeamDigest,
  buildTeamDigestText,
  sumTeamDigestByCurrency,
  teamDigestSendersUnknown,
  teamDigestSignersTruncated,
  vnYmdFromIso,
  type TeamDigest,
} from '../src/lib/sign-team-digest.ts';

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
  const { QueryClient } = await import('@tanstack/react-query');
  return {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    listPortfolioInstallments: vitest.fn(),
    sendInstallmentReminder: vitest.fn(),
    getRenewalBrief: vitest.fn(),
    getPipelinePulseBrief: vitest.fn(),
    getSignerProgress: vitest.fn(),
    listRenewalEnvelopes: vitest.fn(),
    listEnvelopes: vitest.fn(),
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

import { SignRenewalCalendar } from '../src/components/sign/sign-renewal-calendar.tsx';
import {
  SignTeamDigestPanel,
  mergeTeamDigestVyLines,
  teamDigestVyLinesFromDraft,
} from '../src/components/sign/sign-team-digest-dialog.tsx';

const TODAY = '2026-12-10';
const ORG_ID = '01950000-0000-7000-8000-000000000501';
const STAFF_LAN = '01950000-0000-7000-8000-000000000301';
const STAFF_MINH = '01950000-0000-7000-8000-000000000302';
const FALLBACK = 'Hệ thống / Thành viên cũ';
const DASHES = /[\u2013\u2014]/;

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function makeSigner(
  n: number,
  overrides: Partial<SignSignerProgressItem> & Pick<SignSignerProgressItem, 'bucket'>,
): SignSignerProgressItem {
  return {
    signerId: uid(n),
    envelopeId: uid(n + 200),
    envelopeTitle: `Hợp đồng ký ${String(n)}`,
    envelopeStatus: 'sent',
    signerName: `Người ký ${String(n)}`,
    signerEmail: `signer${String(n)}@example.com`,
    signerRole: 'signer',
    signerStatus: 'pending',
    deliveryMode: 'email',
    hasEmail: true,
    hasZalo: false,
    autoPaused: false,
    viewedAt: null,
    signedAt: null,
    lastRemindedAt: null,
    expiresAt: null,
    createdBy: STAFF_LAN,
    createdByName: 'Lan (tên cũ)',
    ...overrides,
  };
}

function makeInstallment(
  overrides: Partial<SignInstallmentPortfolioItem> & { id: string; dueDate: string | null },
): SignInstallmentPortfolioItem {
  return {
    envelopeId: uid(700),
    envelopeTitle: 'Hợp đồng dịch vụ kế toán',
    envelopeStatus: 'completed',
    seq: 1,
    label: 'Phí tháng 11',
    amount: '15000000',
    currency: 'VND',
    percent: null,
    dueTrigger: null,
    paymentCode: `CK-${overrides.id.slice(-4)}`,
    status: 'pending',
    bucket: 'overdue',
    paidAt: null,
    paidNote: null,
    autoRemindEnabled: false,
    lastRemindedAt: null,
    reminderCount: 0,
    signerName: 'Công ty TNHH Bình An',
    signerEmail: null,
    ...overrides,
  };
}

function makeDeposit(
  overrides: Partial<SignRadarDepositItem> & { envelopeId: string; memoToken: string },
): SignRadarDepositItem {
  return {
    title: 'Hợp đồng cung cấp phần mềm',
    amount: '5000000',
    currency: 'VND',
    dueDays: 7,
    dueDate: '2026-12-03',
    daysUntilDue: -7,
    completedAt: '2026-11-26T08:00:00.000Z',
    signerNoticeAt: null,
    financeBankAccount: null,
    signerName: 'Trần Thị Bình',
    ...overrides,
  };
}

function makeRenewal(
  n: number,
  overrides: {
    title?: string;
    status?: SignObligationRenewalListItem['envelope']['status'];
    createdBy?: string;
    expiryDate?: string | null;
    renewalNoticeDate?: string | null;
    renewalNoticeDays?: number | null;
    autoRenew?: boolean;
  } = {},
): SignObligationRenewalListItem {
  const id = uid(n);
  const createdBy = overrides.createdBy ?? STAFF_LAN;
  return {
    envelope: {
      id,
      title: overrides.title ?? `Hợp đồng gia hạn ${String(n)}`,
      status: overrides.status ?? 'completed',
      routingMode: 'parallel',
      sourceKind: 'standalone',
      sourceId: null,
      sourceFileId: null,
      inspectStatus: 'passed',
      sealStatus: 'sealed',
      certificateCode: null,
      pageCount: 3,
      expiresAt: null,
      sentAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-02T00:00:00.000Z',
      voidedAt: null,
      expiredAt: null,
      version: 1,
      createdBy,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      signerSummary: { total: 1, signed: 1, waitingForMe: false },
    },
    obligation: {
      id: uid(n + 9000),
      orgId: ORG_ID,
      envelopeId: id,
      status: 'confirmed',
      counterpartyName: 'Công ty TNHH Bình An',
      effectiveDate: '2026-01-01',
      expiryDate: overrides.expiryDate === undefined ? '2027-01-20' : overrides.expiryDate,
      renewalNoticeDays: overrides.renewalNoticeDays === undefined ? 30 : overrides.renewalNoticeDays,
      autoRenew: overrides.autoRenew ?? false,
      contractValue: '120000000',
      currency: 'VND',
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: createdBy,
      confirmedAt: '2026-01-03T00:00:00.000Z',
      supersededByEnvelopeId: null,
      createdBy,
      createdAt: '2026-01-03T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
    },
    renewalNoticeDate: overrides.renewalNoticeDate === undefined ? '2026-12-21' : overrides.renewalNoticeDate,
    daysUntilNotice: null,
    daysUntilExpiry: null,
    pendingObligationCount: 0,
    overdueObligationCount: 0,
    nextObligationDueDate: null,
  };
}

const MEMBERS = [
  { userId: STAFF_LAN, email: 'lan@example.com', displayName: 'Nguyễn Thị Lan' },
  { userId: STAFF_MINH, email: 'minh@example.com', displayName: null },
];

const SIGNERS: SignSignerProgressItem[] = [
  makeSigner(1, { bucket: 'expiring_soon', expiresAt: '2026-12-11T20:00:00.000Z', hasZalo: true }),
  makeSigner(2, { bucket: 'opened_not_signed' }),
  makeSigner(3, { bucket: 'not_opened', createdBy: STAFF_MINH, createdByName: 'Minh' }),
  // Signed rows, closed contracts and duplicates never show.
  makeSigner(4, { bucket: 'signed' }),
  makeSigner(5, { bucket: 'not_opened', envelopeStatus: 'voided' }),
  makeSigner(1, { bucket: 'expiring_soon' }),
  // No known sender: the unassigned group.
  makeSigner(6, { bucket: 'not_opened', createdBy: null, createdByName: null }),
];

const INSTALLMENTS: SignInstallmentPortfolioItem[] = [
  makeInstallment({ id: uid(801), dueDate: '2026-12-01', paymentCode: 'CK-A1' }),
  // An empty label shows as `#2`, never `#2 - ` (#8400).
  makeInstallment({ id: uid(802), dueDate: '2026-12-05', seq: 2, label: '  ', amount: '2500000' }),
  // Paid, waived, voided and not yet due rows are not overdue.
  makeInstallment({ id: uid(803), dueDate: '2026-11-01', status: 'paid', bucket: 'paid' }),
  makeInstallment({ id: uid(804), dueDate: '2026-11-01', status: 'waived', bucket: 'waived' }),
  makeInstallment({ id: uid(805), dueDate: '2026-11-01', envelopeStatus: 'voided' }),
  makeInstallment({ id: uid(806), dueDate: '2026-12-10', bucket: 'due_soon' }),
  // A blank amount is left out of the totals and counted in the note; its contract has no known sender.
  makeInstallment({ id: uid(807), envelopeId: uid(702), dueDate: '2026-12-08', amount: '' }),
];

const DEPOSITS: SignRadarDepositItem[] = [
  // The same payment as the first installment (memo match, any case): counted once.
  makeDeposit({ envelopeId: uid(700), memoToken: 'ck-a1' }),
  // Overdue USD deposit on Minh's contract.
  makeDeposit({ envelopeId: uid(703), memoToken: 'DEP-1', amount: '0.10', currency: 'usd' }),
  makeDeposit({ envelopeId: uid(703), memoToken: 'DEP-2', amount: '0.20', currency: 'USD', dueDate: null, daysUntilDue: -2 }),
  // The signer reported the transfer: waits for a person's check, not chased.
  makeDeposit({ envelopeId: uid(703), memoToken: 'DEP-3', signerNoticeAt: '2026-12-09T03:00:00.000Z' }),
  // Not due yet.
  makeDeposit({ envelopeId: uid(703), memoToken: 'DEP-4', dueDate: '2026-12-15', daysUntilDue: 5 }),
];

const RENEWALS: SignObligationRenewalListItem[] = [
  // Notice date inside the 30-day window.
  makeRenewal(101, { title: 'Hợp đồng thuê văn phòng' }),
  // Notice date passed, expiry inside the window: shows the expiry.
  makeRenewal(102, {
    title: 'Hợp đồng bảo trì máy chủ',
    createdBy: STAFF_MINH,
    renewalNoticeDate: '2026-11-20',
    expiryDate: '2026-12-20',
    autoRenew: true,
  }),
  // Both dates beyond 30 days (today + 30 = 2027-01-09).
  makeRenewal(103, { renewalNoticeDate: '2027-01-30', expiryDate: '2027-03-01' }),
  // No notice period stated: the notice date is ignored and the expiry is outside the window.
  makeRenewal(104, { renewalNoticeDays: 0, renewalNoticeDate: '2026-12-15', expiryDate: '2027-06-01' }),
  // A voided contract never shows.
  makeRenewal(105, { status: 'voided' }),
];

const ENVELOPES = [
  { id: uid(700), createdBy: STAFF_LAN },
  { id: uid(703), createdBy: STAFF_MINH },
];

function sampleDigest(): TeamDigest {
  return buildTeamDigest({
    todayYmd: TODAY,
    fallbackLabel: FALLBACK,
    signerProgress: SIGNERS,
    installments: INSTALLMENTS,
    renewals: RENEWALS,
    deposits: DEPOSITS,
    envelopes: ENVELOPES,
    members: MEMBERS,
  });
}

function staffOf(digest: TeamDigest, key: string) {
  const found = digest.staff.find((entry) => entry.staffKey === key);
  if (!found) throw new Error(`staff ${key} missing`);
  return found;
}

describe('buildTeamDigest', () => {
  it('groups pending signers, overdue payments and renewals by the person who sent the contract', () => {
    const digest = sampleDigest();
    expect(digest.staff.map((entry) => entry.staffKey)).toEqual([STAFF_LAN, STAFF_MINH, TEAM_DIGEST_UNASSIGNED]);

    const lan = staffOf(digest, STAFF_LAN);
    // The member display name wins over the name on the signer rows.
    expect(lan.displayName).toBe('Nguyễn Thị Lan');
    expect(lan.pendingSigners.map((row) => row.bucket)).toEqual(['expiring_soon', 'opened_not_signed']);
    expect(lan.pendingSigners[0]?.expiresYmd).toBe('2026-12-12');
    expect(lan.overduePayments.map((row) => row.id)).toEqual([uid(801), uid(802)]);
    expect(lan.overduePayments[0]?.daysOverdue).toBe(9);
    expect(lan.overduePayments[1]?.label).toBe('#2');
    expect(lan.overdueTotals).toEqual([{ currency: 'VND', total: '17500000' }]);
    expect(lan.renewals.map((row) => [row.dateKind, row.dateYmd, row.daysUntil])).toEqual([['notice', '2026-12-21', 11]]);

    const minh = staffOf(digest, STAFF_MINH);
    // No display name: the email stands in.
    expect(minh.displayName).toBe('minh@example.com');
    expect(minh.pendingSigners).toHaveLength(1);
    expect(minh.overduePayments.map((row) => row.kind)).toEqual(['deposit', 'deposit']);
    expect(minh.overdueTotals).toEqual([{ currency: 'USD', total: '0.30' }]);
    expect(minh.renewals.map((row) => [row.dateKind, row.dateYmd, row.autoRenew])).toEqual([['expiry', '2026-12-20', true]]);

    const unassigned = staffOf(digest, TEAM_DIGEST_UNASSIGNED);
    expect(unassigned.displayName).toBe(FALLBACK);
    expect(unassigned.staffId).toBeNull();
    expect(unassigned.pendingSigners).toHaveLength(1);
    expect(unassigned.overduePayments.map((row) => row.amount)).toEqual([null]);
    expect(unassigned.missingAmountCount).toBe(1);
    expect(unassigned.overdueTotals).toEqual([]);

    expect(digest.pendingSignerCount).toBe(4);
    expect(digest.overduePaymentCount).toBe(5);
    expect(digest.renewalCount).toBe(2);
    // Never summed across currencies; VND first.
    expect(digest.overdueTotals).toEqual([
      { currency: 'VND', total: '17500000' },
      { currency: 'USD', total: '0.30' },
    ]);
  });

  it('returns an empty digest when nothing is due or the date is invalid', () => {
    expect(buildTeamDigest({ todayYmd: TODAY, fallbackLabel: FALLBACK }).staff).toEqual([]);
    expect(
      buildTeamDigest({ todayYmd: 'not-a-date', fallbackLabel: FALLBACK, signerProgress: SIGNERS }).staff,
    ).toEqual([]);
  });

  it('sums per currency with Decimal and skips blank amounts', () => {
    expect(
      sumTeamDigestByCurrency([
        { amount: '0.10', currency: 'USD' },
        { amount: '0.20', currency: 'USD' },
        { amount: '15000000', currency: 'VND' },
        { amount: null, currency: 'VND' },
      ]),
    ).toEqual([
      { currency: 'VND', total: '15000000' },
      { currency: 'USD', total: '0.30' },
    ]);
  });

  it('reads Vietnam calendar dates from timestamps', () => {
    expect(vnYmdFromIso('2026-12-11T20:00:00.000Z')).toBe('2026-12-12');
    expect(vnYmdFromIso('bad')).toBeNull();
    expect(vnYmdFromIso(null)).toBeNull();
  });
});

describe('team digest copy texts', () => {
  it('builds a Vietnamese text per person without dashes other than list markers', () => {
    const digest = sampleDigest();
    const text = buildStaffDigestText(staffOf(digest, STAFF_LAN), digest.todayYmd, 'vi');
    expect(text).toContain('Chào Nguyễn Thị Lan, đây là việc cần theo dõi tuần này (10/12/2026):');
    expect(text).toContain('Chờ ký (2):');
    expect(text).toContain('Khoản thu quá hạn (2), tổng 17.500.000 VND:');
    expect(text).toContain('kỳ thu #2:');
    expect(text).not.toContain('#2 - ');
    expect(text).toContain('Gia hạn trong 30 ngày tới (1):');
    expect(text).not.toMatch(DASHES);
  });

  it('builds the English team text with caveats and the reviewed Vy lines only when given', () => {
    const digest = sampleDigest();
    const plain = buildTeamDigestText(digest, 'en', { caveats: { truncated: true } });
    expect(plain).toContain('Weekly team digest (10/12/2026)');
    expect(plain).toContain('Note: only the first 100 items of each source were read');
    expect(plain).toContain('In total: 4 signer(s) waiting, 5 overdue payment(s)');
    expect(plain).toContain('Nguyễn Thị Lan:');
    expect(plain).toContain('minh@example.com:');
    expect(plain).not.toContain('Vy summary');
    expect(plain).not.toMatch(DASHES);

    const withVy = buildTeamDigestText(digest, 'en', { vyLines: ['Two contracts wait for a signature.', '  '] });
    expect(withVy).toContain('Vy summary (whole business, reviewed):');
    expect(withVy).toContain('- Two contracts wait for a signature.');

    const empty = buildTeamDigestText(buildTeamDigest({ todayYmd: TODAY, fallbackLabel: FALLBACK }), 'vi');
    expect(empty).toContain('Tuần này không có việc cần theo dõi.');
  });

  it('merges the two org-wide Vy briefs into at most three lines and cleans an edited draft', () => {
    expect(mergeTeamDigestVyLines(['a1', 'a2', 'a3'], ['b1', ' ', 'b2'])).toEqual(['a1', 'b1', 'a2']);
    expect(mergeTeamDigestVyLines(null, ['b1'])).toEqual(['b1']);
    expect(mergeTeamDigestVyLines(undefined, undefined)).toEqual([]);
    expect(teamDigestVyLinesFromDraft('- one\n\n* two\nthree\nfour')).toEqual(['one', 'two', 'three']);
  });

  it('flags unknown senders when the completed contract list failed or was cut off, in every copy and on screen', () => {
    const page = { items: ENVELOPES };
    expect(teamDigestSendersUnknown({ paymentCount: 5, envelopesSupported: true, envelopesFailed: false, envelopes: page })).toBe(false);
    expect(
      teamDigestSendersUnknown({ paymentCount: 5, envelopesSupported: true, envelopesFailed: false, envelopes: { ...page, hasMore: true } }),
    ).toBe(true);
    expect(
      teamDigestSendersUnknown({ paymentCount: 5, envelopesSupported: true, envelopesFailed: false, envelopes: { ...page, totalCount: 140 } }),
    ).toBe(true);
    expect(teamDigestSendersUnknown({ paymentCount: 5, envelopesSupported: true, envelopesFailed: true })).toBe(true);
    expect(teamDigestSendersUnknown({ paymentCount: 5, envelopesSupported: false, envelopesFailed: false })).toBe(true);
    // No payments to map: nothing can be misattributed.
    expect(teamDigestSendersUnknown({ paymentCount: 0, envelopesSupported: true, envelopesFailed: true })).toBe(false);

    const digest = sampleDigest();
    const caveats = { sendersUnknown: true };
    expect(buildTeamDigestText(digest, 'en', { caveats })).toContain(
      'Note: the sender of some payments is unknown, so they may be listed under System / former member.',
    );
    for (const staff of digest.staff) {
      expect(buildStaffDigestText(staff, digest.todayYmd, 'vi', caveats)).toContain(
        'Lưu ý: chưa rõ người gửi của một số khoản thu, khoản đó có thể nằm ở nhóm Hệ thống / Thành viên cũ.',
      );
    }
    expect(buildStaffDigestText(staffOf(digest, STAFF_LAN), digest.todayYmd, 'vi')).not.toContain('chưa rõ người gửi');

    const html = renderWith(<SignTeamDigestPanel digest={digest} caveats={caveats} />);
    expect(html).toContain('data-testid="sign-team-digest-senders-unknown"');
    expect(renderWith(<SignTeamDigestPanel digest={digest} />)).not.toContain('sign-team-digest-senders-unknown');
  });

  it('treats a signer bucket as cut off only when the server counted more rows than it returned', () => {
    const counts = { all: 120, not_opened: 100, opened_not_signed: 3, expiring_soon: 0, signed: 17 };
    const hundred = Array.from({ length: 100 }, (_, index) => index);
    expect(teamDigestSignersTruncated([{ bucket: 'not_opened', items: hundred, counts }])).toBe(false);
    expect(
      teamDigestSignersTruncated([{ bucket: 'not_opened', items: hundred, counts: { ...counts, not_opened: 101 } }]),
    ).toBe(true);
    expect(teamDigestSignersTruncated([{ bucket: 'opened_not_signed', items: [1, 2], counts }])).toBe(true);
    expect(teamDigestSignersTruncated([{ bucket: 'expiring_soon', items: [] }])).toBe(false);
  });
});

describe('#8400 renewal calendar fixes', () => {
  it('labels an installment without a label as #N', () => {
    expect(installmentRowLabel(2, '  ')).toBe('#2');
    expect(installmentRowLabel(2, null)).toBe('#2');
    expect(installmentRowLabel(3, 'Phase 3')).toBe('#3 - Phase 3');
  });

  it('loads only the pending installment buckets, deduplicates and flags truncation', async () => {
    const asked: RenewalCalendarInstallmentBucket[] = [];
    const shared = makeInstallment({ id: uid(901), dueDate: '2026-12-01' });
    const result = await loadPendingCalendarInstallments(async (bucket) => {
      asked.push(bucket);
      if (bucket === 'overdue') return { items: [shared], totalMatched: 1 };
      if (bucket === 'due_soon') return { items: [shared, makeInstallment({ id: uid(902), dueDate: '2026-12-12' })], totalMatched: 150 };
      return { items: [], totalMatched: 0 };
    });
    expect(asked).toEqual([...RENEWAL_CALENDAR_INSTALLMENT_BUCKETS]);
    expect(result.items.map((row) => row.id)).toEqual([uid(901), uid(902)]);
    expect(result.truncated).toBe(true);
  });

  it('degrades a failed installment source to a partial view while renewals load', () => {
    expect(resolveRenewalCalendarLoadState({ installmentsError: true, renewalsError: false, renewalsAvailable: true })).toEqual({
      isError: false,
      installmentsMissing: true,
      renewalsMissing: false,
    });
    expect(resolveRenewalCalendarLoadState({ installmentsError: true, renewalsError: true, renewalsAvailable: true }).isError).toBe(true);
    expect(resolveRenewalCalendarLoadState({ installmentsError: true, renewalsError: false, renewalsAvailable: false }).isError).toBe(true);
    expect(resolveRenewalCalendarLoadState({ installmentsError: false, renewalsError: true, renewalsAvailable: true })).toEqual({
      isError: false,
      installmentsMissing: false,
      renewalsMissing: true,
    });
  });

  it('says in the copied plan and on screen that installments are missing', () => {
    const calendar = buildRenewalCalendar({ renewals: RENEWALS, todayYmd: TODAY, mode: 'month' });
    expect(buildRenewalPlanText(calendar, 'vi', { installmentsMissing: true })).toContain(
      'Lưu ý: không tải được các kỳ thu trả góp, kế hoạch này chưa có các kỳ đó.',
    );
    expect(buildRenewalPlanText(calendar, 'en', { installmentsMissing: true })).toContain(
      'Note: installments could not be loaded, so they are missing from this plan.',
    );
    const html = renderWith(
      <SignRenewalCalendar slug="demo" todayYmd={TODAY} renewals={RENEWALS} installmentsError />,
    );
    expect(html).toContain('data-testid="sign-renewal-calendar-installments-error"');
    expect(html).toContain('data-testid="sign-renewal-calendar"');
  });
});

function renderWith(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('SignTeamDigestPanel SSR rendering and i18n parity', () => {
  it('renders a card per person with a copy button, totals and the copy-only hint, without Vy for viewers', () => {
    const html = renderWith(<SignTeamDigestPanel digest={sampleDigest()} />);
    expect(html).toContain('data-testid="sign-team-digest-panel"');
    expect(html).toContain('data-testid="sign-team-digest-summary"');
    expect(html).toContain(`data-testid="sign-team-digest-staff-${STAFF_LAN}"`);
    expect(html).toContain(`data-testid="sign-team-digest-copy-${STAFF_LAN}"`);
    expect(html).toContain(`data-testid="sign-team-digest-staff-${TEAM_DIGEST_UNASSIGNED}"`);
    expect(html).toContain('aria-label="Sao chép bản tin Zalo cho Nguyễn Thị Lan"');
    expect(html).toContain('Quá hạn: 17.500.000 VND');
    expect(html).toContain('data-testid="sign-team-digest-copy-all"');
    expect(html).toContain('Chỉ sao chép, bạn tự gửi cho từng người.');
    expect(html).not.toContain('data-testid="sign-team-digest-vy"');
  });

  it('shows the empty state, partial alerts and the Vy control with its AI-off hint', () => {
    const html = renderWith(
      <SignTeamDigestPanel
        digest={buildTeamDigest({ todayYmd: TODAY, fallbackLabel: FALLBACK })}
        caveats={{ signersMissing: true, installmentsMissing: true, renewalsMissing: true, truncated: true }}
        vy={{ aiStatus: 'off', pending: false, result: null, onRequest: () => undefined }}
      />,
      'en',
    );
    expect(html).toContain('data-testid="sign-team-digest-empty"');
    expect(html).toContain('data-testid="sign-team-digest-signers-error"');
    expect(html).toContain('data-testid="sign-team-digest-installments-error"');
    expect(html).toContain('data-testid="sign-team-digest-renewals-error"');
    expect(html).toContain('data-testid="sign-team-digest-truncated"');
    expect(html).toContain('data-testid="sign-team-digest-vy-btn"');
    expect(html).toContain('data-testid="sign-team-digest-vy-off"');
    expect(html).not.toContain('data-testid="sign-team-digest-vy-result"');
  });

  it('shows a Vy result as an editable draft with the scope note and an unticked include box', () => {
    const html = renderWith(
      <SignTeamDigestPanel
        digest={sampleDigest()}
        vy={{
          aiStatus: 'ready',
          pending: false,
          result: { lines: ['Hai hợp đồng chờ ký.'], fromAi: true, aiOff: false },
          onRequest: () => undefined,
        }}
      />,
    );
    expect(html).toContain('data-testid="sign-team-digest-vy-result"');
    expect(html).toContain('data-testid="sign-team-digest-vy-scope"');
    expect(html).toContain('data-testid="sign-team-digest-vy-text"');
    expect(html).toContain('Hai hợp đồng chờ ký.');
    expect(html).toContain('Bản nháp do AI viết.');
    expect(html).toContain('data-testid="sign-team-digest-vy-include"');
    expect(html).toContain('aria-live="polite"');
  });

  it('keeps the teamDigest keys identical in VI and EN, with no em or en dashes', () => {
    const viBlock = vi.sign.teamDigest as Record<string, string>;
    const enBlock = en.sign.teamDigest as Record<string, string>;
    expect(Object.keys(viBlock).sort()).toEqual(Object.keys(enBlock).sort());
    for (const value of [...Object.values(viBlock), ...Object.values(enBlock)]) expect(value).not.toMatch(DASHES);
    expect(vi.sign.renewalCalendar.installmentsPartialError).toBeTruthy();
    expect(en.sign.renewalCalendar.installmentsPartialError).toBeTruthy();
  });
});
