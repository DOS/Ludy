// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 67: Pre-send readiness checklist and Vietnam phone/MST validator.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  evaluatePreSendReadiness,
  extractLabeledTaxCodeCandidates,
  findUnresolvedPlaceholders,
  validateVietnamMobilePhone,
  validateVietnamTaxCodeInput,
  type PreSendReadinessInput,
} from '../src/lib/sign-presend-validator.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => path,
  normalizeApiBase: (raw: string | undefined) => (raw ?? '').trim(),
  serverOrigin: () => 'http://localhost',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    takeOrgLeftNotice: () => null,
  };
});

const { PreSendReadinessCard } = await import('../src/components/sign/pre-send-readiness-card.tsx');

const FIXED_NOW_MS = Date.parse('2026-12-12T08:00:00.000Z');
const FUTURE_EXPIRY_ISO = '2026-12-20T08:00:00.000Z';
const VALID_MST_PREFIX = '990000001';
const VALID_MST_CHECK = enterpriseCheckDigit(VALID_MST_PREFIX);
const VALID_MST = `${VALID_MST_PREFIX}${String(VALID_MST_CHECK)}`;
const VALID_BRANCH_MST = `${VALID_MST}-001`;
const INVALID_MST = `${VALID_MST_PREFIX}${String(((VALID_MST_CHECK ?? 0) + 1) % 10)}`;

function buildReadyDraftInput(overrides: Partial<PreSendReadinessInput> = {}): PreSendReadinessInput {
  return {
    inspectStatus: 'passed',
    documents: [{ id: 'doc-1', inspectStatus: 'passed', pageCount: 3 }],
    routingMode: 'parallel',
    title: `Hợp đồng dịch vụ 2026 - MST: ${VALID_MST}`,
    subject: 'Mời ký hợp đồng dịch vụ',
    message: 'Vui lòng xem và ký xác nhận trong tuần này.',
    expiresAt: FUTURE_EXPIRY_ISO,
    sharedSummary: null,
    fieldsDirty: false,
    metaDirty: false,
    signers: [
      {
        id: 'signer-1',
        name: 'Nguyễn Văn An',
        email: 'an@example.vn',
        phone: '0901234567',
        roleLabel: 'Đại diện Bên B',
        signerRole: 'signer',
        routingOrder: 1,
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
    ],
    fields: [
      {
        localId: 'f-sig-1',
        documentId: 'doc-1',
        signerId: 'signer-1',
        fieldType: 'signature',
        pageNumber: 3,
        label: 'Chữ ký Bên B',
        options: null,
      },
      {
        localId: 'f-date-1',
        documentId: 'doc-1',
        signerId: 'signer-1',
        fieldType: 'date',
        pageNumber: 3,
        label: 'Ngày ký',
        options: null,
      },
    ],
    nowMs: FIXED_NOW_MS,
    ...overrides,
  };
}

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function collectLeafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      entries.push(...collectLeafEntries(v as Record<string, unknown>, next));
    } else if (typeof v === 'string') {
      entries.push([next, v]);
    }
  }
  return entries.sort((a, b) => a[0].localeCompare(b[0]));
}

