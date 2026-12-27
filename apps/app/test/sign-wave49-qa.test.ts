// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, XSS and confidential-doc guards, permission gating,
// input-focus & nestedDialogOpen guards, bilingual VI/EN i18n parity (<=140-char copy ratchet),
// 375px mobile >=44px touch-target/wrapping/a11y, and 100% AI-off QA suite for eSign Wave 49
// (Wave 50E, Slice 173, #12863).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SignObligationRenewalListItem } from '@ludy/kernel-contract';
import { act, createElement as h, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  const pass =
    (tag: string) =>
    ({
      children,
      closeLabel: _closeLabel,
      side: _side,
      ...rest
    }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement(tag, rest, children);
  return {
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { role: 'dialog', 'aria-modal': 'true' }, children) : null,
    SheetContent: pass('div'),
    SheetHeader: pass('header'),
    SheetTitle: pass('h2'),
    SheetDescription: pass('p'),
    SheetBody: pass('div'),
  };
});

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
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
          href: `/${params?.slug ?? ''}/sign/envelopes/${params?.id ?? ''}`,
          className,
          'data-testid': testId,
        },
        children,
      ),
  };
});

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  getCurrentOrg: () => 'acme',
  orpc: {},
}));

// The drawer reports a copy through the app toast, whose auto-dismiss timer would outlive the scoped DOM.
vi.mock('../src/lib/toast.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/toast.ts')>()),
  toast: vi.fn(() => 0),
}));

const { EnvelopeMstSearchBar, EnvelopeMstSearchEmptyCard } = await import(
  '../src/components/sign/envelope-mst-search-bar.tsx'
);
const {
  classifyEnvelopeSearchQuery,
  extractMstDigitsFromText,
  filterEnvelopesByMstSearch,
  normalizeMstSearchInput,
  normalizeVietnameseSearchText,
} = await import('../src/features/sign/envelope-mst-search.ts');

const { ExpiryAlertDigestDrawer } = await import('../src/components/sign/expiry-alert-digest-drawer.tsx');
const { buildExpiryAlertDigest, buildExpiryAlertDigestText } = await import(
  '../src/features/sign/expiry-alert-digest.ts'
);

const { DeclinedRecoveryCard } = await import('../src/components/sign/declined-recovery-card.tsx');
const { buildDeclinedRecoverySummary } = await import('../src/features/sign/declined-recovery-helper.ts');

const { StudioAlignmentToolbar } = await import('../src/components/sign/studio-alignment-toolbar.tsx');
const {
  STUDIO_ALIGNMENT_SHORTCUT_HINTS,
  applyStudioAlignmentAction,
  computeStudioFieldBoxUpdates,
  matchStudioNudgeKeyEvent,
  nudgeFieldByPixels,
  nudgeFieldGroupByPixels,
} = await import('../src/features/sign/studio-field-alignment.ts');
const { matchStudioFieldShortcut } = await import('../src/features/sign/studio-field-geometry.ts');

const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const TODAY_ICT = '2026-12-25';
const XSS = '<script>alert(1)</script>';
const LONG_TITLE = `SuperLongUnbrokenContractTitle2026SuperLongUnbrokenContractTitle2026 ${XSS}`;

function renderLocaleStrict(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const intlErrors: string[] = [];
  const html = renderToStaticMarkup(
    h(IntlProvider, {
      locale,
      messages: catalog(locale),
      timeZone: 'Asia/Ho_Chi_Minh',
      onError: (err) => {
        intlErrors.push(err.message);
      },
      children: element,
    }),
  );
  expect(intlErrors, `Unexpected use-intl errors in locale=${locale}`).toEqual([]);
  return html;
}

/** The opening tag of the element carrying `testId`; fails when the element is not rendered. */
function openingTag(html: string, testId: string): string {
  const tag = (html.match(/<[a-z][^>]*>/g) ?? []).find((candidate) =>
    candidate.includes(`data-testid="${testId}"`),
  );
  if (!tag) throw new Error(`Element not rendered: ${testId}`);
  return tag;
}

function assertPairedLabels(html: string, componentName: string): void {
  const labelForIds = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1] ?? ''));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    const idMatch = /\bid="([^"]+)"/.exec(tag);
    expect(
      Boolean((idMatch && labelForIds.has(idMatch[1] ?? '')) || /\baria-label="[^"]+"/.test(tag)),
      `${componentName}: unlabelled form control ${tag}`,
    ).toBe(true);
  }
}

