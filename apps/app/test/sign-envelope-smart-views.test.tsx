// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 45B (Slice 145, #12610): Envelope Smart Views classifier,
// horizontal quick category pill bar, mobile/a11y targets, URL state, and VI/EN i18n parity.
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  ENVELOPE_SMART_VIEWS,
  EnvelopeSmartViewsBar,
  computeEnvelopeSmartViewCounts,
  filterEnvelopesBySmartView,
  matchesEnvelopeSmartView,
  parseEnvelopeSmartViewParam,
  type EnvelopeSmartView,
} from '../src/components/sign/envelope-smart-views.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeSummary } from '../src/lib/sign-api.ts';
import {
  readInitialWorkspaceFilters,
  syncWorkspaceFiltersToUrl,
} from '../src/routes/sign-envelopes.tsx';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: {},
  client: {},
  clientForOrg: () => ({}),
  orglessClient: {},
  getCurrentOrg: () => 'acme',
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  apiFetch: vi.fn(),
  fetchFile: vi.fn(),
  uploadFiles: vi.fn(),
}));

const NOW_MS = Date.parse('2026-12-25T08:00:00.000Z');

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> = {}): SignEnvelopeSummary {
  return {
    id: '01900000-0000-7000-8000-000000000001',
    title: 'Hợp đồng dịch vụ ABC',
    status: 'sent',
    routingMode: 'parallel',
    sourceKind: 'standalone',
    sourceId: null,
    parentEnvelopeId: null,
    relationshipKind: null,
    sourceFileId: '01900000-0000-7000-8000-000000000099',
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: null,
    pageCount: 2,
    expiresAt: '2027-01-10T08:00:00.000Z',
    sentAt: '2026-12-24T08:00:00.000Z',
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: '01900000-0000-7000-8000-000000000010',
    createdAt: '2026-12-24T08:00:00.000Z',
    updatedAt: '2026-12-24T08:00:00.000Z',
    signerSummary: {
      total: 1,
      signed: 0,
      waitingForMe: false,
    },
    folderId: null,
    folderName: null,
    starred: false,
    recipients: [
      {
        displayName: 'Nguyễn Minh Khách',
        initials: 'NK',
        status: 'pending',
        signerRole: 'signer',
      },
    ],
    ...overrides,
  };
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactElement): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('Wave 45B (#12610): parseEnvelopeSmartViewParam', () => {
  it('accepts all valid smart views and trims whitespace', () => {
    for (const view of ENVELOPE_SMART_VIEWS) {
      expect(parseEnvelopeSmartViewParam(view)).toBe(view);
      expect(parseEnvelopeSmartViewParam(`  ${view}  `)).toBe(view);
    }
  });

  it('falls back safely to all on missing, empty, or unknown values', () => {
    expect(parseEnvelopeSmartViewParam(null)).toBe('all');
    expect(parseEnvelopeSmartViewParam(undefined)).toBe('all');
    expect(parseEnvelopeSmartViewParam('')).toBe('all');
    expect(parseEnvelopeSmartViewParam('unknown_view')).toBe('all');
  });
});