describe('eSign Slice 67: Vietnam mobile phone and MST validators', () => {
  it('validates and normalizes valid Vietnam mobile numbers across 03/05/07/08/09 and +84/84 formats', () => {
    expect(validateVietnamMobilePhone('0901234567')).toEqual({ valid: true, normalized: '0901234567' });
    expect(validateVietnamMobilePhone('+84 38-123-4567')).toEqual({ valid: true, normalized: '0381234567' });
    expect(validateVietnamMobilePhone('079.123.4567')).toEqual({ valid: true, normalized: '0791234567' });
    expect(validateVietnamMobilePhone('84561234567')).toEqual({ valid: true, normalized: '0561234567' });
    expect(validateVietnamMobilePhone('(088) 123-4567')).toEqual({ valid: true, normalized: '0881234567' });
  });

  it('rejects empty, malformed, landline, or invalid-prefix phone numbers', () => {
    expect(validateVietnamMobilePhone('   ')).toEqual({ valid: false, normalized: null, reason: 'empty' });
    expect(validateVietnamMobilePhone('0123456789')).toEqual({
      valid: false,
      normalized: null,
      reason: 'invalid_format',
    });
    expect(validateVietnamMobilePhone('12345')).toEqual({
      valid: false,
      normalized: null,
      reason: 'invalid_format',
    });
    expect(validateVietnamMobilePhone('02838221234')).toEqual({
      valid: false,
      normalized: null,
      reason: 'invalid_format',
    });
    expect(validateVietnamMobilePhone('+840901234567')).toEqual({
      valid: false,
      normalized: null,
      reason: 'invalid_format',
    });
  });

  it('validates 10-digit enterprise MST, 13-digit branch MST, and 12-digit CCCD via @ludy/l10n-vn', () => {
    expect(VALID_MST_CHECK).not.toBeNull();

    expect(validateVietnamTaxCodeInput(VALID_MST)).toEqual({
      valid: true,
      kind: 'enterprise',
      normalized: VALID_MST,
    });
    expect(validateVietnamTaxCodeInput(VALID_BRANCH_MST)).toEqual({
      valid: true,
      kind: 'branch',
      normalized: VALID_BRANCH_MST,
    });
    expect(validateVietnamTaxCodeInput('079095001234')).toEqual({
      valid: true,
      kind: 'individual',
      normalized: '079095001234',
    });
    expect(validateVietnamTaxCodeInput(INVALID_MST)).toEqual({
      valid: false,
      kind: 'enterprise',
      normalized: INVALID_MST,
      reason: 'invalid_checksum',
    });
    expect(validateVietnamTaxCodeInput(`${INVALID_MST}-002`)).toEqual({
      valid: false,
      kind: 'branch',
      normalized: `${INVALID_MST}-002`,
      reason: 'invalid_checksum',
    });
    expect(validateVietnamTaxCodeInput('12345')).toEqual({
      valid: false,
      reason: 'invalid_format',
    });
    expect(validateVietnamTaxCodeInput('')).toEqual({
      valid: false,
      reason: 'empty',
    });
  });

  it('extracts only explicitly labeled MST tokens and ignores dates, phones, and contract numbers', () => {
    const text = [
      'Hợp đồng HD-2026-001234 ký ngày 2026-12-12',
      'SĐT liên hệ: 0901234567',
      `MST: ${VALID_MST} - Công ty ABC`,
      `Mã số thuế: ${VALID_BRANCH_MST}`,
      `Tax ID #${INVALID_MST}`,
    ].join('; ');

    expect(extractLabeledTaxCodeCandidates(text)).toEqual([
      VALID_MST,
      VALID_BRANCH_MST,
      INVALID_MST,
    ]);

    expect(
      extractLabeledTaxCodeCandidates('Contract HD-20260101 dated 2026-12-12 call 0901234567 total 5000000000'),
    ).toEqual([]);

    // Does not bleed into trailing numbered clauses or years, and flags malformed alphanumeric/short MSTs.
    expect(extractLabeledTaxCodeCandidates(`MST: ${VALID_MST}. 2. Thời hạn thanh toán`)).toEqual([VALID_MST]);
    expect(extractLabeledTaxCodeCandidates(`MST: ${VALID_MST} 2026`)).toEqual([VALID_MST]);
    expect(extractLabeledTaxCodeCandidates(`MST: ${VALID_MST}abc`)).toEqual([`${VALID_MST}abc`]);
    expect(extractLabeledTaxCodeCandidates('MST: 123456')).toEqual(['123456']);
    expect(validateVietnamTaxCodeInput(`${VALID_MST}abc`).valid).toBe(false);
    expect(validateVietnamTaxCodeInput('123456').valid).toBe(false);
  });

  it('finds unresolved mustache, TBD/TODO, and underscore placeholders without false positives', () => {
    expect(
      findUnresolvedPlaceholders('Kính gửi {{client_name}}, ngày [TBD], mục [TODO], ký tên _____'),
    ).toEqual(['{{client_name}}', '[TBD]', '[TODO]', '_____']);

    expect(findUnresolvedPlaceholders('Hợp đồng [HD-01] phiên bản v1_2 đã duyệt')).toEqual([]);
  });
});