function readNestedRecord(root: unknown, dotPath: string): Record<string, unknown> {
  let cursor: unknown = root;
  for (const segment of dotPath.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) {
      throw new Error(`Missing i18n subtree path: ${dotPath} (stopped at ${segment})`);
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (!cursor || typeof cursor !== 'object') {
    throw new Error(`Expected object at i18n subtree path: ${dotPath}`);
  }
  return cursor as Record<string, unknown>;
}

function flattenLeaves(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [key, val] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      Object.assign(out, flattenLeaves(val as Record<string, unknown>, nextKey));
    } else if (typeof val === 'string') {
      out[nextKey] = val;
    } else {
      throw new Error(`Unexpected non-string i18n leaf at ${nextKey}`);
    }
  }
  return out;
}

function extractIcuPlaceholders(message: string): string[] {
  const matches = [...message.matchAll(/\{\s*([a-zA-Z0-9_]+)\s*(?=[},])/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

function makeRenewal(overrides: {
  id: string;
  title?: string;
  sourceKind?: SignObligationRenewalListItem['envelope']['sourceKind'];
  counterpartyName?: string;
  expiryDate: string;
  contractValue?: string | null;
  currency?: string;
}): SignObligationRenewalListItem {
  const counterpartyName = overrides.counterpartyName ?? 'Công ty Minh Khang';
  return {
    envelope: {
      id: overrides.id,
      title: overrides.title ?? 'Hợp đồng cung cấp dịch vụ 2026',
      status: 'completed',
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
      signerSummary: { total: 1, signed: 1, waitingForMe: false },
      recipients: [
        {
          displayName: counterpartyName,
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
      status: 'confirmed',
      counterpartyName,
      effectiveDate: '2026-01-01',
      expiryDate: overrides.expiryDate,
      renewalNoticeDays: null,
      autoRenew: false,
      contractValue: overrides.contractValue === undefined ? '120000000' : overrides.contractValue,
      currency: overrides.currency ?? 'VND',
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: 'u-owner',
      confirmedAt: '2026-01-03T01:00:00.000Z',
      supersededByEnvelopeId: null,
      supersededByTitle: null,
      supersededAt: null,
      createdBy: 'u-owner',
      createdAt: '2026-01-03T01:00:00.000Z',
      updatedAt: '2026-01-03T01:00:00.000Z',
    },
    renewalNoticeDate: null,
    daysUntilNotice: null,
    daysUntilExpiry: null,
    pendingObligationCount: 0,
    overdueObligationCount: 0,
    nextObligationDueDate: null,
  };
}

/** One shareable contract plus one HR contract and one set of minutes, all in the 30-day window. */
function makeMixedRenewals(): SignObligationRenewalListItem[] {
  return [
    makeRenewal({
      id: 'env-public',
      title: 'HĐ thuê kho Bình Dương',
      counterpartyName: 'Kho vận Nam Việt',
      expiryDate: '2027-01-10',
      contractValue: '80000000',
    }),
    makeRenewal({
      id: 'env-hr',
      title: 'HĐLĐ Lê Thu Trang',
      counterpartyName: 'Lê Thu Trang',
      sourceKind: 'hr_contract',
      expiryDate: '2027-01-08',
      contractValue: '95000000',
    }),
    makeRenewal({
      id: 'env-minutes',
      title: 'Biên bản họp HĐQT Q4',
      counterpartyName: 'Hội đồng quản trị',
      sourceKind: 'meeting_minutes',
      expiryDate: '2027-01-09',
      contractValue: '61000000',
    }),
  ];
}

const CONFIDENTIAL_STRINGS = [
  'Lê Thu Trang',
  'Biên bản họp HĐQT Q4',
  'Hội đồng quản trị',
  '95.000.000',
  '95,000,000',
  '61.000.000',
  '61,000,000',
] as const;

const DECLINED_SIGNERS = [
  {
    id: 's-1',
    name: 'Trần Thu Hà',
    signerRole: 'approver',
    status: 'declined',
    declinedAt: '2026-12-20T18:30:00.000Z',
    declineReason: 'Sai giá thuê\r\n\u202Etại mục 3',
  },
] as const;

function makeField(localId: string, xNorm: number, yNorm: number, wNorm = 0.2, pageNumber = 1) {
  return { localId, documentId: 'doc-1', docIndex: 1, pageNumber, xNorm, yNorm, wNorm, hNorm: 0.05 };
}

type ToolbarProps = ComponentProps<typeof StudioAlignmentToolbar>;

function makeToolbarProps(overrides: Partial<ToolbarProps> = {}): ToolbarProps {
  return {
    selectedCount: 2,
    samePageCount: 3,
    canAlign: true,
    canDuplicate: true,
    onSelectAllOnPage: vi.fn(),
    onAlignLeft: vi.fn(),
    onAlignTop: vi.fn(),
    onMatchWidth: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
}

const domHarness = createScopedDomHarness();

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

function mount(element: ReactElement, locale: 'vi' | 'en' = 'vi') {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const render = (next: ReactElement) => {
    act(() => {
      root.render(
        h(IntlProvider, {
          locale,
          messages: catalog(locale),
          timeZone: 'Asia/Ho_Chi_Minh',
          children: next,
        }),
      );
    });
  };
  render(element);
  const find = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
  const click = async (testId: string) => {
    const node = find(testId);
    expect(node, `Missing ${testId}`).not.toBeNull();
    await act(async () => {
      node?.focus();
      node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
  };
  return { body, render, find, click };
}

describe('Wave 50E QA (1): Envelope quick-search & MST lookup (49A, #12810) (#12863)', () => {
  it('normalizes diacritics and 10/13-digit MSTs in every separator style, and rejects other lengths', () => {
    expect(normalizeVietnameseSearchText('  CÔNG TY\u200B  Đồng Tâm '.normalize('NFD'))).toBe('cong ty dong tam');

    for (const raw of ['0312345678001', '0312345678-001', '0312.345.678-001', '0312345678\u2013001', 'MST: 0312 345 678 001']) {
      expect(normalizeMstSearchInput(raw), raw).toEqual({
        digits: '0312345678001',
        formatted: '0312345678-001',
        isMst: true,
        kind: 'branch',
      });
    }
    expect(normalizeMstSearchInput('Mã số thuế 0312 345 678')).toMatchObject({
      formatted: '0312345678',
      kind: 'enterprise',
    });
    expect(normalizeMstSearchInput('999999999999').isMst).toBe(false);
    // A 14-digit bank account must never be read as a tax code.
    expect(extractMstDigitsFromText('Bên B (MST 0312.345.678-001), STK 12345678901234')).toEqual(['0312345678001']);
  });

  it('finds envelopes by unaccented text, parent or branch MST and renewal metadata without mutating the list', () => {
    const envelopes = [
      { id: 'env-parent', title: 'Hợp đồng dịch vụ Đồng Tâm', counterpartyTaxCode: '0312345678' },
      { id: 'env-branch', title: 'Phụ lục thuê kho', recipients: [{ roleLabel: 'Bên B (MST 0312.345.678-001)' }] },
      { id: 'env-meta', title: 'Thỏa thuận bảo mật' },
    ];
    const metadata = new Map([['env-meta', { counterpartyName: 'Kho vận Nam Việt' }]]);
    const search = (query: string) =>
      filterEnvelopesByMstSearch(envelopes, query, metadata).map((envelope) => envelope.id);

    expect(search('dong tam')).toEqual(['env-parent']);
    expect(search('0312 345 678')).toEqual(['env-parent', 'env-branch']);
    expect(search('0312345678001')).toEqual(['env-branch']);
    expect(search('kho van nam viet')).toEqual(['env-meta']);
    expect(search('0999999999')).toEqual([]);
    expect(search('  \u200B ')).toEqual(['env-parent', 'env-branch', 'env-meta']);
    expect(envelopes).toHaveLength(3);
  });
});

describe('Wave 50E QA (2): 30/60/90-day expiry digest (49B, #12811) ICT, Decimal & confidential guard (#12863)', () => {
  it('buckets by the ICT calendar day at every window edge and sums each currency exactly', () => {
    // 2026-12-24T17:30Z is already 2026-12-25 00:30 in Vietnam.
    const digest = buildExpiryAlertDigest(
      [
        // Above Number.MAX_SAFE_INTEGER: a float sum would lose the last digit.
        makeRenewal({ id: 'd30-vnd', expiryDate: '2027-01-24', contractValue: '9007199254740993' }),
        makeRenewal({ id: 'd30-usd', expiryDate: '2027-01-24', contractValue: '0.10', currency: 'USD' }),
        makeRenewal({ id: 'd31', expiryDate: '2027-01-25', contractValue: '0.20', currency: 'USD' }),
        makeRenewal({ id: 'd60', expiryDate: '2027-02-23', contractValue: '1' }),
        makeRenewal({ id: 'd61', expiryDate: '2027-02-24', contractValue: '2' }),
        makeRenewal({ id: 'd90', expiryDate: '2027-03-25', contractValue: '3' }),
        makeRenewal({ id: 'd91', expiryDate: '2027-03-26', contractValue: '4' }),
        makeRenewal({ id: 'past', expiryDate: '2026-12-24', contractValue: '5' }),
      ],
      { now: new Date('2026-12-24T17:30:00.000Z') },
    );

    expect(digest.todayYmd).toBe(TODAY_ICT);
    expect(digest.buckets.urgent_30.items.map((i) => i.envelopeId).sort()).toEqual(['d30-usd', 'd30-vnd']);
    expect(digest.buckets.upcoming_60.items.map((i) => i.envelopeId)).toEqual(['d31', 'd60']);
    expect(digest.buckets.plan_90.items.map((i) => i.envelopeId)).toEqual(['d61', 'd90']);
    expect(digest.beyondWindowCount).toBe(1);
    expect(digest.alreadyExpiredCount).toBe(1);
    expect(digest.totalsByCurrency).toEqual([
      { currency: 'VND', total: '9007199254740999' },
      { currency: 'USD', total: '0.30' },
    ]);
  });

  it('keeps HR contracts and minutes out of the copied text, their amounts included, in VI and EN', () => {
    const digest = buildExpiryAlertDigest(makeMixedRenewals(), { todayYmd: TODAY_ICT });
    expect(digest.confidentialCount).toBe(2);
    expect(digest.shareableTotalsByCurrency).toEqual([{ currency: 'VND', total: '80000000' }]);

    for (const locale of ['vi', 'en'] as const) {
      const text = buildExpiryAlertDigestText(digest, { locale, orgName: 'Sao {Việt}\r\n' });
      expect(text).toContain('HĐ thuê kho Bình Dương');
      expect(text).toContain('Sao Việt');
      for (const secret of CONFIDENTIAL_STRINGS) {
        expect(text, `${locale} digest leaked ${secret}`).not.toContain(secret);
      }
      expect(text).not.toMatch(/[\u2013\u2014{}]/);
    }
  });

  it('copies exactly the previewed digest for the chosen window and language, never a confidential detail', async () => {
    const copied: string[] = [];
    const onCopyTextOverride = vi.fn(async (text: string) => {
      copied.push(text);
      return true;
    });
    const { find, click } = mount(
      h(ExpiryAlertDigestDrawer, {
        open: true,
        onOpenChange: vi.fn(),
        renewals: [
          ...makeMixedRenewals(),
          makeRenewal({ id: 'env-60', title: 'HĐ bảo trì máy chủ', expiryDate: '2027-02-10' }),
        ],
        todayYmd: TODAY_ICT,
        slug: 'acme',
        onCopyTextOverride,
      }),
    );

    await click('sign-expiry-digest-copy-btn');
    await click('sign-expiry-digest-tab-urgent_30');
    await click('sign-expiry-digest-locale-en');
    await click('sign-expiry-digest-copy-btn');

    expect(copied).toHaveLength(2);
    expect(copied[0]).toContain('HĐ bảo trì máy chủ');
    expect(copied[0]).toContain('Bản tin hợp đồng sắp hết hạn');
    expect(copied[1]).toContain('Contract Expiry & Renewal Digest (0-30 days)');
    expect(copied[1]).toContain('HĐ thuê kho Bình Dương');
    expect(copied[1]).not.toContain('HĐ bảo trì máy chủ');
    expect(find('sign-expiry-digest-preview')?.textContent).toBe(copied[1]);
    for (const text of copied) {
      for (const secret of CONFIDENTIAL_STRINGS) {
        expect(text).not.toContain(secret);
      }
    }
  });
});

describe('Wave 50E QA (3): Declined & voided recovery card (49C, #12812) ICT, permission & sourceKind guards (#12863)', () => {
  it('builds the ICT timestamp, localized role and clean reason for declined and voided envelopes', () => {
    const base = { envelopeTitle: 'HĐ thuê kho', signers: DECLINED_SIGNERS };
    const viSummary = buildDeclinedRecoverySummary({ ...base, status: 'declined', locale: 'vi' });
    expect(viSummary).toMatchObject({
      actorName: 'Trần Thu Hà',
      actorRole: 'Người phê duyệt',
      occurredAtIct: '01:30 ICT, 21/12/2026',
      reason: 'Sai giá thuê tại mục 3',
    });
    expect(viSummary?.clarificationMessage).toContain('Lý do ghi nhận: "Sai giá thuê tại mục 3".');

    const enVoided = buildDeclinedRecoverySummary({
      envelopeTitle: 'HĐ thuê kho',
      status: 'voided',
      voidedAt: '2026-12-20T09:15:00.000Z',
      voidReason: 'superseded by revision',
      locale: 'en',
    });
    expect(enVoided?.occurredAtIct).toBe('2026-12-20 16:15 ICT');
    expect(enVoided?.voidReasonCode).toBe('superseded_by_revision');
    expect(enVoided?.clarificationMessage).toContain('"Superseded by a newer revision"');

    for (const summary of [viSummary, enVoided]) {
      expect(summary?.clarificationMessage).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('renders nothing for HR contracts, minutes or any other status, and offers re-issue only with permission', () => {
    const base = {
      envelopeId: 'env-1',
      envelopeTitle: 'HĐ thuê kho',
      signers: DECLINED_SIGNERS,
      onReissueDraft: vi.fn(),
    };
    for (const status of ['declined', 'voided']) {
      for (const sourceKind of ['hr_contract', 'meeting_minutes']) {
        const html = renderLocaleStrict(
          h(DeclinedRecoveryCard, { ...base, status, sourceKind, canDuplicate: true }),
        );
        expect(html, `${status}/${sourceKind}`).toBe('');
      }
    }
    for (const status of ['draft', 'sent', 'in_progress', 'completed', 'expired']) {
      expect(renderLocaleStrict(h(DeclinedRecoveryCard, { ...base, status, canDuplicate: true })), status).toBe('');
    }

    const writer = renderLocaleStrict(h(DeclinedRecoveryCard, { ...base, status: 'declined', canDuplicate: true }));
    expect(writer).toContain('declined-recovery-reissue-btn');
    expect(writer).not.toContain('declined-recovery-readonly-hint');

    const viewer = renderLocaleStrict(h(DeclinedRecoveryCard, { ...base, status: 'declined', canDuplicate: false }));
    expect(viewer).not.toContain('declined-recovery-reissue-btn');
    expect(viewer).toContain('declined-recovery-readonly-hint');
    expect(viewer).toContain('declined-recovery-copy-btn');
  });
});

describe('Wave 50E QA (4): Studio alignment & keyboard nudge (49D, #12813) bounds, focus & nested dialog guards (#12863)', () => {
  it('aligns only same-page fields and keeps 1px/10px nudges, single and grouped, inside the page', () => {
    const fields = [makeField('a', 0.1, 0.2, 0.4), makeField('b', 0.85, 0.5, 0.1), makeField('c', 0.3, 0.3, 0.1, 2)];
    const ids = ['a', 'b', 'c'];
    const matched = applyStudioAlignmentAction(fields, ids, 'match-width', 'a');
    expect(matched[1]).toMatchObject({ xNorm: 0.6, wNorm: 0.4 });
    expect(matched[2]).toEqual(fields[2]);
    expect(computeStudioFieldBoxUpdates(fields, matched, ids).map((u) => u.fieldId)).toEqual(['b']);
    expect(applyStudioAlignmentAction(fields, ids, 'align-left', 'a')[1]?.xNorm).toBe(0.1);
    expect(applyStudioAlignmentAction(fields, ids, 'align-top', 'a')[1]?.yNorm).toBe(0.2);

    const canvasSize = { width: 500, height: 1000 };
    const box = makeField('n', 0.5, 0.5);
    expect(nudgeFieldByPixels(box, 'right', { canvasSize }).xNorm).toBe(0.502);
    expect(nudgeFieldByPixels(box, 'down', { shiftKey: true, canvasSize }).yNorm).toBe(0.51);
    expect(nudgeFieldByPixels(makeField('e', 0.795, 0.5), 'right', { shiftKey: true, canvasSize }).xNorm).toBe(0.8);

    // The field closest to the edge caps the shared step, so the group keeps its spacing.
    const group = nudgeFieldGroupByPixels([makeField('g1', 0.1, 0.5), makeField('g2', 0.79, 0.5)], 'right', {
      shiftKey: true,
      canvasSize,
    });
    expect(group.map((f) => f.xNorm)).toEqual([0.11, 0.8]);
  });

  it('never takes arrow keys from a text control, toolbar control or modifier combo, in both key matchers', () => {
    const press = { key: 'ArrowRight', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false };
    const ignored = [
      ...['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].map((tagName) => ({ ...press, target: { tagName } })),
      { ...press, target: { tagName: 'DIV', isContentEditable: true } },
      { ...press, target: { tagName: 'DIV', getAttribute: (n: string) => (n === 'role' ? 'slider' : null) } },
      { ...press, ctrlKey: true, target: { tagName: 'DIV' } },
      { ...press, altKey: true, target: { tagName: 'DIV' } },
    ];
    for (const event of ignored) {
      expect(matchStudioNudgeKeyEvent(event)).toBeNull();
      // The matcher the Studio's own keydown handler calls must hold the same guard.
      expect(matchStudioFieldShortcut(event)).toBeNull();
    }

    const canvas = { ...press, shiftKey: true, target: { tagName: 'DIV' } };
    expect(matchStudioNudgeKeyEvent(canvas)).toEqual({ direction: 'right', shiftKey: true, px: 10 });
    expect(matchStudioFieldShortcut(canvas)).toEqual({ type: 'nudge', direction: 'right', coarse: true });
  });

  it('leaves Escape and outside presses to a nested dialog, and handles them again once it closes', async () => {
    const onShortcutsOpenChange = vi.fn();
    const props = makeToolbarProps({ shortcutsOpen: true, onShortcutsOpenChange });
    const { body, render, find } = mount(h(StudioAlignmentToolbar, { ...props, nestedDialogOpen: true }));
    const fire = async (event: Record<string, unknown>) => {
      await act(async () => {
        body.dispatchEvent({ bubbles: true, cancelable: true, ...event });
      });
    };

    await fire({ type: 'keydown', key: 'Escape' });
    await fire({ type: 'mousedown' });
    expect(onShortcutsOpenChange).not.toHaveBeenCalled();

    render(h(StudioAlignmentToolbar, { ...props, nestedDialogOpen: false }));
    await fire({ type: 'mousedown' });
    expect(onShortcutsOpenChange.mock.calls).toEqual([[false]]);
    await fire({ type: 'keydown', key: 'Escape' });
    expect(onShortcutsOpenChange.mock.calls).toEqual([[false], [false]]);
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      find('studio-shortcuts-popover-trigger'),
    );
  });

  it('keeps unavailable align and duplicate actions focusable but inert', async () => {
    const props = makeToolbarProps({ canAlign: false, canDuplicate: false });
    const { find, click, render } = mount(h(StudioAlignmentToolbar, props));
    const testIds = [
      'studio-align-left-btn',
      'studio-align-top-btn',
      'studio-match-width-btn',
      'studio-duplicate-field-btn',
    ];
    for (const testId of testIds) {
      expect(find(testId)?.getAttribute('aria-disabled'), testId).toBe('true');
      expect(find(testId)?.hasAttribute('disabled'), `${testId} must stay focusable`).toBe(false);
      await click(testId);
    }
    const handlers = [props.onAlignLeft, props.onAlignTop, props.onMatchWidth, props.onDuplicate];
    for (const handler of handlers) {
      expect(handler).not.toHaveBeenCalled();
    }

    // The same clicks reach the handlers once the actions are available.
    render(h(StudioAlignmentToolbar, { ...props, canAlign: true, canDuplicate: true }));
    for (const testId of testIds) {
      await click(testId);
    }
    for (const handler of handlers) {
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });
});

describe('Wave 50E QA (5): Bilingual VI/EN i18n parity, <=140-char copy ratchet & zero dashes across Wave 49A-49D (#12863)', () => {
  it('enforces VI/EN leaf key parity, identical ICU placeholders, <=140-char length, and zero em/en dashes', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');
    let totalVerifiedKeys = 0;

    for (const subtreePath of [
      'sign.mstSearch',
      'sign.expiryAlertDigest',
      'sign.declinedRecovery',
      'sign.prepareStudio.selectionBar',
    ]) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(Object.keys(enLeaves).sort());

      for (const key of viKeys) {
        const viVal = viLeaves[key] ?? '';
        const enVal = enLeaves[key] ?? '';
        for (const [locale, value] of [
          ['VI', viVal],
          ['EN', enVal],
        ] as const) {
          const label = `${locale} ${subtreePath}.${key}`;
          expect(value.trim().length, `Empty value at ${label}`).toBeGreaterThan(0);
          expect(value.length, `Copy ratchet (>140 chars) exceeded at ${label}: ${value}`).toBeLessThanOrEqual(140);
          expect(value, `Em/en dash found in ${label}`).not.toMatch(/[\u2013\u2014]/);
        }
        expect(extractIcuPlaceholders(viVal), `ICU placeholder mismatch at ${subtreePath}.${key}`).toEqual(
          extractIcuPlaceholders(enVal),
        );
        totalVerifiedKeys += 1;
      }
    }

    // 10 + 38 + 25 + 35 leaves when Wave 49 shipped: a dropped subtree fails here.
    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(108);
  });
});

describe('Wave 50E QA (6): 375px mobile >=44px touch targets, wrapping, labels & XSS in VI and EN (#12863)', () => {
  const surfaces: readonly {
    name: string;
    element: () => ReactElement;
    minControls: number;
    /** Elements that show user text and must break a long unbroken word at 375px. */
    wrapping: readonly string[];
    markers: readonly string[];
    /** The surface receives LONG_TITLE, which must show up escaped. */
    hostile?: boolean;
  }[] = [
    {
      name: 'EnvelopeMstSearchBar (branch MST query)',
      element: () =>
        h(EnvelopeMstSearchBar, {
          query: '0312.345.678-001',
          onQueryChange: vi.fn(),
          matchCount: 1,
          totalCount: 12,
        }),
      minControls: 2,
      wrapping: [],
      markers: ['sign-mst-search-normalized-badge', '0312345678-001', 'aria-live="polite"', 'role="search"'],
    },
    {
      name: 'EnvelopeMstSearchEmptyCard (hostile query)',
      element: () => h(EnvelopeMstSearchEmptyCard, { query: LONG_TITLE, onReset: vi.fn() }),
      minControls: 1,
      wrapping: [],
      markers: ['sign-mst-search-empty', 'role="status"'],
      hostile: true,
    },
    {
      name: 'ExpiryAlertDigestDrawer (public + confidential + follow-up actions)',
      element: () =>
        h(ExpiryAlertDigestDrawer, {
          open: true,
          onOpenChange: vi.fn(),
          renewals: [
            ...makeMixedRenewals(),
            makeRenewal({
              id: 'env-xss',
              title: LONG_TITLE,
              counterpartyName: LONG_TITLE,
              expiryDate: '2027-02-10',
            }),
          ],
          todayYmd: TODAY_ICT,
          slug: 'acme',
          truncated: true,
          onRenew: vi.fn(),
          onAddendum: vi.fn(),
        }),
      // 4 windows + 2 languages + copy, then 2 links and 2 follow-up actions on each of the 4 contracts.
      minControls: 23,
      wrapping: ['sign-expiry-digest-link-env-xss', 'sign-expiry-digest-preview'],
      markers: [
        'sign-expiry-digest-confidential-alert',
        'sign-expiry-digest-truncated-alert',
        'sign-expiry-digest-renew-env-xss',
        'sign-expiry-digest-addendum-env-xss',
        'href="/acme/sign/envelopes/env-xss"',
      ],
      hostile: true,
    },
    {
      name: 'DeclinedRecoveryCard (writer)',
      element: () =>
        h(DeclinedRecoveryCard, {
          envelopeId: 'env-declined',
          envelopeTitle: LONG_TITLE,
          status: 'declined',
          signers: [{ ...DECLINED_SIGNERS[0], name: LONG_TITLE, declineReason: LONG_TITLE }],
          canDuplicate: true,
          onReissueDraft: vi.fn(),
        }),
      minControls: 2,
      wrapping: [
        'declined-recovery-actor',
        'declined-recovery-reason',
        'declined-recovery-note-preview',
        'declined-recovery-copy-btn',
        'declined-recovery-reissue-btn',
      ],
      markers: ['declined-recovery-card', 'role="region"'],
      hostile: true,
    },
    {
      name: 'StudioAlignmentToolbar (shortcuts open)',
      element: () => h(StudioAlignmentToolbar, makeToolbarProps({ shortcutsOpen: true })),
      minControls: 8,
      wrapping: ['studio-field-align-bar', 'studio-shortcuts-popover'],
      markers: [
        'role="toolbar"',
        'flex-wrap',
        'max-w-[calc(100vw-2rem)]',
        ...STUDIO_ALIGNMENT_SHORTCUT_HINTS.map((hint) => `studio-shortcut-hint-${hint.id}`),
      ],
    },
  ];

  it.each(surfaces)('$name', ({ name, element, minControls, wrapping, markers, hostile }) => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocaleStrict(element(), locale);
      const label = `${name} (${locale})`;
      expect(html, `${label} leaked unescaped markup`).not.toContain('<script');
      if (hostile) expect(html, `${label} dropped the user text`).toContain('&lt;script&gt;');
      for (const marker of markers) {
        expect(html, `${label} missing marker ${marker}`).toContain(marker);
      }
      for (const testId of wrapping) {
        expect(openingTag(html, testId), `${label} ${testId} must wrap`).toContain('[overflow-wrap:anywhere]');
      }
      assertPairedLabels(html, label);

      const controls = html.match(/<(?:button|a|input)\b[^>]*>/g) ?? [];
      expect(controls.length, `${label} control count`).toBeGreaterThanOrEqual(minControls);
      for (const tag of controls) {
        expect(/[\s"]min-h-11(?=[\s"])/.test(tag), `${label} control lacks a 44px touch target: ${tag}`).toBe(true);
      }
    }
  });

  it('wraps the searched text itself in the empty-search card', () => {
    expect(renderLocaleStrict(surfaces[1]!.element())).toMatch(
      /<p[^>]*\[overflow-wrap:anywhere\][^>]*>[^<]*SuperLongUnbroken/,
    );
  });

  it('lets the text columns shrink below their content at 375px', () => {
    const drawer = renderLocaleStrict(surfaces[2]!.element());
    expect(openingTag(drawer, 'sign-expiry-digest-item-env-xss')).toContain('min-w-0');
    expect(openingTag(drawer, 'sign-expiry-digest-kpi-urgent_30')).toContain('min-w-0');
    const card = renderLocaleStrict(surfaces[3]!.element());
    expect(openingTag(card, 'declined-recovery-card')).toContain('min-w-0');
  });
});

describe('Wave 50E QA (7): 100% AI-off deterministic parity across Wave 49A-49D modules (#12863)', () => {
  it('contains no LLM, AI availability, or network dependency in any Wave 49A-49D module', () => {
    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
      /\borpc\b/,
      /\bsignApi\b/,
    ];
    for (const relPath of [
      'features/sign/envelope-mst-search.ts',
      'components/sign/envelope-mst-search-bar.tsx',
      'features/sign/expiry-alert-digest.ts',
      'components/sign/expiry-alert-digest-drawer.tsx',
      'features/sign/declined-recovery-helper.ts',
      'components/sign/declined-recovery-card.tsx',
      'features/sign/studio-field-alignment.ts',
      'components/sign/studio-alignment-toolbar.tsx',
    ]) {
      const source = fs.readFileSync(path.join(APP_SRC_DIR, relPath), 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(false);
      }
    }
  });

  it('returns the same output for the same input with zero network calls', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 49 helpers');
    });
    try {
      const run = () => {
        const digest = buildExpiryAlertDigest(makeMixedRenewals(), { todayYmd: TODAY_ICT });
        return {
          query: classifyEnvelopeSearchQuery('MST 0312.345.678-001'),
          digest,
          text: buildExpiryAlertDigestText(digest, { locale: 'vi' }),
          recovery: buildDeclinedRecoverySummary({
            status: 'declined',
            envelopeTitle: 'HĐ thuê kho',
            signers: DECLINED_SIGNERS,
          }),
          aligned: applyStudioAlignmentAction(
            [makeField('a', 0.1, 0.2), makeField('b', 0.4, 0.5)],
            ['a', 'b'],
            'align-left',
          ),
        };
      };
      expect(run()).toEqual(run());
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