describe('Wave 45B (#12610): Envelope Smart View classifier and counts', () => {
  const customerWaiting = makeEnvelope({
    id: 'env-customer',
    title: 'Hợp đồng cung cấp dịch vụ 2026',
    status: 'sent',
    expiresAt: '2027-01-15T08:00:00.000Z',
  });

  const internalWaitingMe = makeEnvelope({
    id: 'env-internal-me',
    title: 'Thỏa thuận bảo mật đối tác',
    status: 'in_progress',
    signerSummary: { total: 2, signed: 0, waitingForMe: true },
  });

  const internalApprovalDraft = makeEnvelope({
    id: 'env-internal-approval',
    title: 'Hợp đồng thuê văn phòng Q1',
    status: 'draft',
    approvalStatus: 'pending',
    waitingForMyApproval: true,
    sentAt: null,
  });

  const internalApproverPending = makeEnvelope({
    id: 'env-internal-approver',
    title: 'Hợp đồng mua sắm thiết bị',
    status: 'sent',
    recipients: [
      {
        displayName: 'Trần Kế Toán',
        initials: 'TK',
        status: 'viewed',
        signerRole: 'approver',
      },
    ],
  });

  const expiringSoonHr = makeEnvelope({
    id: 'env-expiring-hr',
    title: 'Hợp đồng lao động - Lê Văn An',
    status: 'sent',
    sourceKind: 'hr_contract',
    expiresAt: '2026-12-26T12:00:00.000Z', // 28h from NOW_MS
  });

  const hrByTitleCompleted = makeEnvelope({
    id: 'env-hr-title',
    title: 'Hợp đồng thử việc - Phạm Lan',
    status: 'completed',
    sourceKind: 'standalone',
    completedAt: '2026-12-20T08:00:00.000Z',
    expiresAt: null,
  });

  const addendumByRelationship = makeEnvelope({
    id: 'env-addendum-rel',
    title: 'Điều chỉnh giá trị gói dịch vụ 2026',
    status: 'completed',
    parentEnvelopeId: 'env-customer',
    relationshipKind: 'addendum',
    completedAt: '2026-12-21T08:00:00.000Z',
    expiresAt: null,
  });

  const addendumByTitle = makeEnvelope({
    id: 'env-addendum-title',
    title: 'Phụ lục 01 - Gia hạn hợp đồng thuê',
    status: 'sent',
    expiresAt: '2026-12-27T00:00:00.000Z', // 40h from NOW_MS
  });

  const expiredContract = makeEnvelope({
    id: 'env-expired',
    title: 'Báo giá đã hết hạn',
    status: 'expired',
    expiresAt: '2026-12-24T08:00:00.000Z',
    expiredAt: '2026-12-24T08:00:00.000Z',
  });

  const sampleList: readonly SignEnvelopeSummary[] = [
    customerWaiting,
    internalWaitingMe,
    internalApprovalDraft,
    internalApproverPending,
    expiringSoonHr,
    hrByTitleCompleted,
    addendumByRelationship,
    addendumByTitle,
    expiredContract,
  ];

  it('computes accurate live counts matching every smart view filter length', () => {
    const counts = computeEnvelopeSmartViewCounts(sampleList, { nowMs: NOW_MS });

    expect(counts).toEqual({
      all: 9,
      pending_post_seal: 0,
      awaiting_customer: 3, // customerWaiting, expiringSoonHr, addendumByTitle
      awaiting_internal: 3, // internalWaitingMe, internalApprovalDraft, internalApproverPending
      expiring_soon: 2, // expiringSoonHr (28h), addendumByTitle (40h)
      hr_records: 2, // expiringSoonHr (hr_contract), hrByTitleCompleted (title)
      addendum: 2, // addendumByRelationship (relationshipKind), addendumByTitle (title)
    });

    for (const view of ENVELOPE_SMART_VIEWS) {
      const filtered = filterEnvelopesBySmartView(sampleList, view, { nowMs: NOW_MS });
      expect(filtered).toHaveLength(counts[view]);
    }
  });

  it('preserves input ordering and does not mutate the source array', () => {
    const snapshot = [...sampleList];
    const filtered = filterEnvelopesBySmartView(sampleList, 'awaiting_customer', { nowMs: NOW_MS });

    expect(filtered.map((item) => item.id)).toEqual([
      'env-customer',
      'env-expiring-hr',
      'env-addendum-title',
    ]);
    expect(sampleList).toEqual(snapshot);
  });

  it('returns 0 expiring_soon during SSR when nowMs is null to prevent hydration mismatch', () => {
    const counts = computeEnvelopeSmartViewCounts(sampleList, { nowMs: null });
    expect(counts.expiring_soon).toBe(0);
    expect(filterEnvelopesBySmartView(sampleList, 'expiring_soon', { nowMs: null })).toEqual([]);
  });

  it('combines smart views cleanly with diacritic-insensitive text search', () => {
    const counts = computeEnvelopeSmartViewCounts(sampleList, {
      nowMs: NOW_MS,
      searchQuery: 'gia han',
    });
    expect(counts.all).toBe(1);
    expect(counts.addendum).toBe(1);
    expect(counts.awaiting_customer).toBe(1);
    expect(counts.hr_records).toBe(0);

    const matched = filterEnvelopesBySmartView(sampleList, 'addendum', {
      nowMs: NOW_MS,
      searchQuery: 'gia han',
    });
    expect(matched.map((item) => item.id)).toEqual(['env-addendum-title']);
  });

  it('does not classify terminal envelopes as awaiting internal or customer', () => {
    const completedInternal = makeEnvelope({
      id: 'env-done',
      status: 'completed',
      approvalStatus: 'pending',
      waitingForMyApproval: true,
      signerSummary: { total: 1, signed: 1, waitingForMe: true },
    });
    expect(matchesEnvelopeSmartView(completedInternal, 'awaiting_internal', { nowMs: NOW_MS })).toBe(false);
    expect(matchesEnvelopeSmartView(completedInternal, 'awaiting_customer', { nowMs: NOW_MS })).toBe(false);
  });
});