describe('eSign Slice 67: evaluatePreSendReadiness across all 5 categories', () => {
  it('returns clean 0-blocker 0-warning ready state with score 100 for a complete draft', () => {
    const report = evaluatePreSendReadiness(buildReadyDraftInput());
    expect(report.readyToSend).toBe(true);
    expect(report.blockerCount).toBe(0);
    expect(report.warningCount).toBe(0);
    expect(report.score).toBe(100);
    expect(report.items).toEqual([]);
  });

  it('flags document inspect failures/pending, missing signer signature, missing choice options, dirty state, and missing date', () => {
    const report = evaluatePreSendReadiness(
      buildReadyDraftInput({
        inspectStatus: 'pending',
        documents: [{ id: 'doc-1', inspectStatus: 'failed', pageCount: 1 }],
        fieldsDirty: true,
        metaDirty: true,
        signers: [
          {
            id: 'signer-a',
            name: 'Trần Minh',
            email: 'minh@example.vn',
            phone: '0901234567',
            signerRole: 'signer',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
          {
            id: 'approver-b',
            name: 'Lê Duyệt',
            email: 'duyet@example.vn',
            phone: null,
            signerRole: 'approver',
            routingOrder: 2,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
        ],
        fields: [
          {
            localId: 'choice-1',
            documentId: 'doc-1',
            signerId: 'signer-a',
            fieldType: 'dropdown',
            pageNumber: 2,
            label: 'Gói dịch vụ',
            options: [],
          },
        ],
      }),
    );

    expect(report.readyToSend).toBe(false);
    const codes = report.items.map((i) => i.code);
    expect(codes).toContain('INSPECT_FAILED');
    expect(codes).toContain('MISSING_SIGNATURE_FIELD');
    expect(codes).toContain('MISSING_CHOICE_OPTIONS');
    expect(codes).toContain('UNSAVED_FIELD_CHANGES');
    expect(codes).toContain('UNSAVED_META_CHANGES');
    expect(codes).toContain('ADVISORY_MISSING_DATE_FIELD');

    // Approvers must NOT be flagged for missing signature field
    const missingSigItems = report.items.filter((i) => i.code === 'MISSING_SIGNATURE_FIELD');
    expect(missingSigItems).toHaveLength(1);
    expect(missingSigItems[0]?.jumpTarget?.signerId).toBe('signer-a');
  });

  it('classifies unresolved placeholders as blockers in metadata and warnings in field labels or summary', () => {
    const report = evaluatePreSendReadiness(
      buildReadyDraftInput({
        title: 'Hợp đồng {{company_name}}',
        subject: 'Gửi [TBD]',
        sharedSummary: {
          summaryText: 'Thanh toán vào ngày ___',
          keyTerms: [],
        },
        fields: [
          ...buildReadyDraftInput().fields,
          {
            localId: 'text-1',
            documentId: 'doc-1',
            signerId: 'signer-1',
            fieldType: 'text',
            pageNumber: 2,
            label: 'Mã đơn [TODO]',
            options: null,
          },
        ],
      }),
    );

    const metaItem = report.items.find((i) => i.code === 'UNRESOLVED_PLACEHOLDER_META');
    expect(metaItem?.severity).toBe('blocker');
    expect(metaItem?.detail).toContain('{{company_name}}');
    expect(metaItem?.detail).toContain('[TBD]');

    const contentItems = report.items.filter((i) => i.code === 'UNRESOLVED_PLACEHOLDER_CONTENT');
    expect(contentItems).toHaveLength(2);
    expect(contentItems.every((i) => i.severity === 'warning')).toBe(true);
  });

  it('catches missing/invalid emails, invalid VN phones, and duplicate emails or normalized phones', () => {
    const report = evaluatePreSendReadiness(
      buildReadyDraftInput({
        signers: [
          {
            id: 's-1',
            name: 'Người 1',
            email: 'dup@example.vn',
            phone: '0901 234 567',
            signerRole: 'signer',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
          {
            id: 's-2',
            name: 'Người 2',
            email: 'DUP@example.vn',
            phone: '+84 90-123-4567',
            signerRole: 'approver',
            routingOrder: 2,
            deliveryMode: 'link',
            requireEmailOtp: false,
          },
          {
            id: 's-3',
            name: 'Người 3',
            email: '',
            phone: '0123456789',
            signerRole: 'approver',
            routingOrder: 3,
            deliveryMode: 'link',
            requireEmailOtp: true,
          },
        ],
        fields: [
          {
            localId: 'sig-1',
            documentId: 'doc-1',
            signerId: 's-1',
            fieldType: 'signature',
            pageNumber: 1,
            label: null,
            options: null,
          },
          {
            localId: 'date-1',
            documentId: 'doc-1',
            signerId: 's-1',
            fieldType: 'date',
            pageNumber: 1,
            label: null,
            options: null,
          },
        ],
      }),
    );

    expect(report.items.find((i) => i.code === 'MISSING_SIGNER_EMAIL')?.severity).toBe('blocker');
    expect(report.items.find((i) => i.code === 'INVALID_VN_PHONE')?.severity).toBe('warning');
    expect(report.items.find((i) => i.code === 'DUPLICATE_SIGNER_EMAIL')?.severity).toBe('warning');
    expect(report.items.find((i) => i.code === 'DUPLICATE_SIGNER_PHONE')?.severity).toBe('warning');
  });

  it('flags invalid labeled MST check digit while allowing valid MSTs', () => {
    const report = evaluatePreSendReadiness(
      buildReadyDraftInput({
        title: `Hợp đồng dịch vụ - MST: ${INVALID_MST}`,
      }),
    );

    const mstItem = report.items.find((i) => i.code === 'INVALID_VN_TAX_CODE');
    expect(mstItem?.severity).toBe('warning');
    expect(mstItem?.detail).toBe(INVALID_MST);
    expect(mstItem?.jumpTarget?.focusSection).toBe('meta');
  });

  it('catches duplicate or gapped sequential routing order and expired vs <24h expiry', () => {
    const expiredReport = evaluatePreSendReadiness(
      buildReadyDraftInput({
        routingMode: 'sequential',
        expiresAt: '2026-12-11T08:00:00.000Z',
        signers: [
          {
            id: 's-1',
            name: 'Bên A',
            email: 'a@example.vn',
            phone: '0901234567',
            signerRole: 'signer',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
          {
            id: 's-2',
            name: 'Bên B',
            email: 'b@example.vn',
            phone: '0912345678',
            signerRole: 'approver',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
          {
            id: 's-3',
            name: 'Bên C',
            email: 'c@example.vn',
            phone: '0987654321',
            signerRole: 'approver',
            routingOrder: 4,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
        ],
        fields: [
          {
            localId: 'sig-1',
            documentId: 'doc-1',
            signerId: 's-1',
            fieldType: 'signature',
            pageNumber: 1,
            label: null,
            options: null,
          },
          {
            localId: 'date-1',
            documentId: 'doc-1',
            signerId: 's-1',
            fieldType: 'date',
            pageNumber: 1,
            label: null,
            options: null,
          },
        ],
      }),
    );

    expect(expiredReport.items.find((i) => i.code === 'ENVELOPE_EXPIRED')?.severity).toBe('blocker');
    expect(expiredReport.items.find((i) => i.code === 'DUPLICATE_ROUTING_ORDER')?.severity).toBe('warning');
    expect(expiredReport.items.find((i) => i.code === 'ROUTING_ORDER_GAP')?.severity).toBe('warning');

    const soonReport = evaluatePreSendReadiness(
      buildReadyDraftInput({
        expiresAt: '2026-12-12T20:00:00.000Z', // 12h after FIXED_NOW_MS
      }),
    );
    expect(soonReport.readyToSend).toBe(true);
    expect(soonReport.items.find((i) => i.code === 'EXPIRING_SOON')?.severity).toBe('warning');
  });
});

describe('eSign Slice 67: PreSendReadinessCard SSR rendering and i18n parity', () => {
  it('renders nothing for non-draft envelopes', () => {
    const base = buildReadyDraftInput();
    for (const status of ['sent', 'in_progress', 'completed', 'declined', 'voided', 'expired'] as const) {
      const html = renderLocale(
        <PreSendReadinessCard
          envelopeStatus={status}
          inspectStatus={base.inspectStatus}
          documents={base.documents}
          routingMode={base.routingMode}
          title={base.title}
          subject={base.subject}
          message={base.message}
          expiresAt={base.expiresAt}
          signers={base.signers}
          fields={base.fields}
          nowMs={FIXED_NOW_MS}
        />,
        'vi',
      );
      expect(html).toBe('');
    }
  });

  it('renders compact 1-line summary when draft is ready with 0 blockers', () => {
    const base = buildReadyDraftInput();
    const html = renderLocale(
      <PreSendReadinessCard
        envelopeStatus="draft"
        inspectStatus={base.inspectStatus}
        documents={base.documents}
        routingMode={base.routingMode}
        title={base.title}
        subject={base.subject}
        message={base.message}
        expiresAt={base.expiresAt}
        signers={base.signers}
        fields={base.fields}
        nowMs={FIXED_NOW_MS}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="sign-presend-readiness-card"');
    expect(html).toContain('data-testid="sign-presend-status-badge"');
    expect(html).toContain('data-testid="sign-presend-summary-line"');
    expect(html).toContain('data-testid="sign-presend-quick-check-toggle"');
    expect(html).not.toContain('data-testid="sign-presend-checklist"');
  });

  it('auto-expands checklist with jump buttons and 44px mobile targets when blockers exist', () => {
    const base = buildReadyDraftInput({
      title: 'Hợp đồng {{client}}',
      fields: [],
    });
    const html = renderLocale(
      <PreSendReadinessCard
        envelopeStatus="draft"
        inspectStatus={base.inspectStatus}
        documents={base.documents}
        routingMode={base.routingMode}
        title={base.title}
        subject={base.subject}
        message={base.message}
        expiresAt={base.expiresAt}
        signers={base.signers}
        fields={base.fields}
        nowMs={FIXED_NOW_MS}
        defaultQuickCheckOpen
        onJumpToTarget={() => {}}
      />,
      'en',
    );
    expect(html).toContain('data-testid="sign-presend-checklist"');
    expect(html).toContain('data-testid="sign-presend-jump-MISSING_SIGNATURE_FIELD"');
    expect(html).toContain('data-testid="sign-presend-jump-UNRESOLVED_PLACEHOLDER_META"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).toContain('data-testid="sign-presend-quick-check-panel"');
    expect(html).toContain('aria-invalid="false"');
  });

  it('maintains exact VI and EN i18n parity and respects copy quality constraints', () => {
    const viEntries = collectLeafEntries(viCatalog.sign.preSendValidator as Record<string, unknown>);
    const enEntries = collectLeafEntries(en.sign.preSendValidator as Record<string, unknown>);
    expect(viEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
    expect(viEntries.length).toBeGreaterThan(35);

    for (const [key, value] of [...viEntries, ...enEntries]) {
      expect(value.length, `${key} should stay <= 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `${key} must not contain em/en dashes`).not.toMatch(/[—–]/);
      expect(value.toLowerCase(), `${key} must not contain forbidden assistant wording`).not.toMatch(
        /trợ lý|assistant/,
      );
    }
  });
});
