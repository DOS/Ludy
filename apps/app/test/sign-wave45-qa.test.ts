// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, Batch 98 P1 hardening (#12657), XSS safety,
// bilingual VI/EN i18n parity, 375px mobile >=44px touch-target/wrapping/a11y, and 100% AI-off QA suite
// for eSign Wave 45 (Wave 46E, Slice 153, #12701).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  SignContractDraftVariables,
  SignObligationRenewalListItem,
} from '@ludy/kernel-contract';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import {
  MAX_FREQUENT_SIGNERS,
  SIGNER_ROLE_LABEL_MAX_CHARS,
  SIGNER_ROLE_PRESETS,
  appendMstToRoleLabel,
  formatVietnamMst,
  getSignerRolePresetLabel,
  rankFrequentSigners,
  stripMstFromRoleLabel,
  validateVietnamMst,
  type FrequentSignerCandidate,
} from '../src/features/sign/vietnam-mst.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeSummary } from '../src/lib/sign-api.ts';
import { buildOfflineStarterContractPdfBytes } from '../src/lib/sign-starter-pdf.ts';

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      className,
      to,
      ...rest
    }: { children?: ReactNode; className?: string; to?: string } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: typeof to === 'string' ? to : '#',
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      ),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const pass =
    (tag: string) =>
    ({
      children,
      closeLabel: _closeLabel,
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { role: 'dialog', 'aria-modal': 'true' }, children) : null,
    DialogClose: pass('button'),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const proxyNode = (segments: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? segments : [...segments, options.input],
            queryFn: () => Promise.reject(new Error('not fetched in SSR QA test')),
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: () => Promise.resolve({}) });
        }
        if (prop === 'key') return () => segments;
        return proxyNode([...segments, prop]);
      },
    });
  return {
    orpc: proxyNode([]),
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off' as const, resetAt: null, reason: 'ai_off' }),
}));

vi.mock('../src/lib/coworker-names.ts', () => ({
  useCoworkerNames: () => ({
    gm: 'Vy',
    finance: 'Ly',
    sales: 'Uy',
    marketing: 'Dy',
    analytics: 'Ty',
  }),
}));

const {
  RenewalQuickActions,
  buildRenewalFollowupTarget,
  buildRenewalQuickActionContext,
  buildRenewalQuickSummaryNote,
  extractRenewalParentSigners,
} = await import('../src/components/sign/renewal-quick-actions.tsx');

const {
  ENVELOPE_SMART_VIEWS,
  EnvelopeSmartViewsBar,
  computeEnvelopeSmartViewCounts,
  filterEnvelopesBySmartView,
  matchesEnvelopeSmartView,
  parseEnvelopeSmartViewParam,
} = await import('../src/components/sign/envelope-smart-views.tsx');

const {
  FrequentSignersBar,
  SignerRolePresetsBar,
  VietnamMstField,
} = await import('../src/components/sign/frequent-signers-bar.tsx');

const {
  INVITE_SUBJECT_MAX_CHARS,
  InviteMessagePresets,
  InviteMobilePreviewCard,
  SIGN_INVITE_PRESET_IDS,
  buildInvitePresetCopy,
  formatInviteDeadline,
  formatInviteDeadlineDateTime,
} = await import('../src/components/sign/invite-message-presets.tsx');

const { executeAddendumCreation } = await import('../src/components/sign/addendum-composer.tsx');
const {
  buildOnboardingStarterDraftVariables,
  sendOnboardingStarterDocument,
  verifyOnboardingStarterPdfBytes,
} = await import('../src/components/sign/onboarding-packet-drawer.tsx');

const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

// Compute synthetic valid MST dynamically so mst-fixture-guard and PII scanners stay green.
const SYNTHETIC_MST_PREFIX = '990000002';
const VALID_ENTERPRISE_MST = `${SYNTHETIC_MST_PREFIX}${enterpriseCheckDigit(SYNTHETIC_MST_PREFIX)}`;
const VALID_BRANCH_MST = `${VALID_ENTERPRISE_MST}-001`;
const INVALID_CHECKSUM_DIGIT = String((Number(VALID_ENTERPRISE_MST[9]) + 1) % 10);
const BAD_CHECKSUM_MST = `${SYNTHETIC_MST_PREFIX}${INVALID_CHECKSUM_DIGIT}`;

function renderLocaleStrict(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const intlErrors: string[] = [];
  const html = renderToStaticMarkup(
    h(
      QueryClientProvider,
      { client: qc },
      h(IntlProvider, {
        locale,
        messages: catalog(locale),
        timeZone: 'Asia/Ho_Chi_Minh',
        onError: (err) => {
          intlErrors.push(err.message);
        },
        children: element,
      }),
    ),
  );
  expect(intlErrors, `Unexpected use-intl errors in locale=${locale}`).toEqual([]);
  return html;
}

function extractButtonOpeningTags(html: string): string[] {
  return html.match(/<button\b[^>]*>/g) ?? [];
}

