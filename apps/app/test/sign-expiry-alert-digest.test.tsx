// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR/DOM accessibility, confidential-doc guard, and VI/EN i18n parity tests for
// Wave 49B (Slice 165, #12811): Completed Contract Expiry & Renewal Alert Digest Drawer (30/60/90 Days).
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignObligationRenewalListItem } from '@ludy/kernel-contract';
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

import { ExpiryAlertDigestDrawer } from '../src/components/sign/expiry-alert-digest-drawer.tsx';
import { SignRenewalCalendar } from '../src/components/sign/sign-renewal-calendar.tsx';
import {
  buildExpiryAlertDigest,
  buildExpiryAlertDigestText,
  classifyExpiryAlertBucket,
  diffIctYmdDays,
  formatExpiryYmdDisplay,
  resolveIctTodayYmd,
  sanitizeExpiryDigestText,
} from '../src/features/sign/expiry-alert-digest.ts';

const TODAY_ICT = '2026-12-25';

function makeRenewal(
  overrides: {
    id: string;
    title?: string;
    status?: SignObligationRenewalListItem['envelope']['status'];
    sourceKind?: SignObligationRenewalListItem['envelope']['sourceKind'];
    obligationStatus?: SignObligationRenewalListItem['obligation']['status'];
    supersededByEnvelopeId?: string | null;
    counterpartyName?: string | null;
    expiryDate?: string | null;
    renewalNoticeDate?: string | null;
    renewalNoticeDays?: number | null;
    autoRenew?: boolean;
    contractValue?: string | null;
    currency?: string;
  },
): SignObligationRenewalListItem {
  return {
    envelope: {
      id: overrides.id,
      title: overrides.title ?? 'Hợp đồng cung cấp dịch vụ 2026',
      status: overrides.status ?? 'completed',
      routingMode: 'parallel',
      sourceKind: overrides.sourceKind ?? 'standalone',
      sourceId: null,
      sourceFileId: 'file-1',
      inspectStatus: 'passed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-001',
      pageCount: 4,
      expiresAt: null,
      sentAt: '2026-01-01T02:00:00.000Z',
      completedAt: '2026-01-02T03:00:00.000Z',
      voidedAt: null,
      expiredAt: null,
      version: 1,
      createdBy: 'u-owner',
      createdAt: '2026-01-01T01:00:00.000Z',
      updatedAt: '2026-01-02T03:00:00.000Z',
      signerSummary: { total: 2, signed: 2, waitingForMe: false },
      recipients: [
        {
          displayName: overrides.counterpartyName ?? 'Công ty Minh Khang',
          initials: 'MK',
          status: 'signed',
          signerRole: 'signer',
          viewedAt: '2026-01-02T02:00:00.000Z',
          signedAt: '2026-01-02T03:00:00.000Z',
        },
      ],
    },
    obligation: {
      id: `obl-${overrides.id}`,
      orgId: 'org-1',
      envelopeId: overrides.id,
      status: overrides.obligationStatus ?? 'confirmed',
      counterpartyName: overrides.counterpartyName === undefined ? 'Công ty Minh Khang' : overrides.counterpartyName,
      effectiveDate: '2026-01-01',
      expiryDate: overrides.expiryDate === undefined ? '2027-01-10' : overrides.expiryDate,
      renewalNoticeDays: overrides.renewalNoticeDays === undefined ? 15 : overrides.renewalNoticeDays,
      autoRenew: overrides.autoRenew ?? false,
      contractValue: overrides.contractValue === undefined ? '120000000' : overrides.contractValue,
      currency: overrides.currency ?? 'VND',
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: 'u-owner',
      confirmedAt: '2026-01-03T01:00:00.000Z',
      supersededByEnvelopeId: overrides.supersededByEnvelopeId ?? null,
      supersededByTitle: null,
      supersededAt: null,
      createdBy: 'u-owner',
      createdAt: '2026-01-03T01:00:00.000Z',
      updatedAt: '2026-01-03T01:00:00.000Z',
    },
    renewalNoticeDate: overrides.renewalNoticeDate === undefined ? '2026-12-26' : overrides.renewalNoticeDate,
    daysUntilNotice: null,
    daysUntilExpiry: null,
    pendingObligationCount: 0,
    overdueObligationCount: 0,
    nextObligationDueDate: null,
  };
}

function renderWithLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('Wave 49B ExpiryAlertDigest (#12811)', () => {
  it('resolves ICT (Asia/Ho_Chi_Minh) calendar date accurately across UTC midnight boundary', () => {
    // 2026-12-25T18:30:00Z is 2026-12-26 01:30 ICT (+07:00)
    const lateUtc = new Date('2026-12-25T18:30:00.000Z');
    expect(resolveIctTodayYmd(undefined, lateUtc)).toBe('2026-12-26');
    expect(resolveIctTodayYmd('2026-12-25', lateUtc)).toBe('2026-12-25');
    // Invalid calendar date falls back to ICT now
    expect(resolveIctTodayYmd('2026-02-30', lateUtc)).toBe('2026-12-26');
    expect(formatExpiryYmdDisplay('2027-01-05', 'vi')).toBe('05/01/2027');
    expect(formatExpiryYmdDisplay('2027-01-05', 'en')).toBe('2027-01-05');
  });

  it('classifies 0..30, 31..60, and 61..90 day boundaries deterministically', () => {
    expect(classifyExpiryAlertBucket(-1)).toBeNull();
    expect(classifyExpiryAlertBucket(0)).toBe('urgent_30');
    expect(classifyExpiryAlertBucket(30)).toBe('urgent_30');
    expect(classifyExpiryAlertBucket(31)).toBe('upcoming_60');
    expect(classifyExpiryAlertBucket(60)).toBe('upcoming_60');
    expect(classifyExpiryAlertBucket(61)).toBe('plan_90');
    expect(classifyExpiryAlertBucket(90)).toBe('plan_90');
    expect(classifyExpiryAlertBucket(91)).toBeNull();
    expect(diffIctYmdDays('2027-01-24', TODAY_ICT)).toBe(30);
    expect(diffIctYmdDays('2027-01-25', TODAY_ICT)).toBe(31);
  });

  it('neutralizes control characters, invisible formatting, newlines, and curly braces', () => {
    const dirty = '  Hợp đồng {secret}\r\n\u200B\u202E\t<script>\x07  2027  ';
    expect(sanitizeExpiryDigestText(dirty)).toBe('Hợp đồng secret <script> 2027');
    expect(sanitizeExpiryDigestText(null)).toBe('');
    expect(sanitizeExpiryDigestText(undefined)).toBe('');
  });

  it('buckets completed contracts into 30/60/90 days, skips non-completed/superseded/dismissed, and sums per currency with Decimal', () => {
    const items: SignObligationRenewalListItem[] = [
      // 0 days -> urgent_30
      makeRenewal({
        id: 'env-0d',
        title: 'HĐ thuê văn phòng Q1',
        expiryDate: '2026-12-25',
        contractValue: '50000000',
        currency: 'VND',
      }),
      // Duplicate id should be skipped
      makeRenewal({
        id: 'env-0d',
        title: 'Duplicate ignored',
        expiryDate: '2026-12-25',
        contractValue: '999999999',
        currency: 'VND',
      }),
      // 30 days -> urgent_30
      makeRenewal({
        id: 'env-30d',
        title: 'SaaS Annual License',
        expiryDate: '2027-01-24',
        contractValue: '1200.50',
        currency: 'USD',
        autoRenew: true,
      }),
      // 31 days -> upcoming_60
      makeRenewal({
        id: 'env-31d',
        title: 'HĐ bảo trì máy chủ',
        expiryDate: '2027-01-25',
        contractValue: '30000000',
        currency: 'VND',
      }),
      // 65 days -> plan_90
      makeRenewal({
        id: 'env-65d',
        title: 'HĐ cung cấp bao bì',
        expiryDate: '2027-02-28',
        contractValue: '45000000',
        currency: 'VND',
      }),
      // Already expired (-1 day) -> counted in alreadyExpiredCount
      makeRenewal({ id: 'env-past', expiryDate: '2026-12-24' }),
      // Beyond 90 days (95 days) -> counted in beyondWindowCount
      makeRenewal({ id: 'env-far', expiryDate: '2027-03-30' }),
      // Non-completed -> ignored
      makeRenewal({ id: 'env-sent', status: 'sent', expiryDate: '2027-01-05' }),
      makeRenewal({ id: 'env-void', status: 'voided', expiryDate: '2027-01-05' }),
      // Superseded -> ignored
      makeRenewal({ id: 'env-sup', supersededByEnvelopeId: 'env-new', expiryDate: '2027-01-05' }),
      // Dismissed -> ignored
      makeRenewal({ id: 'env-dis', obligationStatus: 'dismissed', expiryDate: '2027-01-05' }),
    ];

    const digest = buildExpiryAlertDigest(items, { todayYmd: TODAY_ICT });
    expect(digest.totalCount).toBe(4);
    expect(digest.alreadyExpiredCount).toBe(1);
    expect(digest.beyondWindowCount).toBe(1);
    expect(digest.buckets.urgent_30.items.map((i) => i.envelopeId)).toEqual(['env-0d', 'env-30d']);
    expect(digest.buckets.upcoming_60.items.map((i) => i.envelopeId)).toEqual(['env-31d']);
    expect(digest.buckets.plan_90.items.map((i) => i.envelopeId)).toEqual(['env-65d']);

    // VND first, then USD; exact Decimal string arithmetic
    expect(digest.totalsByCurrency).toEqual([
      { currency: 'VND', total: '125000000' },
      { currency: 'USD', total: '1200.50' },
    ]);
  });

  it('excludes confidential hr_contract and meeting_minutes details from VI/EN copied digest by default', () => {
    const items: SignObligationRenewalListItem[] = [
      makeRenewal({
        id: 'env-public',
        title: 'HĐ thuê kho Bình Dương',
        counterpartyName: 'Kho vận Nam Việt',
        expiryDate: '2027-01-10',
        contractValue: '80000000',
        currency: 'VND',
      }),
      makeRenewal({
        id: 'env-hr',
        title: 'HĐLĐ Nguyễn Văn Lương Cao',
        counterpartyName: 'Nguyễn Văn Lương Cao',
        sourceKind: 'hr_contract',
        expiryDate: '2027-01-08',
        contractValue: '95000000',
        currency: 'VND',
      }),
      makeRenewal({
        id: 'env-minutes',
        title: 'Biên bản họp HĐQT mật Q4',
        counterpartyName: 'HĐQT Nội bộ',
        sourceKind: 'meeting_minutes',
        expiryDate: '2027-02-05',
        contractValue: null,
        currency: 'VND',
      }),
    ];

    const digest = buildExpiryAlertDigest(items, { todayYmd: TODAY_ICT });
    expect(digest.totalCount).toBe(3);
    expect(digest.confidentialCount).toBe(2);
    expect(digest.shareableCount).toBe(1);

    const viText = buildExpiryAlertDigestText(digest, {
      locale: 'vi',
      orgName: 'Công ty TNHH Sao Việt',
      truncated: true,
    });
    expect(viText).toContain('HĐ thuê kho Bình Dương');
    expect(viText).toContain('Kho vận Nam Việt');
    expect(viText).toContain('Công ty TNHH Sao Việt');
    expect(viText).not.toContain('Nguyễn Văn Lương Cao');
    expect(viText).not.toContain('Biên bản họp HĐQT mật Q4');
    expect(viText).not.toContain('95.000.000');
    expect(viText).toContain('2 hợp đồng nhân sự hoặc biên bản họp bảo mật');
    expect(viText).not.toMatch(/[—–]/);

    const enText = buildExpiryAlertDigestText(digest, {
      locale: 'en',
      orgName: 'Sao Viet Co., Ltd',
    });
    expect(enText).toContain('HĐ thuê kho Bình Dương');
    expect(enText).not.toContain('Nguyễn Văn Lương Cao');
    expect(enText).not.toContain('Biên bản họp HĐQT mật Q4');
    expect(enText).toContain('2 confidential HR contract or meeting minutes omitted by default');
    expect(enText).not.toMatch(/[—–]/);
  });

  it('renders ExpiryAlertDigestDrawer SSR in VI and EN with 44px targets, wrapping, direct links, and confidential guard', () => {
    const renewals = [
      makeRenewal({
        id: 'env-u1',
        title: 'HợpĐồngRấtDàiKhôngCóKhoảngTrắngĐểKiểmTraXuốngDòngTrênMànHình375px',
        expiryDate: '2027-01-05',
        contractValue: '60000000',
        currency: 'VND',
        autoRenew: true,
      }),
      makeRenewal({
        id: 'env-hr1',
        title: 'HĐLĐ Nhân sự cấp cao',
        sourceKind: 'hr_contract',
        expiryDate: '2027-02-01',
        contractValue: '40000000',
        currency: 'VND',
      }),
    ];

    const htmlVi = renderWithLocale(
      <ExpiryAlertDigestDrawer
        open
        onOpenChange={() => {}}
        renewals={renewals}
        todayYmd={TODAY_ICT}
        slug="sao-viet"
        onRenew={() => {}}
        onAddendum={() => {}}
      />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="sign-expiry-alert-digest-drawer"');
    expect(htmlVi).toContain('data-testid="sign-expiry-digest-kpis"');
    expect(htmlVi).toContain('data-testid="sign-expiry-digest-copy-btn"');
    expect(htmlVi).toContain('data-testid="sign-expiry-digest-confidential-alert"');
    expect(htmlVi).toContain('href="/sao-viet/sign/envelopes/env-u1"');
    expect(htmlVi).toContain('data-testid="sign-expiry-digest-renew-env-u1"');
    expect(htmlVi).toContain('data-testid="sign-expiry-digest-addendum-env-u1"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('[overflow-wrap:anywhere]');

    const htmlEn = renderWithLocale(
      <ExpiryAlertDigestDrawer
        open
        onOpenChange={() => {}}
        renewals={renewals}
        todayYmd={TODAY_ICT}
        slug="sao-viet"
      />,
      'en',
    );
    expect(htmlEn).toContain('Contract expiry &amp; renewal digest (30/60/90 days)');
    expect(htmlEn).toContain('Copy Zalo / Email digest');
    expect(htmlEn).toContain('href="/sao-viet/sign/envelopes/env-u1"');

    const emptyHtml = renderWithLocale(
      <ExpiryAlertDigestDrawer open onOpenChange={() => {}} renewals={[]} todayYmd={TODAY_ICT} />,
      'vi',
    );
    expect(emptyHtml).toContain('data-testid="sign-expiry-digest-empty"');
  });

  it('wires 1-click expiry digest trigger button into SignRenewalCalendar in VI and EN', () => {
    const renewals = [
      makeRenewal({
        id: 'env-cal-1',
        title: 'HĐ thuê thiết bị',
        expiryDate: '2027-01-10',
      }),
    ];

    const htmlVi = renderWithLocale(
      <SignRenewalCalendar slug="demo" renewals={renewals} todayYmd={TODAY_ICT} />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="sign-renewal-calendar-expiry-digest-btn"');
    expect(htmlVi).toContain('Bản tin sắp hết hạn 30/60/90 ngày (1)');

    const htmlEn = renderWithLocale(
      <SignRenewalCalendar slug="demo" renewals={[]} todayYmd={TODAY_ICT} />,
      'en',
    );
    expect(htmlEn).toContain('data-testid="sign-renewal-calendar-expiry-digest-btn"');
    expect(htmlEn).toContain('Expiry digest (30/60/90d)');
  });

  it('enforces exact VI/EN i18n key parity, <= 140 char limit, and zero em/en dashes', () => {
    const enSection = en.sign.expiryAlertDigest;
    const viSection = viCatalog.sign.expiryAlertDigest;
    const enKeys = Object.keys(enSection).sort();
    const viKeys = Object.keys(viSection).sort();

    expect(enKeys).toEqual(viKeys);
    for (const key of enKeys) {
      const enVal = enSection[key as keyof typeof enSection];
      const viVal = viSection[key as keyof typeof viSection];
      expect(typeof enVal).toBe('string');
      expect(typeof viVal).toBe('string');
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal).not.toMatch(/[—–]/);
      expect(viVal).not.toMatch(/[—–]/);
    }
  });
});
