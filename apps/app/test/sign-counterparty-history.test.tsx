// SPDX-License-Identifier: AGPL-3.0-only
// Unit, confidential-doc guard, Decimal money rollup, SSR/DOM accessibility, and VI/EN i18n parity tests
// for Wave 51D (Slice 177, #12917): Envelope Counterparty History Drawer.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignCounterpartyGroup } from '@ludy/kernel-contract';
import type { SignEnvelopeSummary } from '../src/lib/sign-api.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vitest.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-mock': 'sheet' }, children) : null,
  SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement(
      'div',
      {
        'data-mock': 'sheet-content',
        'data-testid': rest['data-testid'],
        className: typeof rest.className === 'string' ? rest.className : undefined,
      },
      children,
    ),
  SheetHeader: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('h1', { className }, children),
  SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('p', { className }, children),
  SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { 'data-mock': 'sheet-body', className }, children),
}));

vitest.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    params,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    className?: string;
    params?: { slug?: string; id?: string };
    'data-testid'?: string;
  }) =>
    createElement(
      'a',
      {
        href: params?.slug && params?.id ? `/${params.slug}/sign/envelopes/${params.id}` : '#envelope',
        className,
        'data-testid': testId,
      },
      children,
    ),
}));

vitest.mock('../src/lib/api.ts', () => ({
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  getCurrentOrg: () => 'demo-org',
  orpc: {},
}));

import { CounterpartyHistoryDrawer } from '../src/components/sign/counterparty-history-drawer.tsx';
import {
  buildCounterpartyHistory,
  extractCounterpartyIdentities,
  filterCounterpartyHistoryItems,
  formatCounterpartyCurrencyTotals,
  mergeAuthorizedCounterpartyCandidates,
  normalizeCounterpartyEmail,
  type CounterpartyHistoryCurrentEnvelope,
  type CounterpartyHistoryEnvelopeCandidate,
} from '../src/features/sign/counterparty-history.ts';