function assertPairedLabels(html: string, componentName: string): void {
  const labelForIds = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1] ?? ''));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (/type="hidden"/.test(tag)) continue;
    const idMatch = /\bid="([^"]+)"/.exec(tag);
    const ariaLabelMatch = /\baria-label="([^"]+)"/.exec(tag);
    expect(
      Boolean((idMatch && labelForIds.has(idMatch[1] ?? '')) || ariaLabelMatch),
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
  const matches = [...message.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function makeMinimalPdfBase64(bodyText: string): string {
  const raw = `%PDF-1.4\n1 0 obj\n(${bodyText})\nendobj\n%%EOF\n`;
  return toBase64(new TextEncoder().encode(raw));
}

function makeEnvelope(
  overrides: Partial<SignEnvelopeSummary> & { id: string; title: string },
): SignEnvelopeSummary {
  return {
    status: 'sent',
    routingMode: 'sequential',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: 'file-1',
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: null,
    pageCount: 2,
    expiresAt: null,
    sentAt: '2026-12-24T01:00:00.000Z',
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-owner',
    createdAt: '2026-12-24T01:00:00.000Z',
    updatedAt: '2026-12-24T02:00:00.000Z',
    signerSummary: { total: 1, signed: 0, waitingForMe: false },
    ...overrides,
  };
}

function makeRenewalItem(
  overrides?: {
    envelope?: Partial<SignObligationRenewalListItem['envelope']>;
    obligation?: Partial<SignObligationRenewalListItem['obligation']>;
    daysUntilExpiry?: number | null;
  },
): SignObligationRenewalListItem {
  return {
    envelope: {
      id: '01950000-0000-7000-8000-000000000144',
      title: 'Hợp đồng thuê văn phòng Q1',
      status: 'completed',
      routingMode: 'sequential',
      sourceKind: 'standalone',
      sourceId: null,
      sourceFileId: '01950000-0000-7000-8000-000000000145',
      inspectStatus: 'passed',
      sealStatus: 'sealed',
      certificateCode: 'SIGN-2026-Q1-144',
      pageCount: 6,
      expiresAt: null,
      sentAt: '2026-01-01T02:00:00Z',
      completedAt: '2026-01-02T03:00:00Z',
      voidedAt: null,
      expiredAt: null,
      version: 1,
      createdBy: '01950000-0000-7000-8000-000000000101',
      createdAt: '2026-01-01T01:00:00Z',
      updatedAt: '2026-01-02T03:00:00Z',
      signerSummary: { total: 2, signed: 2, waitingForMe: false },
      recipients: [
        { displayName: 'Nguyễn Minh An', initials: 'MA', status: 'signed', signerRole: 'signer' },
        { displayName: 'Công ty TNHH Minh Khang', initials: 'MK', status: 'signed', signerRole: 'signer' },
      ],
      ...overrides?.envelope,
    },
    obligation: {
      id: '01950000-0000-7000-8000-000000000244',
      orgId: '01950000-0000-7000-8000-000000000501',
      envelopeId: '01950000-0000-7000-8000-000000000144',
      status: 'confirmed',
      counterpartyName: 'Công ty TNHH Minh Khang',
      effectiveDate: '2026-01-01',
      expiryDate: '2026-12-31',
      renewalNoticeDays: 30,
      autoRenew: false,
      contractValue: '180000000',
      currency: 'VND',
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: '01950000-0000-7000-8000-000000000101',
      confirmedAt: '2026-01-02T04:00:00Z',
      createdBy: '01950000-0000-7000-8000-000000000101',
      createdAt: '2026-01-02T04:00:00Z',
      updatedAt: '2026-01-02T04:00:00Z',
      ...overrides?.obligation,
    },
    renewalNoticeDate: '2026-12-01',
    daysUntilNotice: 5,
    daysUntilExpiry: overrides?.daysUntilExpiry === undefined ? 35 : overrides.daysUntilExpiry,
    pendingObligationCount: 0,
    overdueObligationCount: 0,
    nextObligationDueDate: null,
  };
}

describe('Wave 46E QA (1): Renewal Quick Actions (45A, #12609) context, currency guard, & deterministic notes (#12701)', () => {
  it('extracts original signers, guards unsupported currencies from VND relabeling, and builds VI/EN cover notes', () => {
    const entry = makeRenewalItem();
    expect(extractRenewalParentSigners(entry)).toEqual([
      { name: 'Nguyễn Minh An', signerRole: 'signer' },
      { name: 'Công ty TNHH Minh Khang', signerRole: 'signer' },
    ]);

    const fallbackEntry = makeRenewalItem({
      envelope: { recipients: [] },
      obligation: { counterpartyName: 'Công ty Cổ phần Bình An' },
    });
    expect(extractRenewalParentSigners(fallbackEntry)).toEqual([{ name: 'Công ty Cổ phần Bình An' }]);

    const ctx = buildRenewalQuickActionContext(entry, { todayIso: '2026-11-26', durationMonths: 12 });
    expect(ctx.parentEnvelopeId).toBe(entry.envelope.id);
    expect(ctx.suggestedEffectiveDate).toBe('2027-01-01');
    expect(ctx.suggestedNewExpiryDate).toBe('2028-01-01');
    expect(ctx.contractValue).toBe('180000000');
    expect(ctx.currency).toBe('VND');
    expect(ctx.superseded).toBe(false);

    // Unsupported currencies (e.g. EUR) must never keep the raw numeric amount relabeled as VND.
    const eurEntry = makeRenewalItem({
      obligation: { contractValue: '5000', currency: 'EUR', supersededAt: '2026-12-10T00:00:00Z' },
    });
    const eurCtx = buildRenewalQuickActionContext(eurEntry, { todayIso: '2026-11-26' });
    expect(eurCtx.currency).toBe('VND');
    expect(eurCtx.contractValue).toBeNull();
    expect(eurCtx.superseded).toBe(true);

    const eurTarget = buildRenewalFollowupTarget(eurEntry);
    expect(eurTarget.defaultRelationshipKind).toBe('renewal');
    expect(eurTarget.defaultContractValue).toBeNull();
    expect(eurTarget.defaultCurrency).toBe('VND');

    const viRenew = buildRenewalQuickSummaryNote(ctx, 'renew', 'vi');
    const viAddendum = buildRenewalQuickSummaryNote(ctx, 'addendum', 'vi');
    const enRenew = buildRenewalQuickSummaryNote(ctx, 'renew', 'en');
    const enAddendum = buildRenewalQuickSummaryNote(ctx, 'addendum', 'en');
    for (const note of [viRenew, viAddendum, enRenew, enAddendum]) {
      expect(note).toContain('SIGN-2026-Q1-144');
      expect(note).toContain('Nguyễn Minh An');
      expect(note.length).toBeLessThanOrEqual(1000);
      expect(note).not.toContain('\u2014');
    }

    // Returns empty markup when neither callback is wired.
    expect(renderLocaleStrict(h(RenewalQuickActions, { entry }), 'vi')).toBe('');
  });
});

describe('Wave 46E QA (2): Envelope Smart Views (45B, #12610) classifier, counts, & search parity (#12701)', () => {
  it('validates URL params, classifies all 6 Smart Views deterministically, and preserves SSR hydration safety', () => {
    for (const view of ENVELOPE_SMART_VIEWS) {
      expect(parseEnvelopeSmartViewParam(view)).toBe(view);
    }
    expect(parseEnvelopeSmartViewParam('unknown_view')).toBe('all');
    expect(parseEnvelopeSmartViewParam('')).toBe('all');
    expect(parseEnvelopeSmartViewParam(null)).toBe('all');

    const nowMs = Date.parse('2026-12-25T00:00:00.000Z');
    const envelopes: readonly SignEnvelopeSummary[] = [
      makeEnvelope({
        id: 'env-cust',
        title: 'Hợp đồng dịch vụ ABC',
        status: 'sent',
        expiresAt: '2026-12-27T00:00:00.000Z',
        signerSummary: { total: 1, signed: 0, waitingForMe: false },
      }),
      makeEnvelope({
        id: 'env-int',
        title: 'Hợp đồng lao động Nguyễn Văn An',
        status: 'in_progress',
        sourceKind: 'hr_contract',
        signerSummary: { total: 2, signed: 1, waitingForMe: true },
      }),
      makeEnvelope({
        id: 'env-add',
        title: 'Phụ lục hợp đồng số 02',
        status: 'completed',
        relationshipKind: 'addendum',
        completedAt: '2026-12-20T00:00:00.000Z',
        signerSummary: { total: 2, signed: 2, waitingForMe: false },
      }),
      makeEnvelope({
        id: 'env-approver',
        title: 'Báo giá thiết bị Q4',
        status: 'sent',
        recipients: [
          {
            displayName: 'Lê Thu Hà',
            initials: 'LH',
            status: 'pending',
            signerRole: 'approver',
            viewedAt: null,
            signedAt: null,
          },
        ],
      }),
    ];

    const counts = computeEnvelopeSmartViewCounts(envelopes, { nowMs });
    expect(counts).toEqual({
      all: 4,
      pending_post_seal: 0,
      awaiting_customer: 1,
      awaiting_internal: 2,
      expiring_soon: 1,
      hr_records: 1,
      addendum: 1,
    });

    // SSR mode (nowMs: null) avoids hydration drift on time-windowed expiring_soon checks.
    const ssrCounts = computeEnvelopeSmartViewCounts(envelopes, { nowMs: null });
    expect(ssrCounts.expiring_soon).toBe(0);

    expect(filterEnvelopesBySmartView(envelopes, 'awaiting_customer', { nowMs }).map((e) => e.id)).toEqual([
      'env-cust',
    ]);
    expect(filterEnvelopesBySmartView(envelopes, 'awaiting_internal', { nowMs }).map((e) => e.id)).toEqual([
      'env-int',
      'env-approver',
    ]);
    expect(filterEnvelopesBySmartView(envelopes, 'hr_records', { nowMs }).map((e) => e.id)).toEqual(['env-int']);
    expect(filterEnvelopesBySmartView(envelopes, 'addendum', { nowMs }).map((e) => e.id)).toEqual(['env-add']);

    // Diacritic-insensitive search combined with Smart View category.
    expect(
      matchesEnvelopeSmartView(envelopes[1]!, 'hr_records', { nowMs, searchQuery: 'nguyen van an' }),
    ).toBe(true);
    expect(
      filterEnvelopesBySmartView(envelopes, 'all', { nowMs, searchQuery: 'phu luc' }).map((e) => e.id),
    ).toEqual(['env-add']);
  });
});

describe('Wave 46E QA (3): Frequent Signers, Role Presets & Vietnam MST (45C, #12611) validation & ranking (#12701)', () => {
  it('validates 10/13-digit Vietnam MST via mod-11 check digit, rejects 12-digit CCCD, and ranks frequent signers deterministically', () => {
    expect(formatVietnamMst(`${VALID_ENTERPRISE_MST.slice(0, 4)} ${VALID_ENTERPRISE_MST.slice(4)}`)).toBe(
      VALID_ENTERPRISE_MST,
    );
    expect(formatVietnamMst(`${VALID_ENTERPRISE_MST}\u2014001`)).toBe(VALID_BRANCH_MST);

    const entValid = validateVietnamMst(VALID_ENTERPRISE_MST);
    expect(entValid).toMatchObject({
      valid: true,
      normalized: VALID_ENTERPRISE_MST,
      kind: 'enterprise',
      checksumValid: true,
      errorCode: null,
    });

    const branchValid = validateVietnamMst(`${VALID_ENTERPRISE_MST}001`);
    expect(branchValid).toMatchObject({
      valid: true,
      normalized: VALID_BRANCH_MST,
      kind: 'branch',
      checksumValid: true,
      errorCode: null,
    });

    // Mod-11 mismatch is a non-blocking warning (valid: true, checksumValid: false).
    const badCheck = validateVietnamMst(BAD_CHECKSUM_MST);
    expect(badCheck).toMatchObject({
      valid: true,
      normalized: BAD_CHECKSUM_MST,
      checksumValid: false,
    });

    // 12-digit personal CCCD must be rejected so personal national IDs are never written into public role_label.
    expect(validateVietnamMst('012345678901')).toMatchObject({
      valid: false,
      errorCode: 'individual_not_allowed',
    });
    expect(validateVietnamMst(`${VALID_ENTERPRISE_MST}-000`)).toMatchObject({
      valid: false,
      errorCode: 'invalid_branch_suffix',
    });
    expect(validateVietnamMst('01234ABC89')).toMatchObject({
      valid: false,
      errorCode: 'invalid_characters',
    });
    expect(validateVietnamMst('12345')).toMatchObject({
      valid: false,
      errorCode: 'invalid_length',
    });

    const appended = appendMstToRoleLabel('Giám đốc', VALID_ENTERPRISE_MST);
    expect(appended).toBe(`Giám đốc (MST ${VALID_ENTERPRISE_MST})`);
    // Idempotent deduplication and stripping.
    expect(appendMstToRoleLabel(appended, VALID_ENTERPRISE_MST)).toBe(appended);
    expect(stripMstFromRoleLabel(appended)).toBe('Giám đốc');
    expect(stripMstFromRoleLabel(`MST ${VALID_BRANCH_MST}`)).toBe('');

    const longAppended = appendMstToRoleLabel('A'.repeat(120), VALID_BRANCH_MST);
    expect(longAppended.length).toBeLessThanOrEqual(SIGNER_ROLE_LABEL_MAX_CHARS);
    expect(longAppended.endsWith(`(MST ${VALID_BRANCH_MST})`)).toBe(true);

    expect(SIGNER_ROLE_PRESETS).toHaveLength(4);
    expect(getSignerRolePresetLabel(SIGNER_ROLE_PRESETS[0]!, 'vi')).toBe('Giám đốc');
    expect(getSignerRolePresetLabel(SIGNER_ROLE_PRESETS[0]!, 'en')).toBe('Director');

    const candidates: readonly FrequentSignerCandidate[] = [
      { key: 'never', name: 'Never Signed', email: 'never@example.com', source: 'crm', useCount: 0 },
      { key: 'c1', name: 'Bình Trần', email: 'binh@example.com', source: 'crm', useCount: 3, lastUsedAt: '2026-12-20T00:00:00Z' },
      { key: 'c1-dup', name: 'Bình Trần (Past)', email: 'BINH@EXAMPLE.COM', source: 'past', useCount: 2, lastUsedAt: '2026-12-21T00:00:00Z' },
      { key: 'c2', name: 'An Nguyễn', email: 'an@example.com', source: 'past', useCount: 5, lastUsedAt: '2026-12-19T00:00:00Z' },
      { key: 'c3', name: 'Cường Lê', email: 'cuong@example.com', source: 'team', useCount: 1, lastUsedAt: '2026-12-24T00:00:00Z' },
      { key: 'c4', name: 'Dung Phạm', email: 'dung@example.com', source: 'past', useCount: 1, lastUsedAt: '2026-12-23T00:00:00Z' },
      { key: 'c5', name: 'Em Võ', email: 'em@example.com', source: 'past', useCount: 1, lastUsedAt: '2026-12-22T00:00:00Z' },
      { key: 'c6', name: 'Giang Đỗ', email: 'giang@example.com', source: 'past', useCount: 1, lastUsedAt: '2026-12-18T00:00:00Z' },
    ];

    const ranked = rankFrequentSigners(candidates, 10);
    expect(ranked).toHaveLength(MAX_FREQUENT_SIGNERS);
    expect(ranked.map((r) => r.key)).toEqual(['c2', 'c1', 'c3', 'c4', 'c5']);
  });
});

describe('Wave 46E QA (4): Bilingual Invite Presets & 375px Mobile Preview (45D, #12612) (#12701)', () => {
  it('fills all 5 presets in VI/EN safely, preserves literal dollar tokens, caps subject, and renders Vy offline hint without Intl errors', () => {
    expect(SIGN_INVITE_PRESET_IDS).toHaveLength(5);
    expect(formatInviteDeadline('2026-12-30T10:00:00.000Z', 'vi')).toBe('30/12/2026');
    expect(formatInviteDeadline('2026-12-30T10:00:00.000Z', 'en')).toBe('12/30/2026');
    expect(formatInviteDeadlineDateTime('2026-12-30T10:00:00.000Z', 'vi')).toContain('30/12/2026');

    for (const lang of ['vi', 'en'] as const) {
      for (const presetId of SIGN_INVITE_PRESET_IDS) {
        const copy = buildInvitePresetCopy(presetId, lang, {
          docTitle: 'Quote $$100 $& ' + 'X'.repeat(250),
          senderCompany: 'Studio $$& Co',
          deadline: '2026-12-30T10:00:00.000Z',
        });
        expect(copy.subject.length).toBeLessThanOrEqual(INVITE_SUBJECT_MAX_CHARS);
        expect(copy.message).toContain('Studio $$& Co');
        expect(copy.message).toContain('Quote $$100 $&');
        expect(copy.subject).not.toContain('\u2014');
        expect(copy.message).not.toContain('\u2014');
        expect(copy.message).not.toContain('{');
      }
    }

    // Verify brandCatalog interpolates {gm} as "Vy" cleanly in VI and EN with zero Intl errors.
    const viHtml = renderLocaleStrict(
      h(InviteMessagePresets, {
        docTitle: 'Hợp đồng dịch vụ 2026',
        senderCompany: 'Công ty TNHH Bình An',
        deadline: '2026-12-30T10:00:00.000Z',
        subject: '',
        message: '',
        onApply: vi.fn(),
      }),
      'vi',
    );
    expect(viHtml).toContain('Dùng Vy bên dưới');
    expect(viHtml).not.toContain('sign.invitePresets.polishOfflineHint');

    const enHtml = renderLocaleStrict(
      h(InviteMessagePresets, {
        docTitle: 'Service Agreement 2026',
        senderCompany: 'Binh An Co',
        deadline: '2026-12-30T10:00:00.000Z',
        subject: '',
        message: '',
        onApply: vi.fn(),
      }),
      'en',
    );
    expect(enHtml).toContain('Use Vy below');
    expect(enHtml).not.toContain('sign.invitePresets.polishOfflineHint');
  });
});

describe('Wave 46E QA (5): Batch 98 P1 Hardening Regressions (#12657) cross-org upload fencing & starter PDF employee name (#12701)', () => {
  it('fences addendum uploads across org switches and session changes before any write occurs', async () => {
    let activeOrg: string | null = 'org-a';
    const uploadPdf = vi.fn().mockResolvedValue({ fileId: 'file-blocked' });
    const createFollowupEnvelope = vi.fn().mockResolvedValue({ envelopeId: 'env-blocked' });

    const orgSwitchResult = await executeAddendumCreation({
      parentEnvelopeId: 'env-parent-a',
      parentTitle: 'Org A Master Contract',
      title: 'Phụ lục số 01 - Org A Master Contract',
      addendumNumber: '01',
      effectiveDate: '2026-12-25',
      newExpiryDate: null,
      contractValue: '15000000',
      currency: 'VND',
      pdfClauses: [{ heading: 'Article 1', body: 'Extend term by 12 months', proposedByAi: false }],
      coverMessage: '',
      copySigners: true,
      pinnedOrgSlug: 'org-a',
      requestGen: 1,
      getActiveOrg: () => activeOrg,
      getOpenGen: () => 1,
      isMounted: () => true,
      readSessionId: async () => 'sess-a',
      renderFollowupPdf: vi.fn().mockImplementation(async () => {
        activeOrg = 'org-b';
        return { filename: 'addendum-01.pdf', pdfBase64: makeMinimalPdfBase64('Org A Contract') };
      }),
      uploadPdf,
      createFollowupEnvelope,
    });

    expect(orgSwitchResult).toEqual({ cancelled: true });
    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createFollowupEnvelope).not.toHaveBeenCalled();

    let sessionId: string | null = 'sess-a';
    await expect(
      executeAddendumCreation({
        parentEnvelopeId: 'env-parent-a',
        parentTitle: 'Org A Master Contract',
        title: 'Phụ lục số 01',
        addendumNumber: '01',
        effectiveDate: '2026-12-25',
        newExpiryDate: null,
        contractValue: null,
        currency: 'VND',
        pdfClauses: [{ heading: 'Article 1', body: 'Extend term', proposedByAi: false }],
        coverMessage: '',
        copySigners: true,
        pinnedOrgSlug: 'org-a',
        requestGen: 2,
        getActiveOrg: () => 'org-a',
        getOpenGen: () => 2,
        isMounted: () => true,
        readSessionId: async () => sessionId,
        renderFollowupPdf: vi.fn().mockImplementation(async () => {
          sessionId = 'sess-b';
          return { filename: 'addendum-01.pdf', pdfBase64: makeMinimalPdfBase64('Addendum') };
        }),
        uploadPdf,
        createFollowupEnvelope,
      }),
    ).rejects.toThrow('SIGN_SESSION_MISMATCH');

    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createFollowupEnvelope).not.toHaveBeenCalled();
  });

  it('populates real employee names in onboarding starter PDFs and blocks placeholder Party B uploads', async () => {
    const hireName = 'Nguyễn Minh Khôi (Kinh doanh)';
    const validVars = buildOnboardingStarterDraftVariables({
      starterKind: 'internal_employee_nda',
      hireName,
      companyName: 'Công ty TNHH Bình An',
      locale: 'vi',
      effectiveDate: '2026-12-25',
    });
    expect(validVars.partyB.name).toBe(hireName);

    const validPdfBytes = buildOfflineStarterContractPdfBytes(validVars);
    expect(() =>
      verifyOnboardingStarterPdfBytes(validPdfBytes, hireName, { requireAsciiNameMatch: true }),
    ).not.toThrow();

    // Fail closed if server returns a static PDF with placeholder Party B text.
    const placeholderVars: SignContractDraftVariables = {
      ...validVars,
      partyB: { name: 'Nhân viên (Bên B)', taxCode: null, address: null, representative: null },
    };
    const badPdfBytes = buildOfflineStarterContractPdfBytes(placeholderVars);
    const uploadPdf = vi.fn();
    const createEnvelope = vi.fn();

    await expect(
      sendOnboardingStarterDocument({
        starterKind: 'internal_employee_nda',
        envelopeTitle: '[ONB-261225-QA01 1/3] Nguyễn Minh Khôi - NDA',
        packetCode: 'ONB-261225-QA01',
        hire: { name: 'Nguyễn Minh Khôi', email: 'khoi@example.com', phone: null },
        companyRep: { name: 'Lê Thu Hà', email: 'ha@example.com', phone: null },
        companyName: 'Công ty TNHH Bình An',
        deliveryMode: 'email',
        locale: 'vi',
        targetSlug: 'acme',
        expectedSessionId: 'sess-1',
        isScopeCurrent: () => true,
        renderStarterContractPdf: vi.fn().mockResolvedValue({
          filename: 'placeholder.pdf',
          pdfBase64: toBase64(badPdfBytes),
          pageCount: 1,
        }),
        uploadPdf,
        createEnvelope,
        addSigner: vi.fn(),
        setFields: vi.fn(),
      }),
    ).rejects.toThrow(/placeholder Party B/i);

    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createEnvelope).not.toHaveBeenCalled();
  });
});