describe('Wave 45B (#12610): EnvelopeSmartViewsBar rendering, a11y, and VI/EN i18n parity', () => {
  const sampleCounts = {
    all: 9,
    pending_post_seal: 2,
    awaiting_customer: 3,
    awaiting_internal: 2,
    expiring_soon: 1,
    hr_records: 2,
    addendum: 1,
  };

  it('renders all 6 Vietnamese smart view pills with live counts and 44px touch targets', () => {
    const html = renderWithIntl(
      'vi',
      <EnvelopeSmartViewsBar
        activeView="hr_records"
        counts={sampleCounts}
        onSelectView={() => {}}
      />,
    );

    expect(html).toContain('data-testid="sign-smart-views-bar"');
    expect(html).toContain('role="group"');
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Tất cả');
    expect(html).toContain('Chờ khách ký');
    expect(html).toContain('Chờ nội bộ ký');
    expect(html).toContain('Sắp hết hạn');
    expect(html).toContain('Hồ sơ nhân sự');
    expect(html).toContain('Phụ lục');
    expect(html).toContain('data-testid="sign-smart-view-hr_records"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-testid="sign-smart-view-clear"');

    for (const key of ENVELOPE_SMART_VIEWS as readonly EnvelopeSmartView[]) {
      expect(html).toContain(`data-testid="sign-smart-view-count-${key}"`);
    }
  });

  it('hides the clear button when activeView is all and renders English labels in en locale', () => {
    const html = renderWithIntl(
      'en',
      <EnvelopeSmartViewsBar
        activeView="all"
        counts={sampleCounts}
        onSelectView={() => {}}
      />,
    );

    expect(html).toContain('Awaiting customer');
    expect(html).toContain('Awaiting internal');
    expect(html).toContain('Expiring soon');
    expect(html).toContain('HR records');
    expect(html).toContain('Addenda');
    expect(html).not.toContain('data-testid="sign-smart-view-clear"');
  });

  it('renders dash placeholders when countsUnavailable is true', () => {
    const html = renderWithIntl(
      'vi',
      <EnvelopeSmartViewsBar
        activeView="all"
        counts={sampleCounts}
        countsUnavailable
        onSelectView={() => {}}
      />,
    );

    expect(html).toContain('data-testid="sign-smart-view-count-all"');
    expect(html).toContain('>-</span>');
  });

  it('hydrates and syncs ?smartView= alongside tab/folder filters without leaking onto analytical or signers sub-views', () => {
    const originalWindow = globalThis.window;
    let currentHref = 'https://app.ludy.vn/acme/sign/envelopes?tab=waiting&folder=f-1&smartView=hr_records';
    const mockWindow = {
      location: {
        get href() {
          return currentHref;
        },
        get pathname() {
          return new URL(currentHref).pathname;
        },
        get search() {
          return new URL(currentHref).search;
        },
        get hash() {
          return new URL(currentHref).hash;
        },
      },
      history: {
        state: null,
        replaceState(_state: unknown, _title: string, nextUrl: string) {
          currentHref = new URL(nextUrl, 'https://app.ludy.vn').href;
        },
      },
    };
    Object.defineProperty(globalThis, 'window', {
      value: mockWindow,
      configurable: true,
      writable: true,
    });

    try {
      const parsed = readInitialWorkspaceFilters();
      expect(parsed.tab).toBe('waiting');
      expect(parsed.folderId).toBe('f-1');
      expect(parsed.smartView).toBe('hr_records');

      // Preserves ?smartView= alongside ?tab= and ?folder= on list tabs
      syncWorkspaceFiltersToUrl({
        tab: 'waiting',
        folderId: 'f-1',
        starredOnly: false,
        stuckOnly: false,
        waitingView: 'envelopes',
        quickView: 'all',
        smartView: 'addendum',
      });
      expect(new URL(currentHref).searchParams.get('tab')).toBe('waiting');
      expect(new URL(currentHref).searchParams.get('folder')).toBe('f-1');
      expect(new URL(currentHref).searchParams.get('smartView')).toBe('addendum');

      // Strips ?smartView= when switching to waiting signers sub-view
      syncWorkspaceFiltersToUrl({
        tab: 'waiting',
        folderId: null,
        starredOnly: false,
        stuckOnly: false,
        waitingView: 'signers',
        quickView: 'all',
        smartView: 'addendum',
      });
      expect(new URL(currentHref).searchParams.get('view')).toBe('signers');
      expect(new URL(currentHref).searchParams.get('smartView')).toBeNull();

      // Strips ?smartView= on analytical tabs (renewals/counterparties/receivables)
      syncWorkspaceFiltersToUrl({
        tab: 'renewals',
        folderId: null,
        starredOnly: false,
        stuckOnly: false,
        waitingView: 'envelopes',
        quickView: 'all',
        smartView: 'hr_records',
      });
      expect(new URL(currentHref).searchParams.get('tab')).toBe('renewals');
      expect(new URL(currentHref).searchParams.get('smartView')).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it('enforces EN/VI i18n parity, <= 140 char copy-ratchet, and zero em dashes', () => {
    const viSmartViews: Record<string, string> = catalog('vi').sign.smartViews;
    const enSmartViews: Record<string, string> = catalog('en').sign.smartViews;

    expect(viSmartViews).toBeDefined();
    expect(enSmartViews).toBeDefined();
    expect(Object.keys(viSmartViews).sort()).toEqual(Object.keys(enSmartViews).sort());

    for (const [key, value] of Object.entries(viSmartViews)) {
      expect(value.length, `vi sign.smartViews.${key}`).toBeGreaterThan(0);
      expect(value.length, `vi sign.smartViews.${key}`).toBeLessThanOrEqual(140);
      expect(value, `vi sign.smartViews.${key} no em dash`).not.toContain('\u2014');
    }

    for (const [key, value] of Object.entries(enSmartViews)) {
      expect(value.length, `en sign.smartViews.${key}`).toBeGreaterThan(0);
      expect(value.length, `en sign.smartViews.${key}`).toBeLessThanOrEqual(140);
      expect(value, `en sign.smartViews.${key} no em dash`).not.toContain('\u2014');
    }
  });
});