function renderWithProviders(locale: 'vi' | 'en', node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const CURRENT_ENVELOPE: CounterpartyHistoryCurrentEnvelope = {
  id: 'env-current',
  title: 'Hợp đồng dịch vụ 2026 - Công ty Minh Khang',
  sourceKind: 'standalone',
  signers: [
    {
      name: 'Nguyễn Văn Nội Bộ',
      email: 'ops@example.com',
      roleLabel: 'Giám đốc',
      signerRole: 'signer',
      userId: 'user-internal-1',
    },
    {
      name: 'Trần Thị Minh Khang',
      email: '  Billing@Example.COM  ',
      roleLabel: 'Đại diện khách hàng (MST 0312.345.678)',
      signerRole: 'signer',
      userId: null,
    },
  ],
};

function makeCandidate(
  overrides: Partial<CounterpartyHistoryEnvelopeCandidate> & { id: string },
): CounterpartyHistoryEnvelopeCandidate {
  return {
    title: 'Hợp đồng mẫu',
    status: 'completed',
    sourceKind: 'standalone',
    createdAt: '2026-10-01T02:00:00.000Z',
    completedAt: '2026-10-02T03:00:00.000Z',
    ...overrides,
  };
}

describe('counterparty-history pure matcher (#12917)', () => {
  it('normalizes signer emails and extracts 10/13-digit Vietnam MSTs while preferring external signers', () => {
    expect(normalizeCounterpartyEmail('  Billing@Example.COM ')).toBe('billing@example.com');
    expect(normalizeCounterpartyEmail('not-an-email')).toBeNull();
    expect(normalizeCounterpartyEmail('')).toBeNull();

    const identity = extractCounterpartyIdentities(CURRENT_ENVELOPE);
    expect(identity.hasIdentity).toBe(true);
    expect(identity.emails).toEqual(['billing@example.com']);
    expect(identity.mstDigits).toEqual(['0312345678']);
    expect(identity.formattedMsts).toEqual(['0312345678']);
    expect(identity.primaryName).toBe('Trần Thị Minh Khang');
  });

  it('matches by normalized email, 10-digit MST, and 13-digit branch MST, and computes exact Decimal totals by currency', () => {
    const candidates: CounterpartyHistoryEnvelopeCandidate[] = [
      makeCandidate({
        id: 'env-current',
        title: 'Hợp đồng dịch vụ 2026',
        status: 'sent',
        completedAt: null,
        sentAt: '2026-12-20T04:00:00.000Z',
        counterpartyEmail: 'billing@example.com',
        contractValue: '150000000',
        currency: 'VND',
      }),
      makeCandidate({
        id: 'env-email-vnd',
        title: 'Hợp đồng bảo trì Q1',
        status: 'completed',
        completedAt: '2026-03-15T05:00:00.000Z',
        counterpartyEmail: 'BILLING@EXAMPLE.COM',
        contractValue: '125000000.50',
        currency: 'VND',
      }),
      makeCandidate({
        id: 'env-mst-branch-vnd',
        title: 'Phụ lục chi nhánh MST 0312 345 678-001',
        status: 'completed',
        completedAt: '2026-06-20T05:00:00.000Z',
        contractValue: '74999999.50',
        currency: 'vnd',
      }),
      makeCandidate({
        id: 'env-both-usd',
        title: 'Master License Agreement USD',
        status: 'completed',
        completedAt: '2026-09-10T05:00:00.000Z',
        counterpartyEmail: 'billing@example.com',
        counterpartyMst: '0312345678',
        contractValue: '1250.25',
        currency: 'USD',
      }),
      makeCandidate({
        id: 'env-declined',
        title: 'Báo giá Q4 (từ chối)',
        status: 'declined',
        completedAt: null,
        declinedAt: '2026-11-01T05:00:00.000Z',
        counterpartyEmail: 'billing@example.com',
        contractValue: '999999999',
        currency: 'VND',
      }),
      makeCandidate({
        id: 'env-unrelated',
        title: 'Hợp đồng công ty khác MST 0109999999',
        status: 'completed',
        counterpartyEmail: 'other@example.com',
        contractValue: '500000000',
        currency: 'VND',
      }),
    ];

    const result = buildCounterpartyHistory(CURRENT_ENVELOPE, candidates);

    expect(result.counts).toEqual({
      total: 5,
      completed: 3,
      pending: 1,
      declined: 1,
      other: 0,
    });
    expect(result.items.map((item) => item.envelopeId)).toEqual([
      'env-current',
      'env-declined',
      'env-both-usd',
      'env-mst-branch-vnd',
      'env-email-vnd',
    ]);
    expect(result.items.find((i) => i.envelopeId === 'env-email-vnd')?.matchedBy).toBe('email');
    expect(result.items.find((i) => i.envelopeId === 'env-mst-branch-vnd')?.matchedBy).toBe('mst');
    expect(result.items.find((i) => i.envelopeId === 'env-both-usd')?.matchedBy).toBe('both');

    // Exact Decimal totals (125000000.50 + 74999999.50 = 200000000) and USD kept separate; declined/pending excluded.
    expect(result.completedTotalsByCurrency).toEqual([
      { currency: 'VND', total: '200000000', count: 2 },
      { currency: 'USD', total: '1250.25', count: 1 },
    ]);
    expect(formatCounterpartyCurrencyTotals(result.completedTotalsByCurrency, 'vi', 'Chưa có')).toBe(
      '200.000.000 VND + 1.250,25 USD',
    );
    expect(formatCounterpartyCurrencyTotals(result.completedTotalsByCurrency, 'en', 'No amount')).toBe(
      '200,000,000 VND + 1,250.25 USD',
    );

    expect(filterCounterpartyHistoryItems(result.items, 'completed')).toHaveLength(3);
    expect(filterCounterpartyHistoryItems(result.items, 'pending')).toHaveLength(1);
    expect(filterCounterpartyHistoryItems(result.items, 'declined')).toHaveLength(1);
  });

  it('keeps 13-digit branch MST matching strict so sibling branches do not cross-match', () => {
    const branchEnvelope: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-branch-1',
      title: 'Hợp đồng chi nhánh 001',
      signers: [
        {
          name: 'Chi nhánh 1',
          roleLabel: 'MST 0312345678-001',
          signerRole: 'signer',
        },
      ],
    };
    const candidates = [
      makeCandidate({ id: 'env-same-branch', title: 'Phụ lục MST 0312.345.678-001' }),
      makeCandidate({ id: 'env-other-branch', title: 'Phụ lục MST 0312345678-002' }),
    ];

    const result = buildCounterpartyHistory(branchEnvelope, candidates);
    expect(result.items.map((i) => i.envelopeId)).toEqual(['env-same-branch']);
  });

  it('strictly excludes confidential hr_contract and meeting_minutes unless viewer already has access in loaded list', () => {
    const candidates: CounterpartyHistoryEnvelopeCandidate[] = [
      makeCandidate({
        id: 'env-public',
        sourceKind: 'standalone',
        counterpartyEmail: 'billing@example.com',
      }),
      makeCandidate({
        id: 'env-hr-unauthorized',
        sourceKind: 'hr_contract',
        counterpartyEmail: 'billing@example.com',
      }),
      makeCandidate({
        id: 'env-minutes-authorized',
        sourceKind: 'meeting_minutes',
        counterpartyEmail: 'billing@example.com',
      }),
    ];

    // Default fail-closed: both confidential docs excluded when no authorized set is passed.
    const defaultResult = buildCounterpartyHistory(CURRENT_ENVELOPE, candidates);
    expect(defaultResult.items.map((i) => i.envelopeId)).toEqual(['env-public']);
    expect(defaultResult.excludedConfidentialCount).toBe(2);

    // With loaded authorizedEnvelopeIds: only the confidential doc present in the viewer's loaded list is included.
    const authorizedResult = buildCounterpartyHistory(CURRENT_ENVELOPE, candidates, {
      authorizedEnvelopeIds: new Set(['env-public', 'env-minutes-authorized']),
    });
    expect(authorizedResult.items.map((i) => i.envelopeId)).toEqual([
      'env-minutes-authorized',
      'env-public',
    ]);
    expect(authorizedResult.excludedConfidentialCount).toBe(1);
  });

  it('does not leak internal org signer MST when external counterparty signer has email only', () => {
    const envelopeWithInternalMst: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-internal-mst',
      title: 'Hợp đồng dịch vụ',
      signers: [
        {
          name: 'Giám đốc nội bộ',
          email: 'ceo@example.com',
          roleLabel: 'Giám đốc (MST 0101111111)',
          signerRole: 'signer',
          userId: 'user-ceo',
        },
        {
          name: 'Khách hàng B',
          email: 'buyer@example.com',
          roleLabel: 'Đại diện khách hàng',
          signerRole: 'signer',
          userId: null,
        },
      ],
    };
    const identity = extractCounterpartyIdentities(envelopeWithInternalMst);
    expect(identity.emails).toEqual(['buyer@example.com']);
    expect(identity.mstDigits).toEqual([]);
  });

  it('does not treat internal colleague email as counterparty when external signer has no email', () => {
    const envelopeWithNameOnlyExternal: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-ext-no-email',
      title: 'Hợp đồng ký trực tiếp',
      signers: [
        {
          name: 'Giám đốc nội bộ',
          email: 'ceo@example.com',
          roleLabel: 'Giám đốc',
          signerRole: 'signer',
          userId: 'user-ceo',
        },
        {
          name: 'Khách hàng ký tại quầy',
          email: null,
          roleLabel: 'Đại diện khách hàng',
          signerRole: 'signer',
          userId: null,
        },
      ],
    };
    const identity = extractCounterpartyIdentities(envelopeWithNameOnlyExternal);
    expect(identity.emails).toEqual([]);
    expect(identity.hasIdentity).toBe(false);
  });

  it('classifies unsent drafts under other rather than pending awaiting signature', () => {
    const result = buildCounterpartyHistory(CURRENT_ENVELOPE, [
      makeCandidate({
        id: 'env-draft-1',
        status: 'draft',
        completedAt: null,
        counterpartyEmail: 'billing@example.com',
      }),
    ]);
    expect(result.counts).toEqual({
      total: 1,
      completed: 0,
      pending: 0,
      declined: 0,
      other: 1,
    });
  });

  it('excludes internal org member added via add-myself (userId: null) when passed in orgMemberEmails', () => {
    const envelopeWithAddMyself: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-add-myself',
      title: 'Hợp đồng cung cấp dịch vụ',
      signers: [
        {
          name: 'Nhân viên nội bộ',
          email: 'staff@example.com',
          roleLabel: 'Đại diện công ty (MST 0101111111)',
          signerRole: 'signer',
          userId: null,
        },
        {
          name: 'Đối tác Minh Khang',
          email: 'billing@example.com',
          roleLabel: 'Khách hàng (MST 0312345678)',
          signerRole: 'signer',
          userId: null,
        },
      ],
    };

    const identity = extractCounterpartyIdentities(envelopeWithAddMyself, {
      orgMemberEmails: ['staff@example.com', 'colleague-b@example.com'],
      orgTaxCode: '0101111111',
    });
    expect(identity.emails).toEqual(['billing@example.com']);
    expect(identity.mstDigits).toEqual(['0312345678']);
    expect(identity.primaryName).toBe('Đối tác Minh Khang');
  });

  it('returns no identity for internal-only, external-CC-only, or own-org-MST-only envelopes', () => {
    const internalOnly: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-internal-only',
      title: 'Biên bản nội bộ MST 0101111111',
      signers: [
        {
          name: 'Nhân viên A',
          email: 'staff-a@example.com',
          roleLabel: 'Giám đốc (MST 0101111111)',
          signerRole: 'signer',
          userId: null,
        },
        {
          name: 'Nhân viên B',
          email: 'staff-b@example.com',
          roleLabel: 'Kế toán trưởng',
          signerRole: 'signer',
          userId: 'user-b',
        },
      ],
    };
    const internalId = extractCounterpartyIdentities(internalOnly, {
      orgMemberEmails: ['staff-a@example.com', 'staff-b@example.com'],
      orgTaxCode: '0101111111',
    });
    expect(internalId.hasIdentity).toBe(false);
    expect(internalId.emails).toEqual([]);
    expect(internalId.mstDigits).toEqual([]);
    expect(internalId.primaryName).toBeNull();

    const ccOnly: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-cc-only',
      title: 'Thông báo nội bộ',
      signers: [
        {
          name: 'Nhân viên A',
          email: 'staff-a@example.com',
          signerRole: 'signer',
          userId: 'user-a',
        },
        {
          name: 'Bên nhận CC',
          email: 'observer@example.com',
          roleLabel: 'CC (MST 0312345678)',
          signerRole: 'cc',
          userId: null,
        },
      ],
    };
    const ccId = extractCounterpartyIdentities(ccOnly, {
      orgMemberEmails: ['staff-a@example.com'],
    });
    expect(ccId.hasIdentity).toBe(false);
    expect(ccId.emails).toEqual([]);
    expect(ccId.mstDigits).toEqual([]);

    const phoneInTitle: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-phone-title',
      title: 'Hợp đồng số 15.10.2026-01 liên hệ 0901234567',
      signers: [{ name: 'Khách hàng 0901234567', signerRole: 'signer', userId: null }],
    };
    const phoneId = extractCounterpartyIdentities(phoneInTitle);
    expect(phoneId.mstDigits).toEqual([]);
    expect(phoneId.hasIdentity).toBe(false);

    // Trailing dates and amounts after MST must not be absorbed into the tax code,
    // and NFD decomposed Vietnamese "Mã số thuế" must still match cleanly.
    const trailingDateAndAmount: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-mst-boundaries',
      title: 'MST 0312345678 - 01/2026',
      signers: [
        {
          name: 'Đối tác',
          roleLabel: `${'Mã số thuế'.normalize('NFD')} 0312345679 - 100 triệu`,
          signerRole: 'signer',
          userId: null,
        },
        {
          name: 'Chi nhánh',
          roleLabel: 'MST 0312 345 678-001',
          signerRole: 'signer',
          userId: null,
        },
      ],
    };
    const boundaryId = extractCounterpartyIdentities(trailingDateAndAmount);
    expect(boundaryId.mstDigits).toEqual(['0312345679', '0312345678001', '0312345678']);
  });

  it('merges real contract-shaped listEnvelopes and counterpartyLineage and builds accurate history', () => {
    const listItems: SignEnvelopeSummary[] = [
      {
        id: 'env-1',
        title: 'Hợp đồng khung 2026',
        status: 'completed',
        routingMode: 'parallel',
        sourceKind: 'standalone',
        sourceId: null,
        sourceFileId: 'file-1',
        inspectStatus: 'passed',
        sealStatus: 'sealed',
        certificateCode: 'CERT-001',
        pageCount: 4,
        expiresAt: null,
        sentAt: '2026-10-01T02:00:00.000Z',
        completedAt: '2026-10-02T03:00:00.000Z',
        voidedAt: null,
        expiredAt: null,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-10-01T01:00:00.000Z',
        updatedAt: '2026-10-02T03:00:00.000Z',
        signerSummary: { total: 2, signed: 2, waitingForMe: false },
        recipients: [
          {
            displayName: 'Công ty Minh Khang',
            initials: 'MK',
            status: 'signed',
            signerRole: 'signer',
          },
        ],
      },
      {
        id: 'env-mst-list-only',
        title: 'Phụ lục MST 0312345678-001',
        status: 'sent',
        routingMode: 'parallel',
        sourceKind: 'standalone',
        sourceId: null,
        sourceFileId: 'file-2',
        inspectStatus: 'passed',
        sealStatus: null,
        certificateCode: null,
        pageCount: 2,
        expiresAt: null,
        sentAt: '2026-11-01T02:00:00.000Z',
        completedAt: null,
        voidedAt: null,
        expiredAt: null,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-11-01T01:00:00.000Z',
        updatedAt: '2026-11-01T02:00:00.000Z',
        signerSummary: { total: 1, signed: 0, waitingForMe: false },
        recipients: [
          {
            displayName: 'Chi nhánh Minh Khang',
            initials: 'CM',
            status: 'pending',
            signerRole: 'signer',
          },
        ],
      },
    ];
    const groups: SignCounterpartyGroup[] = [
      {
        counterpartyKey: 'email:billing@example.com',
        displayName: 'Công ty Minh Khang',
        email: 'billing@example.com',
        totalContracts: 1,
        activeCount: 1,
        expiringCount: 0,
        latestActivityAt: '2026-10-02T03:00:00.000Z',
        chains: [
          {
            rootEnvelopeId: 'env-1',
            nodes: [
              {
                id: 'env-1',
                title: 'Hợp đồng khung 2026',
                status: 'completed',
                sourceKind: 'standalone',
                parentEnvelopeId: null,
                relationshipKind: null,
                depth: 0,
                createdAt: '2026-10-01T02:00:00.000Z',
                completedAt: '2026-10-02T03:00:00.000Z',
                effectiveDate: '2026-10-02',
                expiryDate: '2027-10-02',
                contractValue: '50000000',
                currency: 'VND',
                obligationStatus: 'active',
                sourceFileId: 'file-1',
              },
            ],
            latestTerms: {
              sourceEnvelopeId: 'env-1',
              sourceTitle: 'Hợp đồng khung 2026',
              sourceStatus: 'completed',
              relationshipKind: null,
              effectiveDate: '2026-10-02',
              expiryDate: '2027-10-02',
              contractValue: '50000000',
              currency: 'VND',
              isExpiringSoon: false,
              isExpired: false,
            },
          },
        ],
      },
    ];

    const merged = mergeAuthorizedCounterpartyCandidates(listItems, groups);
    expect(merged.authorizedIds.has('env-1')).toBe(true);
    expect(merged.authorizedIds.has('env-mst-list-only')).toBe(true);

    const history = buildCounterpartyHistory(CURRENT_ENVELOPE, merged.candidates, {
      authorizedEnvelopeIds: merged.authorizedIds,
    });
    expect(history.items.map((item) => item.envelopeId)).toEqual(['env-mst-list-only', 'env-1']);
    expect(history.counts).toEqual({
      total: 2,
      completed: 1,
      pending: 1,
      declined: 0,
      other: 0,
    });
    expect(history.completedTotalsByCurrency).toEqual([
      { currency: 'VND', total: '50000000', count: 1 },
    ]);
  });

  it('uses per-node signerEmails and signerRoleLabels so internal-first signers, second external signers, and changed child signers match accurately', () => {
    const groups: SignCounterpartyGroup[] = [
      {
        // Server grouped under internal staff email because staff signed first with userId === null
        counterpartyKey: 'email:staff@example.com',
        displayName: 'Nhân viên nội bộ',
        email: 'staff@example.com',
        totalContracts: 2,
        activeCount: 2,
        expiringCount: 0,
        latestActivityAt: '2026-11-02T03:00:00.000Z',
        chains: [
          {
            rootEnvelopeId: 'env-root-internal-first',
            nodes: [
              {
                id: 'env-root-internal-first',
                title: 'Hợp đồng dịch vụ 2026',
                status: 'completed',
                sourceKind: 'standalone',
                parentEnvelopeId: null,
                relationshipKind: null,
                depth: 0,
                createdAt: '2026-10-01T02:00:00.000Z',
                completedAt: '2026-10-02T03:00:00.000Z',
                effectiveDate: '2026-10-02',
                expiryDate: '2027-10-02',
                contractValue: '100000000',
                currency: 'VND',
                obligationStatus: 'active',
                sourceFileId: 'file-1',
                signerEmails: ['staff@example.com', 'billing@example.com'],
                signerRoleLabels: ['Đại diện công ty', 'Khách hàng (MST 0312345678)'],
              },
              {
                id: 'env-child-other-party',
                title: 'Phụ lục chuyển nhượng cho đối tác khác',
                status: 'completed',
                sourceKind: 'standalone',
                parentEnvelopeId: 'env-root-internal-first',
                relationshipKind: 'addendum',
                depth: 1,
                createdAt: '2026-11-01T02:00:00.000Z',
                completedAt: '2026-11-02T03:00:00.000Z',
                effectiveDate: '2026-11-02',
                expiryDate: '2027-10-02',
                contractValue: '999000000',
                currency: 'VND',
                obligationStatus: 'active',
                sourceFileId: 'file-2',
                signerEmails: ['different-customer@example.com'],
                signerRoleLabels: ['Bên nhận chuyển nhượng (MST 0108888889)'],
              },
            ],
            latestTerms: {
              sourceEnvelopeId: 'env-child-other-party',
              sourceTitle: 'Phụ lục chuyển nhượng cho đối tác khác',
              sourceStatus: 'completed',
              relationshipKind: 'addendum',
              effectiveDate: '2026-11-02',
              expiryDate: '2027-10-02',
              contractValue: '999000000',
              currency: 'VND',
              isExpiringSoon: false,
              isExpired: false,
            },
          },
        ],
      },
    ];

    const merged = mergeAuthorizedCounterpartyCandidates([], groups);
    const history = buildCounterpartyHistory(CURRENT_ENVELOPE, merged.candidates, {
      authorizedEnvelopeIds: merged.authorizedIds,
      orgMemberEmails: ['staff@example.com'],
    });

    // Root matches via 2nd signer email AND roleLabel MST; child with different signer is NOT misattributed.
    expect(history.items.map((item) => item.envelopeId)).toEqual(['env-root-internal-first']);
    expect(history.items[0]?.matchedBy).toBe('both');
    expect(history.completedTotalsByCurrency).toEqual([
      { currency: 'VND', total: '100000000', count: 1 },
    ]);
  });

  it('counts completed value once per lineage chain (latest valued amendment) and does not leak group displayName MST to child nodes', () => {
    const groups: SignCounterpartyGroup[] = [
      {
        counterpartyKey: 'email:billing@example.com',
        displayName: 'Công ty Minh Khang (MST 0312345678)',
        email: 'billing@example.com',
        totalContracts: 3,
        activeCount: 3,
        expiringCount: 0,
        latestActivityAt: '2026-12-01T03:00:00.000Z',
        chains: [
          {
            rootEnvelopeId: 'env-master',
            nodes: [
              {
                id: 'env-master',
                title: 'Hợp đồng gốc 2026',
                status: 'completed',
                sourceKind: 'standalone',
                parentEnvelopeId: null,
                relationshipKind: null,
                depth: 0,
                createdAt: '2026-01-01T02:00:00.000Z',
                completedAt: '2026-01-05T03:00:00.000Z',
                effectiveDate: '2026-01-05',
                expiryDate: '2027-01-05',
                contractValue: '100000000',
                currency: 'VND',
                obligationStatus: 'active',
                sourceFileId: 'file-master',
                signerEmails: ['billing@example.com'],
                signerRoleLabels: ['Khách hàng (MST 0312345678)'],
              },
              {
                id: 'env-amendment',
                title: 'Phụ lục điều chỉnh giá trị',
                status: 'completed',
                sourceKind: 'standalone',
                parentEnvelopeId: 'env-master',
                relationshipKind: 'addendum',
                depth: 1,
                createdAt: '2026-06-01T02:00:00.000Z',
                completedAt: '2026-06-05T03:00:00.000Z',
                effectiveDate: '2026-06-05',
                expiryDate: '2027-01-05',
                contractValue: '150000000',
                currency: 'VND',
                obligationStatus: 'active',
                sourceFileId: 'file-amendment',
                signerEmails: ['billing@example.com'],
                signerRoleLabels: ['Khách hàng (MST 0312345678)'],
              },
              {
                id: 'env-child-reassigned',
                title: 'Phụ lục bàn giao bên thứ ba',
                status: 'completed',
                sourceKind: 'standalone',
                parentEnvelopeId: 'env-master',
                relationshipKind: 'addendum',
                depth: 1,
                createdAt: '2026-12-01T02:00:00.000Z',
                completedAt: '2026-12-01T03:00:00.000Z',
                effectiveDate: '2026-12-01',
                expiryDate: '2027-01-05',
                contractValue: '500000000',
                currency: 'VND',
                obligationStatus: 'active',
                sourceFileId: 'file-third',
                signerEmails: ['third-party@example.com'],
                signerRoleLabels: ['Bên thứ ba'],
              },
            ],
            latestTerms: {
              sourceEnvelopeId: 'env-amendment',
              sourceTitle: 'Phụ lục điều chỉnh giá trị',
              sourceStatus: 'completed',
              relationshipKind: 'addendum',
              effectiveDate: '2026-06-05',
              expiryDate: '2027-01-05',
              contractValue: '150000000',
              currency: 'VND',
              isExpiringSoon: false,
              isExpired: false,
            },
          },
        ],
      },
    ];

    const merged = mergeAuthorizedCounterpartyCandidates([], groups);
    const history = buildCounterpartyHistory(CURRENT_ENVELOPE, merged.candidates, {
      authorizedEnvelopeIds: merged.authorizedIds,
    });

    // Only master + amendment match (not env-child-reassigned despite group.displayName having MST),
    // and completed total counts the chain once using the latest valued amendment (150M, not 250M).
    expect(history.items.map((item) => item.envelopeId)).toEqual(['env-amendment', 'env-master']);
    expect(history.completedTotalsByCurrency).toEqual([
      { currency: 'VND', total: '150000000', count: 1 },
    ]);
  });
});