describe('Wave 46E QA (6): Bilingual VI/EN i18n parity across all Wave 45 namespaces (#12701)', () => {
  it('enforces 100% VI/EN leaf key parity, identical ICU placeholders, and zero em dashes across Wave 45A-45D', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');

    const wave45Subtrees = [
      'sign.renewalQuickActions',
      'sign.smartViews',
      'sign.invitePresets',
    ] as const;

    let totalVerifiedKeys = 0;
    for (const subtreePath of wave45Subtrees) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      const enKeys = Object.keys(enLeaves).sort();

      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(enKeys);
      expect(viKeys.length, `Expected non-empty subtree ${subtreePath}`).toBeGreaterThan(0);

      for (const key of viKeys) {
        const viVal = viLeaves[key]!;
        const enVal = enLeaves[key]!;
        expect(viVal.trim().length, `Empty VI value at ${subtreePath}.${key}`).toBeGreaterThan(0);
        expect(enVal.trim().length, `Empty EN value at ${subtreePath}.${key}`).toBeGreaterThan(0);
        expect(
          extractIcuPlaceholders(viVal),
          `ICU placeholder mismatch at ${subtreePath}.${key}`,
        ).toEqual(extractIcuPlaceholders(enVal));
        expect(viVal, `Em dash found in VI ${subtreePath}.${key}`).not.toContain('\u2014');
        expect(enVal, `Em dash found in EN ${subtreePath}.${key}`).not.toContain('\u2014');
        totalVerifiedKeys += 1;
      }
    }

    const wave45TargetedKeys: ReadonlyArray<readonly [string, readonly string[]]> = [
      [
        'sign.signer',
        [
          'directorySourceTeam',
          'directorySourceCrm',
          'frequentSignersLabel',
          'frequentSignersAriaLabel',
          'rolePresetsLabel',
          'rolePresetsAriaLabel',
          'mstLabel',
          'mstPlaceholder',
          'mstHint',
          'mstValidEnterprise',
          'mstValidBranch',
          'mstChecksumWarningBadge',
          'mstChecksumWarning',
          'mstIndividualNotAllowed',
          'mstOmittedInActingMode',
          'mstInvalidCharacters',
          'mstInvalidLength',
          'mstInvalidBranchSuffix',
        ],
      ],
      ['sign.addendumComposer', ['retryReferenceButton']],
    ];

    for (const [namespace, keys] of wave45TargetedKeys) {
      const viRec = readNestedRecord(viCatalog, namespace);
      const enRec = readNestedRecord(enCatalog, namespace);
      for (const key of keys) {
        const viVal = viRec[key];
        const enVal = enRec[key];
        expect(typeof viVal, `Missing VI ${namespace}.${key}`).toBe('string');
        expect(typeof enVal, `Missing EN ${namespace}.${key}`).toBe('string');
        expect((viVal as string).trim().length).toBeGreaterThan(0);
        expect((enVal as string).trim().length).toBeGreaterThan(0);
        expect(extractIcuPlaceholders(viVal as string)).toEqual(extractIcuPlaceholders(enVal as string));
        expect(viVal as string).not.toContain('\u2014');
        expect(enVal as string).not.toContain('\u2014');
        totalVerifiedKeys += 1;
      }
    }

    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(50);
  });
});

describe('Wave 46E QA (7): 375px Mobile >=44px touch-target, wrapping, paired labels & XSS checks in VI and EN (#12701)', () => {
  it('verifies >=44px (min-h-11) buttons, wrap-safe classes, paired labels, zero Intl errors, and zero XSS across Wave 45A-45D', () => {
    const xssTitle = 'SuperLongUnbrokenContractTitle2026 <script>alert(1)</script>';
    const renewalEntry = makeRenewalItem({
      envelope: { title: xssTitle },
    });

    const frequentOptions: readonly FrequentSignerCandidate[] = [
      {
        key: 'f-1',
        name: 'Nguyễn Minh Khôi <script>alert(1)</script> SuperLongUnbrokenSignerName2026',
        email: 'khoi@example.com',
        source: 'team',
        useCount: 4,
      },
      {
        key: 'f-2',
        name: 'Công ty TNHH Bình An',
        email: 'binhan@example.com',
        source: 'crm',
        useCount: 2,
      },
    ];

    const surfaces: readonly {
      name: string;
      element: ReactElement;
      minButtons: number;
      checkLabels: boolean;
      requiredMarkers: readonly string[];
    }[] = [
      {
        name: 'RenewalQuickActions',
        element: h(RenewalQuickActions, {
          entry: renewalEntry,
          onRenew: vi.fn(),
          onAddendum: vi.fn(),
        }),
        minButtons: 2,
        checkLabels: false,
        requiredMarkers: [
          `sign-renewal-quick-actions-${renewalEntry.envelope.id}`,
          'role="group"',
          'flex-wrap',
          'min-h-11',
        ],
      },
      {
        name: 'EnvelopeSmartViewsBar (active)',
        element: h(EnvelopeSmartViewsBar, {
          activeView: 'awaiting_customer',
          counts: {
            all: 12,
            pending_post_seal: 2,
            awaiting_customer: 4,
            awaiting_internal: 3,
            expiring_soon: 2,
            hr_records: 2,
            addendum: 1,
          },
          onSelectView: vi.fn(),
        }),
        minButtons: 7,
        checkLabels: false,
        requiredMarkers: [
          'sign-smart-views-bar',
          'sign-smart-view-clear',
          'overflow-x-auto',
          'aria-pressed="true"',
          'min-h-11',
        ],
      },
      {
        name: 'EnvelopeSmartViewsBar (countsUnavailable)',
        element: h(EnvelopeSmartViewsBar, {
          activeView: 'all',
          counts: {
            all: 0,
            pending_post_seal: 0,
            awaiting_customer: 0,
            awaiting_internal: 0,
            expiring_soon: 0,
            hr_records: 0,
            addendum: 0,
          },
          countsUnavailable: true,
          onSelectView: vi.fn(),
        }),
        minButtons: 6,
        checkLabels: false,
        requiredMarkers: ['sign-smart-views-bar', 'sign-smart-view-count-all', '>-<'],
      },
      {
        name: 'FrequentSignersBar',
        element: h(FrequentSignersBar, {
          options: frequentOptions,
          onPick: vi.fn(),
        }),
        minButtons: 2,
        checkLabels: false,
        requiredMarkers: [
          'frequent-signers-bar',
          'role="group"',
          'flex-wrap',
          'min-w-0',
          'truncate',
          'min-h-11',
        ],
      },
      {
        name: 'SignerRolePresetsBar',
        element: h(SignerRolePresetsBar, {
          value: 'Giám đốc',
          onSelect: vi.fn(),
        }),
        minButtons: 4,
        checkLabels: false,
        requiredMarkers: [
          'signer-role-presets-bar',
          'role="group"',
          'flex-wrap',
          'aria-pressed=',
          'truncate',
        ],
      },
      {
        name: 'VietnamMstField (valid enterprise)',
        element: h(VietnamMstField, {
          value: VALID_ENTERPRISE_MST,
          onChange: vi.fn(),
        }),
        minButtons: 0,
        checkLabels: true,
        requiredMarkers: [
          'signer-vietnam-mst-field',
          'signer-vietnam-mst-valid',
          'min-h-11',
          VALID_ENTERPRISE_MST,
        ],
      },
      {
        name: 'VietnamMstField (checksum warning)',
        element: h(VietnamMstField, {
          value: BAD_CHECKSUM_MST,
          onChange: vi.fn(),
        }),
        minButtons: 0,
        checkLabels: true,
        requiredMarkers: ['signer-vietnam-mst-warning', BAD_CHECKSUM_MST],
      },
      {
        name: 'VietnamMstField (12-digit CCCD error)',
        element: h(VietnamMstField, {
          value: '012345678901',
          onChange: vi.fn(),
        }),
        minButtons: 0,
        checkLabels: true,
        requiredMarkers: ['signer-vietnam-mst-error', 'aria-invalid="true"'],
      },
      {
        name: 'InviteMessagePresets (email preview)',
        element: h(InviteMessagePresets, {
          docTitle: xssTitle,
          senderCompany: 'Công ty TNHH Bình An <script>alert(1)</script>',
          recipientName: 'Trần Thị Bình',
          deadline: '2026-12-30T10:00:00.000Z',
          subject: 'Mời ký hợp đồng: SuperLongUnbrokenSubjectLineFor375pxMobileViewportCheck2026',
          message: 'Vui lòng xem kỹ và ký trước hạn.',
          onApply: vi.fn(),
        }),
        minButtons: 9,
        checkLabels: false,
        requiredMarkers: [
          'sign-invite-presets-section',
          'sign-invite-presets-mobile-preview',
          'max-w-[375px]',
          '[overflow-wrap:anywhere]',
          'sign-invite-presets-ai-off-hint',
          'aria-pressed=',
        ],
      },
      {
        name: 'InviteMobilePreviewCard (zalo preview)',
        element: h(InviteMobilePreviewCard, {
          subject: 'Mời ký',
          message: 'Nhờ Anh/Chị xem và ký hợp đồng <script>alert(1)</script>',
          docTitle: xssTitle,
          senderCompany: 'Công ty TNHH Bình An',
          recipientName: 'Nguyễn Văn An',
          deadline: '2026-12-30T10:00:00.000Z',
          channel: 'zalo',
        }),
        minButtons: 2,
        checkLabels: false,
        requiredMarkers: [
          'sign-invite-presets-preview-zalo',
          'max-w-[375px]',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
    ];

    for (const locale of ['vi', 'en'] as const) {
      for (const surface of surfaces) {
        const html = renderLocaleStrict(surface.element, locale);
        expect(html.length, `${surface.name} (${locale}) should render non-empty markup`).toBeGreaterThan(0);
        expect(html, `${surface.name} (${locale}) leaked unescaped <script>`).not.toContain(
          '<script>alert(1)</script>',
        );

        for (const marker of surface.requiredMarkers) {
          expect(html, `${surface.name} (${locale}) missing marker ${marker}`).toContain(marker);
        }

        if (surface.checkLabels) {
          assertPairedLabels(html, `${surface.name} (${locale})`);
        }

        const buttonTags = extractButtonOpeningTags(html);
        expect(
          buttonTags.length,
          `${surface.name} (${locale}) expected at least ${surface.minButtons} buttons`,
        ).toBeGreaterThanOrEqual(surface.minButtons);

        for (const tag of buttonTags) {
          if (tag.includes('role="checkbox"')) {
            continue;
          }
          const has44pxTarget = /(?:^|[\s"])(?:min-h-11|h-11|max-md:min-h-11)(?=[\s"]|$)/.test(tag);
          expect(
            has44pxTarget,
            `${surface.name} (${locale}) button lacks 44px mobile touch target (min-h-11/h-11): ${tag}`,
          ).toBe(true);
        }
      }
    }
  });
});

describe('Wave 46E QA (8): 100% AI-off deterministic parity across Wave 45 modules (#12701)', () => {
  it('contains zero LLM, AI availability, or network fetch dependencies across pure Wave 45 helpers and components', () => {
    const pureWave45SourceFiles = [
      'components/sign/envelope-smart-views.tsx',
      'components/sign/frequent-signers-bar.tsx',
      'features/sign/vietnam-mst.ts',
      'components/sign/invite-message-presets.tsx',
    ] as const;

    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
    ];

    for (const relPath of pureWave45SourceFiles) {
      const fullPath = path.join(APP_SRC_DIR, relPath);
      const source = fs.readFileSync(fullPath, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(
          false,
        );
      }
    }
  });

  it('produces identical deterministic outputs across repeated pure Wave 45 helper executions with zero network access', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 45 helpers');
    });

    try {
      const renewalEntry = makeRenewalItem();
      const ctx1 = buildRenewalQuickActionContext(renewalEntry, { todayIso: '2026-11-26' });
      const ctx2 = buildRenewalQuickActionContext(renewalEntry, { todayIso: '2026-11-26' });
      expect(ctx1).toEqual(ctx2);
      expect(buildRenewalQuickSummaryNote(ctx1, 'renew', 'vi')).toBe(
        buildRenewalQuickSummaryNote(ctx2, 'renew', 'vi'),
      );

      const envs: readonly SignEnvelopeSummary[] = [
        makeEnvelope({ id: 'det-1', title: 'Hợp đồng lao động 2026', sourceKind: 'hr_contract' }),
        makeEnvelope({ id: 'det-2', title: 'Phụ lục hợp đồng 01', relationshipKind: 'addendum' }),
      ];
      expect(computeEnvelopeSmartViewCounts(envs, { nowMs: 1_798_156_800_000 })).toEqual(
        computeEnvelopeSmartViewCounts(envs, { nowMs: 1_798_156_800_000 }),
      );

      expect(validateVietnamMst(VALID_BRANCH_MST)).toEqual(validateVietnamMst(VALID_BRANCH_MST));
      expect(
        buildInvitePresetCopy('service_agreement', 'vi', {
          docTitle: 'Hợp đồng dịch vụ',
          senderCompany: 'Bình An Co',
          deadline: '2026-12-30T10:00:00.000Z',
        }),
      ).toEqual(
        buildInvitePresetCopy('service_agreement', 'vi', {
          docTitle: 'Hợp đồng dịch vụ',
          senderCompany: 'Bình An Co',
          deadline: '2026-12-30T10:00:00.000Z',
        }),
      );

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