describe('CounterpartyHistoryDrawer SSR/DOM & accessibility (#12917)', () => {
  it('renders drawer with KPI counts, Decimal totals, 1-click jump links, min-h-11 targets, and overflow-wrap:anywhere', () => {
    const candidates: CounterpartyHistoryEnvelopeCandidate[] = [
      makeCandidate({
        id: 'env-current',
        title: 'Hợp đồng dịch vụ 2026 - Công ty Minh Khang',
        status: 'sent',
        completedAt: null,
        sentAt: '2026-12-20T04:00:00.000Z',
        counterpartyEmail: 'billing@example.com',
      }),
      makeCandidate({
        id: 'env-past-1',
        title: 'Hợp đồng nguyên tắc siêu dài không có khoảng trắng 0312345678',
        status: 'completed',
        completedAt: '2026-08-10T04:00:00.000Z',
        counterpartyEmail: 'billing@example.com',
        contractValue: '85000000',
        currency: 'VND',
        certificateCode: 'CERT-MK-2026',
      }),
    ];

    const htmlVi = renderWithProviders(
      'vi',
      createElement(CounterpartyHistoryDrawer, {
        open: true,
        onOpenChange: () => {},
        slug: 'demo-org',
        currentEnvelope: CURRENT_ENVELOPE,
        candidatesOverride: candidates,
        authorizedEnvelopeIdsOverride: new Set(['env-current', 'env-past-1']),
      }),
    );

    expect(htmlVi).toContain('Lịch sử với đối tác này');
    expect(htmlVi).toContain('billing@example.com');
    expect(htmlVi).toContain('MST 0312345678');
    expect(htmlVi).toContain('85.000.000 VND');
    expect(htmlVi).toContain('href="/demo-org/sign/envelopes/env-past-1"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('[overflow-wrap:anywhere]');
    expect(htmlVi).toContain('data-testid="sign-counterparty-history-open-env-past-1"');
    expect(htmlVi).toContain('data-testid="sign-counterparty-history-current-badge"');

    const htmlEn = renderWithProviders(
      'en',
      createElement(CounterpartyHistoryDrawer, {
        open: true,
        onOpenChange: () => {},
        slug: 'demo-org',
        currentEnvelope: CURRENT_ENVELOPE,
        candidatesOverride: candidates,
        authorizedEnvelopeIdsOverride: new Set(['env-current', 'env-past-1']),
      }),
    );

    expect(htmlEn).toContain('Counterparty contract history');
    expect(htmlEn).toContain('85,000,000 VND');
    expect(htmlEn).toContain('Open contract');
  });

  it('hides KPIs, totals, and empty card when load fails with an error', () => {
    const html = renderWithProviders(
      'vi',
      createElement(CounterpartyHistoryDrawer, {
        open: true,
        onOpenChange: () => {},
        slug: 'demo-org',
        currentEnvelope: CURRENT_ENVELOPE,
        candidatesOverride: [],
        errorOverride: 'Network timeout',
      }),
    );

    expect(html).toContain('data-testid="sign-counterparty-history-error"');
    expect(html).not.toContain('data-testid="sign-counterparty-history-kpis"');
    expect(html).not.toContain('data-testid="sign-counterparty-history-totals"');
    expect(html).not.toContain('data-testid="sign-counterparty-history-empty"');
  });

  it('renders empty-identity state when current envelope has no email or MST', () => {
    const html = renderWithProviders(
      'vi',
      createElement(CounterpartyHistoryDrawer, {
        open: true,
        onOpenChange: () => {},
        slug: 'demo-org',
        currentEnvelope: {
          id: 'env-no-id',
          title: 'Hợp đồng nội bộ',
          signers: [{ name: 'Người ký không email', signerRole: 'signer' }],
        },
        candidatesOverride: [],
      }),
    );

    expect(html).toContain('data-testid="sign-counterparty-history-no-identity"');
    expect(html).toContain('Chưa có email hoặc MST của đối tác');
  });
});

describe('counterpartyHistory i18n parity & hygiene (#12917)', () => {
  it('enforces exact VI/EN key parity, <= 140 chars per key, and zero em/en dashes', () => {
    const enSection = en.sign.counterpartyHistory;
    const viSection = viCatalog.sign.counterpartyHistory;

    expect(Object.keys(viSection).sort()).toEqual(Object.keys(enSection).sort());

    for (const [key, value] of Object.entries(enSection)) {
      expect(typeof value).toBe('string');
      expect(value.length, `en.sign.counterpartyHistory.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `en.sign.counterpartyHistory.${key} contains em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }

    for (const [key, value] of Object.entries(viSection)) {
      expect(typeof value).toBe('string');
      expect(value.length, `vi.sign.counterpartyHistory.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `vi.sign.counterpartyHistory.${key} contains em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
